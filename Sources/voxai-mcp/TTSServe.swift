import Foundation

#if canImport(Darwin)
    import Darwin
#elseif canImport(Glibc)
    import Glibc
#endif

// ── 朗读组件常驻合成(2.3)────────────────────────────────
// 组件 ≥1.2.0 有常驻模式 `--serve`:模型只装一次(本机实测装载约 6 秒,之后一句 1.6–2 秒,实时率约 0.4),
// 回话就能按句合成、第一句好了就开口。协议:先吐一行 {"ready": true};之后 stdin 一行一个 JSON 请求
// {"text","out","voice","speed"},stdout 一行一个应答 {"ok": true, "out": …};单句失败不退进程;
// stdin EOF 即收工。直发版 server_v2.Speaker 的常驻通道平移过来,外加一条商店版独有的约束:
//
//   **每个 AI 会话各起一个 voxai-mcp 进程,一份模型约 3GB,不能按会话数翻倍。**
//   全机同一时刻只有一个进程养着常驻合成:components/tts_serve.lock 的 flock 独占。
//   别的进程要朗读时写 tts_serve_want.json 请持有者让出;持有者手上没有待合成的句子就放掉,
//   请求方拿到锁再起自己的(换手要重装一次模型)。等不到(对方正在念长回话)就照旧整段一次性合成。
//   进入语音对话时的预热只在没人持有、或持有者已闲置一分钟以上时才接手——两个会话不会来回抢。
//
// 空闲回收:10 分钟没用(朗读或对话轮询)就放掉,与直发版同口径。持有者进程退出时锁随之释放,
// 常驻进程读到 stdin EOF 自己收工,不留孤儿。
final class TTSServe: @unchecked Sendable {
    static let shared = TTSServe()

    static let readyTimeout: TimeInterval = 120    // 起进程 + 装模型(直发版同款 120 秒闸)
    static let synthTimeout: TimeInterval = 120
    static let handoffWait: TimeInterval = 15      // 请持有者让出:最多等这么久
    static let staleOwner: TimeInterval = 60       // 预热只从闲置这么久的持有者手里接
    static let wantTTL: TimeInterval = 20
    static var idleRelease: TimeInterval {         // VOXAI_TTS_IDLE_S:回归脚本缩短空闲回收
        if let s = ProcessInfo.processInfo.environment["VOXAI_TTS_IDLE_S"],
           let v = Double(s), v > 0 { return v }
        return 600
    }

    static var lockURL: URL { VoiceComponent.componentsDir.appendingPathComponent("tts_serve.lock") }
    static var ownerURL: URL { VoiceComponent.componentsDir.appendingPathComponent("tts_serve.json") }
    static var wantURL: URL { VoiceComponent.componentsDir.appendingPathComponent("tts_serve_want.json") }

    private let queue = DispatchQueue(label: "voxai-mcp.tts-serve")   // 进程收发一律在这条队列上串行

    // 只在 queue 上读写
    private var proc: Process?
    private var input: FileHandle?
    private var reader: LineReader?
    private var lockFD: Int32 = -1
    private var monitor: DispatchSourceTimer?

    // 别的线程也读:state 锁保护
    private let state = NSLock()
    private var _pending = 0          // 已排进本进程、还没合成完的句子数(有就不让出、不回收)
    private var _lastUsed = Date()
    private var _rtf = 0.5            // 合成耗时 / 音频时长:快于实时(< 0.9)时第一句在逗号处切短
    private var _serveOK: Bool? = nil // 最近一次起常驻进程成没成(读不到组件版本时据此判断)
    private var _warm = false         // 本进程手上有活着的常驻进程
    private var spawnFailedAt = Date.distantPast   // 只在 queue 上读写:预热失败后一分钟内不再试

    private let myPID = Int(ProcessInfo.processInfo.processIdentifier)

    var rtf: Double { state.lock(); defer { state.unlock() }; return _rtf }
    var serveOK: Bool? { state.lock(); defer { state.unlock() }; return _serveOK }
    var isWarm: Bool { state.lock(); defer { state.unlock() }; return _warm }
    private var pending: Int { state.lock(); defer { state.unlock() }; return _pending }
    private var lastUsed: Date { state.lock(); defer { state.unlock() }; return _lastUsed }

    /// 一段回话要合成 n 句:合成完之前持有者不让出、不回收
    func begin(_ n: Int) {
        state.lock(); _pending += n; _lastUsed = Date(); state.unlock()
    }

    func done(_ n: Int = 1) {
        state.lock(); _pending = max(0, _pending - n); _lastUsed = Date(); state.unlock()
    }

    /// 在用(朗读 / 对话轮询):推迟空闲回收;持有者顺手更新状态文件,供别的进程判断要不要接手
    func touch() {
        state.lock(); _lastUsed = Date(); state.unlock()
        queue.async { if self.lockFD >= 0 { self.writeOwnerState() } }
    }

    // ── 对外:预热 / 合成 ─────────────────────────────────

    /// 进入语音对话时养热。不阻塞调用方;别的会话正在用就不抢(只请闲置一分钟以上的持有者让出)
    func prewarm(bin: String, env: [String: String]) {
        touch()
        queue.async {
            if let p = self.proc, p.isRunning { return }
            // 起不来(组件坏了等)时别每次轮询都再起一个:一分钟内不重试,朗读时照常再试
            if Date().timeIntervalSince(self.spawnFailedAt) < 60 { return }
            if self.lockFD < 0, !self.tryLock() {
                if self.ownerIdle(longerThan: Self.staleOwner) { self.requestHandoff() }
                return            // 下一次轮询再试:持有者让出后这里就拿得到锁
            }
            _ = self.spawn(bin: bin, env: env)
        }
    }

    struct Synth: Sendable {
        let wav: String
        let took: TimeInterval
    }

    /// 合成一句到临时 wav。nil = 常驻通道不可用(起不来 / 请不到 / 这句失败),调用方走一次性或系统声
    func synth(bin: String, env: [String: String], text: String, voice: String,
               speed: Double) async -> Synth? {
        await withCheckedContinuation { (c: CheckedContinuation<Synth?, Never>) in
            queue.async { c.resume(returning: self.synthLocked(bin: bin, env: env, text: text,
                                                               voice: voice, speed: speed)) }
        }
    }

    // ── 以下都在 queue 上 ─────────────────────────────────

    private func synthLocked(bin: String, env: [String: String], text: String, voice: String,
                             speed: Double) -> Synth? {
        guard ensure(bin: bin, env: env), let input, let reader else { return nil }
        let out = FileManager.default.temporaryDirectory
            .appendingPathComponent("voxai-qwen-\(UUID().uuidString).wav").path
        let req: [String: Any] = ["text": text, "out": out, "voice": voice, "speed": speed]
        let t0 = Date()
        if let data = try? JSONSerialization.data(withJSONObject: req),
           (try? input.write(contentsOf: data + Data("\n".utf8))) != nil,
           let resp = reader.nextJSON(deadline: t0.addingTimeInterval(Self.synthTimeout),
                                      alive: { [proc] in proc?.isRunning == true },
                                      where: { $0["ok"] != nil }) {
            if resp["ok"] as? Bool == true, FileManager.default.fileExists(atPath: out) {
                let took = Date().timeIntervalSince(t0)
                noteRTF(wav: out, took: took)
                touch()
                return Synth(wav: out, took: took)
            }
            // 单句失败(组件回 ok:false):进程还健康,留着给下一句
            try? FileManager.default.removeItem(atPath: out)
            return nil
        }
        // 写不进 / 超时 / 应答缺失:进程状态不可信,弃养(下次再生)
        try? FileManager.default.removeItem(atPath: out)
        kill()
        return nil
    }

    /// 有活着的常驻进程就用;没有就拿锁(必要时请持有者让出)再起
    private func ensure(bin: String, env: [String: String]) -> Bool {
        if let p = proc, p.isRunning { return true }
        if proc != nil { kill() }                        // 死了:收尸,锁还在手上
        if lockFD < 0, !tryLock() {
            requestHandoff()
            let deadline = Date().addingTimeInterval(Self.handoffWait)
            while lockFD < 0, Date() < deadline {
                usleep(100_000)
                _ = tryLock()
            }
            clearWant()
            guard lockFD >= 0 else { return false }      // 对方正在念长回话:这次照旧一次性
        }
        return spawn(bin: bin, env: env)
    }

    private func spawn(bin: String, env: [String: String]) -> Bool {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: bin)
        p.arguments = ["--serve"]
        p.environment = env
        let inPipe = Pipe()
        let outPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe
        p.standardError = FileHandle.nullDevice   // 装载日志不读也不能堵:一律丢弃
        #if canImport(Darwin)
            // 常驻进程意外退出后再写它的 stdin:要的是 EPIPE 报错,不是 SIGPIPE 把整个 server 带走
            _ = fcntl(inPipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        #endif
        // 读线程自持一份 fd(带 CLOEXEC):Pipe 释放时关的是它自己那份,不会关掉读线程正在读的编号
        let fd = fcntl(outPipe.fileHandleForReading.fileDescriptor, F_DUPFD_CLOEXEC, 0)
        guard fd >= 0 else {
            unlock()
            return false
        }
        let rd = LineReader(fd: fd)
        do {
            try p.run()
        } catch {
            close(fd)
            setServeOK(false)
            spawnFailedAt = Date()
            unlock()
            return false
        }
        rd.start()
        proc = p
        input = inPipe.fileHandleForWriting
        reader = rd
        // 等 ready(含装模型);杂音行容错跳过
        let ready = rd.nextJSON(deadline: Date().addingTimeInterval(Self.readyTimeout),
                                alive: { p.isRunning }, where: { $0["ready"] != nil })
        guard ready?["ready"] as? Bool == true, p.isRunning else {
            kill()
            setServeOK(false)
            spawnFailedAt = Date()
            unlock()
            return false
        }
        setServeOK(true)
        state.lock(); _warm = true; _lastUsed = Date(); state.unlock()
        writeOwnerState()
        startMonitor()
        return true
    }

    /// 弃养当前进程(锁还留在手上,ensure 会再起)
    private func kill() {
        if let p = proc, p.isRunning { p.terminate() }
        try? input?.close()
        proc = nil
        input = nil
        reader = nil
        state.lock(); _warm = false; state.unlock()
    }

    /// 放掉常驻进程与锁:关 stdin = EOF,serve 循环自己收工;等它退干净再交锁,不出现两份模型并存
    private func release() {
        monitor?.cancel()
        monitor = nil
        if let p = proc {
            try? input?.close()
            let deadline = Date().addingTimeInterval(5)
            while p.isRunning, Date() < deadline { usleep(50_000) }
            if p.isRunning {
                p.terminate()
                let hard = Date().addingTimeInterval(2)
                while p.isRunning, Date() < hard { usleep(50_000) }
            }
            if p.isRunning {                 // 还不退就强杀:交锁前必须腾出那份模型
                #if canImport(Darwin)
                    _ = Darwin.kill(p.processIdentifier, SIGKILL)
                #else
                    _ = Glibc.kill(p.processIdentifier, SIGKILL)
                #endif
                let last = Date().addingTimeInterval(1)
                while p.isRunning, Date() < last { usleep(50_000) }
            }
        }
        proc = nil
        input = nil
        reader = nil
        state.lock(); _warm = false; state.unlock()
        try? FileManager.default.removeItem(at: Self.ownerURL)
        unlock()
    }

    /// 持有期间每半秒看一眼:进程死了 → 收尾;没有待合成的句子时,闲置超时或有人请让出 → 放掉
    private func startMonitor() {
        monitor?.cancel()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.5, repeating: 0.5)
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume()
        monitor = t
    }

    private func tick() {
        if let p = proc, !p.isRunning { kill() }      // 意外退出:收尸
        guard pending == 0 else { return }            // 这段回话还有句子要合成:锁留着,ensure 会再起
        if proc == nil { release(); return }          // 没有进程了还攥着锁:交出去
        if Date().timeIntervalSince(lastUsed) >= Self.idleRelease { release(); return }
        let want = JSONFile.readDict(Self.wantURL)
        if let pid = want["pid"] as? Int, pid != myPID, let at = want["at"] as? Double,
           Date().timeIntervalSince1970 - at < Self.wantTTL {
            release()
        }
    }

    // ── 跨进程独占 ────────────────────────────────────────

    private func tryLock() -> Bool {
        if lockFD >= 0 { return true }
        try? FileManager.default.createDirectory(at: VoiceComponent.componentsDir,
                                                 withIntermediateDirectories: true)
        let fd = open(Self.lockURL.path, O_RDWR | O_CREAT | O_CLOEXEC, 0o644)
        guard fd >= 0 else { return false }
        if flock(fd, LOCK_EX | LOCK_NB) == 0 {
            lockFD = fd
            return true
        }
        close(fd)
        return false
    }

    private func unlock() {
        guard lockFD >= 0 else { return }
        _ = flock(lockFD, LOCK_UN)
        close(lockFD)
        lockFD = -1
    }

    private func writeOwnerState() {
        JSONFile.write(["pid": myPID, "lastUsed": lastUsed.timeIntervalSince1970] as [String: Any],
                       to: Self.ownerURL)
    }

    private func ownerIdle(longerThan s: TimeInterval) -> Bool {
        guard let at = JSONFile.readDict(Self.ownerURL)["lastUsed"] as? Double else { return false }
        return Date().timeIntervalSince1970 - at >= s
    }

    private func requestHandoff() {
        JSONFile.write(["pid": myPID, "at": Date().timeIntervalSince1970] as [String: Any],
                       to: Self.wantURL)
    }

    private func clearWant() {
        if JSONFile.readDict(Self.wantURL)["pid"] as? Int == myPID {
            try? FileManager.default.removeItem(at: Self.wantURL)
        }
    }

    private func setServeOK(_ ok: Bool) {
        state.lock(); _serveOK = ok; state.unlock()
    }

    /// 实时率随实际合成更新(直发版 _note_rtf 同款:0.7 旧 + 0.3 新,短于 0.3 秒的不计)
    private func noteRTF(wav: String, took: TimeInterval) {
        guard let secs = WAV.duration(atPath: wav), secs > 0.3 else { return }
        state.lock(); _rtf = 0.7 * _rtf + 0.3 * (took / secs); state.unlock()
    }
}

// ── 逐行读常驻进程的 stdout(独立线程阻塞读,按行入队)──
final class LineReader: @unchecked Sendable {
    private let fd: Int32
    private let cond = NSCondition()
    private var lines: [String] = []
    private var buffer = Data()
    private var eof = false

    init(fd: Int32) { self.fd = fd }

    func start() {
        let t = Thread { [self] in self.run() }
        t.name = "voxai-mcp.tts-serve.reader"
        t.start()
    }

    private func run() {
        var chunk = [UInt8](repeating: 0, count: 8192)
        while true {
            let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if n < 0, errno == EINTR { continue }
            cond.lock()
            if n <= 0 {
                eof = true
                cond.broadcast()
                cond.unlock()
                close(fd)
                return
            }
            buffer.append(contentsOf: chunk[0..<n])
            while let nl = buffer.firstIndex(of: 0x0A) {
                lines.append(String(decoding: buffer[buffer.startIndex..<nl], as: UTF8.self))
                buffer.removeSubrange(buffer.startIndex...nl)
            }
            cond.broadcast()
            cond.unlock()
        }
    }

    /// 下一行;EOF、到点或进程已死(且没有剩余的行)返回 nil
    func nextLine(deadline: Date, alive: () -> Bool) -> String? {
        cond.lock()
        defer { cond.unlock() }
        while lines.isEmpty, !eof {
            let now = Date()
            if now >= deadline { return nil }
            if !alive() {
                // 进程刚退:给读线程一点时间把最后几行读完
                _ = cond.wait(until: min(deadline, now.addingTimeInterval(0.3)))
                return lines.isEmpty ? nil : lines.removeFirst()
            }
            _ = cond.wait(until: min(deadline, now.addingTimeInterval(0.25)))
        }
        return lines.isEmpty ? nil : lines.removeFirst()
    }

    /// 读到第一行满足条件的 JSON 对象;非 JSON 杂音行跳过
    func nextJSON(deadline: Date, alive: () -> Bool,
                  where want: ([String: Any]) -> Bool) -> [String: Any]? {
        while let line = nextLine(deadline: deadline, alive: alive) {
            if let d = line.data(using: .utf8),
               let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], want(o) {
                return o
            }
        }
        return nil
    }
}

// ── WAV 时长(解析 RIFF 头,不引 AVFoundation:Linux 构建也要过)──
enum WAV {
    static func duration(atPath path: String) -> Double? {
        guard let h = FileHandle(forReadingAtPath: path) else { return nil }
        defer { try? h.close() }
        guard let head = try? h.read(upToCount: 4096), head.count >= 12,
              head.prefix(4) == Data("RIFF".utf8), head[8..<12] == Data("WAVE".utf8)
        else { return nil }
        let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?
            .doubleValue ?? 0
        var byteRate = 0.0
        var i = 12
        while i + 8 <= head.count {
            let id = head[i..<(i + 4)]
            let len = Int(u32(head, i + 4))
            if id == Data("fmt ".utf8), i + 20 <= head.count {
                byteRate = Double(u32(head, i + 8 + 8))
            } else if id == Data("data".utf8) {
                guard byteRate > 0 else { return nil }
                // 流式写出的 wav 可能把 data 长度填成 0 或 0xFFFFFFFF:按文件实际大小算
                let bytes = (len == 0 || len == 0xFFFF_FFFF) ? size - Double(i + 8) : Double(len)
                return bytes / byteRate
            }
            i += 8 + len + (len & 1)
        }
        return nil
    }

    private static func u32(_ d: Data, _ at: Int) -> UInt32 {
        let b = [UInt8](d[(d.startIndex + at)..<(d.startIndex + at + 4)])
        return UInt32(b[0]) | UInt32(b[1]) << 8 | UInt32(b[2]) << 16 | UInt32(b[3]) << 24
    }
}
