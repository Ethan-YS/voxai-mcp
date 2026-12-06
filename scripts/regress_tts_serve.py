#!/usr/bin/env python3
"""voxai-mcp 2.3 回归:本地 Qwen 按句合成 + 常驻合成(全程不出声、不碰真容器)。

用假组件(1.2.0 会 --serve、1.1.0 不会)和播放钩子(VOXAI_MCP_AUDIO_HOOK:记下开播时刻、按音频时长空等)验:
  ① 组件 1.2.0:起一次 --serve,回话按句依次送合成,第一句短、先开播,speak 在第一句开播后就返回
  ② 回声过滤:每句开播时写进 recent_tts.json
  ③ 打断:stop_speaking / 新的 speak 之后,旧回话不再开播、不再送合成
  ④ 组件 1.1.0:不起 --serve,照旧整段一次性;模型还没下好:同样照旧
  ⑤ 两个 server 进程(两个 AI 会话):全机始终最多一个常驻进程,后来的请先来的让出
  ⑥ 空闲回收、进程退出后常驻进程跟着收工(不留孤儿)
  ⑦ 进入语音对话(get_dialog_input)预热:没人持有时接手,别人正在用时不抢
用法: python3 scripts/regress_tts_serve.py .build/debug/voxai-mcp
"""
import json, os, plistlib, stat, subprocess, sys, tempfile, threading, time

BIN = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = tempfile.mkdtemp(prefix="voxai-tts-serve-")
SYNTH_LOG = os.path.join(ROOT, "synth.log")   # 假组件:每次合成一行 {"text","out","at","mode","pid"}
ARGV_LOG = os.path.join(ROOT, "argv.log")     # 假组件:每次启动一行 argv
PLAY_LOG = os.path.join(ROOT, "play.log")     # 播放钩子:每次开播一行 {"cmd","arg","at"}
fails = 0


def check(cond, label, detail=""):
    global fails
    print(("PASS " if cond else "FAIL ") + label + ("" if cond else f"  -> {detail}"))
    if not cond:
        fails += 1


def fake_component(ver: str, serve: bool, in_app: bool = True) -> str:
    d = os.path.join(ROOT, f"v{ver}", "voxsage-tts.app", "Contents") if in_app else os.path.join(ROOT, f"bare{ver}")
    os.makedirs(os.path.join(d, "MacOS") if in_app else d, exist_ok=True)
    if in_app:
        with open(os.path.join(d, "Info.plist"), "wb") as f:
            plistlib.dump({"CFBundleShortVersionString": ver}, f)
    b = os.path.join(d, "MacOS", "voxsage-tts") if in_app else os.path.join(d, "voxsage-tts")
    with open(b, "w") as f:
        f.write(f"""#!/usr/bin/env python3
import json, os, sys, time, wave
open({ARGV_LOG!r}, "a").write(json.dumps({{"argv": sys.argv[1:], "pid": os.getpid(), "ver": {ver!r}}}) + "\\n")
def make(out, secs=0.5):
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
        w.writeframes(b"\\0\\0" * int(24000 * secs))
def log(text, out, mode):
    with open({SYNTH_LOG!r}, "a") as lg:
        lg.write(json.dumps({{"text": text, "out": out, "at": time.time(), "mode": mode, "pid": os.getpid()}}, ensure_ascii=False) + "\\n")
if "--serve" in sys.argv:
    if not {serve!r}:
        sys.exit(2)
    time.sleep(0.3)                      # 装模型
    print("loading weights 100%", flush=True)   # 杂音行:server 应跳过
    print(json.dumps({{"ready": True}}), flush=True)
    for line in sys.stdin:
        req = json.loads(line)
        time.sleep(0.15)
        if req["text"].startswith("FAIL"):
            print(json.dumps({{"ok": False, "error": "boom"}}), flush=True); continue
        make(req["out"])
        log(req["text"], req["out"], "serve")
        print(json.dumps({{"ok": True, "out": req["out"]}}), flush=True)
else:
    a = sys.argv
    text, out = a[a.index("--text") + 1], a[a.index("--out") + 1]
    time.sleep(0.4)
    make(out, 1.0)
    log(text, out, "once")
""")
    os.chmod(b, os.stat(b).st_mode | stat.S_IEXEC)
    return b


# 播放钩子用 C 写:Python 起进程要半秒,记下的「开播时刻」会晚、被打断时还来不及记
HOOK = os.path.join(ROOT, "audio-hook")
HOOK_C = HOOK + ".c"
with open(HOOK_C, "w") as f:
    f.write(r"""
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>
static double wav_secs(const char *path) {
    FILE *f = fopen(path, "rb"); if (!f) return 0.5;
    unsigned char h[4096]; size_t n = fread(h, 1, sizeof h, f); fclose(f);
    if (n < 12 || memcmp(h, "RIFF", 4) || memcmp(h + 8, "WAVE", 4)) return 0.5;
    uint32_t rate = 0; size_t i = 12;
    while (i + 8 <= n) {
        uint32_t len = h[i+4] | h[i+5] << 8 | h[i+6] << 16 | (uint32_t)h[i+7] << 24;
        if (!memcmp(h + i, "fmt ", 4) && i + 20 <= n)
            rate = h[i+16] | h[i+17] << 8 | h[i+18] << 16 | (uint32_t)h[i+19] << 24;
        else if (!memcmp(h + i, "data", 4)) return rate ? (double)len / rate : 0.5;
        i += 8 + len + (len & 1);
    }
    return 0.5;
}
static void esc(char *out, const char *in) {
    for (; *in; in++) {
        if (*in == '"' || *in == '\\') { *out++ = '\\'; *out++ = *in; }
        else if ((unsigned char)*in < 0x20) { out += sprintf(out, "\\u%04x", (unsigned char)*in); }
        else *out++ = *in;
    }
    *out = 0;
}
int main(int argc, char **argv) {
    struct timeval tv; gettimeofday(&tv, NULL);
    const char *cmd = argc > 1 ? argv[1] : "", *arg = argc > 2 ? argv[argc - 1] : "";
    static char ecmd[8192], earg[65536], line[80000];
    esc(ecmd, cmd); esc(earg, arg);
    int n = snprintf(line, sizeof line, "{\"cmd\": \"%s\", \"arg\": \"%s\", \"at\": %.6f}\n",
                     ecmd, earg, tv.tv_sec + tv.tv_usec / 1e6);
    int fd = open(getenv("VOXAI_TEST_PLAY_LOG"), O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd >= 0) { write(fd, line, n); close(fd); }
    size_t L = strlen(cmd);
    double secs = (L >= 6 && !strcmp(cmd + L - 6, "afplay")) ? wav_secs(arg) : 0.3;
    usleep((useconds_t)(secs * 1e6));
    return 0;
}
""")
subprocess.run(["clang", "-O2", "-o", HOOK, HOOK_C], check=True)
# 新编出来的可执行文件第一次运行要过一遍系统安全检查(实测慢约半秒):先空跑一次,别算进开播时刻
subprocess.run([HOOK, "warmup"], env=dict(os.environ, VOXAI_TEST_PLAY_LOG=os.devnull), check=True)
os.environ["VOXAI_TEST_PLAY_LOG"] = PLAY_LOG

V12 = fake_component("1.2.0", serve=True)
V11 = fake_component("1.1.0", serve=False)


def new_data_dir(name: str, model: bool = True) -> str:
    d = os.path.join(ROOT, name)
    os.makedirs(os.path.join(d, "hf-cache"), exist_ok=True)
    if model:   # modelReady 看缓存体积 > 1.5GB:稀疏文件,不占盘
        with open(os.path.join(d, "hf-cache", "weights.safetensors"), "wb") as f:
            f.truncate(1_600_000_000)
    with open(os.path.join(d, "config.json"), "w") as f:
        json.dump({"cn_engine": "local", "cn_voice": "Vivian", "language": "auto"}, f)
    return d


class Server:
    def __init__(self, data_dir: str, tts: str, idle: float | None = None):
        env = dict(os.environ, VOXAI_MCP_DATA_DIR=data_dir, VOXAI_TTS=tts, VOXAI_MCP_AUDIO_HOOK=HOOK)
        if idle:
            env["VOXAI_TTS_IDLE_S"] = str(idle)
        self.p = subprocess.Popen([BIN], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, env=env)
        self._id = 0
        self.lock = threading.Lock()
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                "clientInfo": {"name": "test", "version": "0"}})
        self.p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        self.p.stdin.flush()

    def rpc(self, method, params=None):
        with self.lock:
            self._id += 1
            msg = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": params or {}}
            self.p.stdin.write((json.dumps(msg) + "\n").encode())
            self.p.stdin.flush()
            while True:
                line = self.p.stdout.readline()
                if not line:
                    raise RuntimeError("server closed")
                r = json.loads(line)
                if r.get("id") == self._id:
                    return r

    def call(self, name, **args):
        r = self.rpc("tools/call", {"name": name, "arguments": args})
        t = r["result"]["content"][0]["text"]
        try:
            return json.loads(t)
        except Exception:
            return t

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=10)


def lines(path):
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return [json.loads(l) for l in f if l.strip()]


def reset_logs():
    for p in (SYNTH_LOG, ARGV_LOG, PLAY_LOG):
        if os.path.exists(p):
            os.unlink(p)


def serve_pids():
    out = subprocess.run(["pgrep", "-f", "voxsage-tts --serve"], capture_output=True, text=True).stdout
    mine = []
    for pid in out.split():
        cmd = subprocess.run(["ps", "-o", "command=", "-p", pid], capture_output=True, text=True).stdout
        if ROOT in cmd:
            mine.append(int(pid))
    return mine


def wait_until(cond, timeout):
    t = time.time()
    while time.time() - t < timeout:
        if cond():
            return True
        time.sleep(0.1)
    return cond()


LONG = "好的，我把三件事都看完了，结论先说在前面。第一件是合同的日期，对方写错了一天。第二件是报价，比上次低了百分之五。第三件是交付时间，他们希望提前一周。"
# 期望的切分:与 Sources/voxai-mcp/TTSSplit.swift 同规则(fast=True,初始实时率 0.5)
EXPECT = ["好的，我把三件事都看完了，", "结论先说在前面。", "第一件是合同的日期，对方写错了一天。",
          "第二件是报价，比上次低了百分之五。", "第三件是交付时间，他们希望提前一周。"]

# ── ① ② 组件 1.2.0 ──
dd = new_data_dir("d12")
s = Server(dd, V12, idle=4)
init_tools = [t["name"] for t in s.rpc("tools/list")["result"]["tools"]]
check(len(init_tools) == 18, f"18 tools ({len(init_tools)})")
reset_logs()
t0 = time.time()
r = s.call("speak", text=LONG)
t_ret = time.time()
check(isinstance(r, str) and r.startswith("Playing (Chinese") and "local Qwen3-TTS Vivian" in r, "speak label unchanged", r)
check(wait_until(lambda: len(lines(PLAY_LOG)) >= len(EXPECT), 20), "all sentences played", lines(PLAY_LOG))
syn = lines(SYNTH_LOG)
plays = lines(PLAY_LOG)
argv = lines(ARGV_LOG)
check([a["argv"] for a in argv] == [["--serve"]], "1.2.0: exactly one --serve start, no one-shot", argv)
check([e["text"] for e in syn] == EXPECT and all(e["mode"] == "serve" for e in syn),
      "1.2.0: sentences sent to the resident process in order", [e["text"] for e in syn])
out2text = {e["out"]: e["text"] for e in syn}
check([out2text.get(p["arg"]) for p in plays] == EXPECT and all(p["cmd"] == "/usr/bin/afplay" for p in plays),
      "played sentence by sentence, in order", plays)
check(plays[0]["at"] <= t_ret + 0.05 and t_ret < plays[-1]["at"], "speak returns once the first sentence plays",
      (plays[0]["at"] - t0, t_ret - t0, plays[-1]["at"] - t0))
check(plays[0]["at"] - t0 < 1.5, f"first sentence audible quickly ({plays[0]['at'] - t0:.2f}s incl. 0.3s fake load)")
gaps = [plays[i + 1]["at"] - (plays[i]["at"] + 0.5) for i in range(len(plays) - 1)]
check(max(gaps) < 0.3, f"no gaps between sentences (max {max(gaps):.2f}s)", gaps)
rt = json.load(open(os.path.join(dd, "recent_tts.json")))["items"]
check(set(EXPECT) <= {i["text"] for i in rt} and LONG in {i["text"] for i in rt},
      "recent_tts: whole reply + each sentence at its playback start", [i["text"] for i in rt])
ts_by_text = {i["text"]: i["timestamp"] for i in rt}
check(abs(ts_by_text[EXPECT[-1]] - plays[-1]["at"]) < 0.5, "last sentence's echo window starts when it plays")
check(len(serve_pids()) == 1, "resident process alive after reply", serve_pids())
own = json.load(open(os.path.join(dd, "components", "tts_serve.json")))
check(own["pid"] == s.p.pid, "owner state names this server", own)

# warm: 第二段回话不再起进程
reset_logs()
t0 = time.time()
s.call("speak", text="第二段回话，看看常驻进程是不是还在。")
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 5) and not lines(ARGV_LOG), "warm: no new process for 2nd reply", lines(ARGV_LOG))
check(lines(PLAY_LOG)[0]["at"] - t0 < 0.6, f"warm first sentence {lines(PLAY_LOG)[0]['at'] - t0:.2f}s")
wait_until(lambda: len(lines(PLAY_LOG)) >= 2, 5)

# ── ③ 打断 ──
time.sleep(1)
reset_logs()
s.call("speak", text=LONG)
s.call("stop_speaking")
time.sleep(3)
syn = lines(SYNTH_LOG)
plays = lines(PLAY_LOG)
check(len(plays) <= 1 and len(syn) <= 2, f"stop_speaking: rest of reply not played ({len(plays)} played, {len(syn)} synthesized)", (plays, syn))
reset_logs()
s.call("speak", text=LONG)
s.call("speak", text="换个话题。")
time.sleep(3)
plays = [out2 for out2 in lines(PLAY_LOG)]
syn = {e["out"]: e["text"] for e in lines(SYNTH_LOG)}
played = [syn.get(p["arg"]) for p in plays]
check(played and played[-1] == "换个话题。" and played.count("换个话题。") == 1 and len(played) <= 2,
      "new speak supersedes the old reply", played)

# ── ⑥ 空闲回收(VOXAI_TTS_IDLE_S=4)──
check(wait_until(lambda: not serve_pids(), 12), "idle release: resident process exits after idle timeout", serve_pids())
check(wait_until(lambda: not os.path.exists(os.path.join(dd, "components", "tts_serve.json")), 3),
      "idle release: owner state removed")
# 回收后再说话:重新起
reset_logs()
s.call("speak", text="回收之后再说一句话。")
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 5) and [a["argv"] for a in lines(ARGV_LOG)] == [["--serve"]],
      "after release: next reply starts a new resident process")
wait_until(lambda: len(lines(PLAY_LOG)) >= 2, 5)
# 进程退出 → 常驻进程跟着收工
pid_before = serve_pids()
s.close()
check(wait_until(lambda: not serve_pids(), 8), "server exit: resident process exits too (no orphan)", (pid_before, serve_pids()))

# ── ③' 中途失败:剩下的用系统声念完 ──
s = Server(dd, V12)
reset_logs()
s.call("speak", text="第一句是正常的话。FAIL 这一句会失败。后面这句不该再送合成。")
check(wait_until(lambda: any(p["cmd"] == "/usr/bin/say" for p in lines(PLAY_LOG)), 6), "mid-reply failure falls back to say", lines(PLAY_LOG))
says = [p for p in lines(PLAY_LOG) if p["cmd"] == "/usr/bin/say"]
check(len(says) == 1 and says[0]["arg"].startswith("FAIL") and "后面这句" in says[0]["arg"],
      "the failed sentence and the rest go to one say", says)
check([e["text"] for e in lines(SYNTH_LOG)] == ["第一句是正常的话。"], "no more synth after the failure")
time.sleep(1)
s.close()
wait_until(lambda: not serve_pids(), 8)

# ── ④ 组件 1.1.0 / 模型没下好:照旧整段一次性 ──
d11 = new_data_dir("d11")
s = Server(d11, V11)
reset_logs()
s.call("speak", text=LONG)
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 6), "1.1.0: played")
argv = [a["argv"] for a in lines(ARGV_LOG)]
check(len(argv) == 1 and "--serve" not in argv[0] and argv[0][argv[0].index("--text") + 1] == LONG,
      "1.1.0: no --serve, whole reply in one shot", argv)
check(len(lines(PLAY_LOG)) == 1 and lines(SYNTH_LOG)[0]["mode"] == "once", "1.1.0: one playback")
s.call("get_dialog_input", after_index=0)
time.sleep(1)
check(not serve_pids() and len(lines(ARGV_LOG)) == 1, "1.1.0: dialog entry does not prewarm")
s.close()

dnm = new_data_dir("dnomodel", model=False)
s = Server(dnm, V12)
reset_logs()
s.call("speak", text=LONG)
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 6), "model not ready: played")
argv = [a["argv"] for a in lines(ARGV_LOG)]
check(len(argv) == 1 and "--serve" not in argv[0], "model not ready: old one-shot path (no --serve)", argv)
s.close()

# 版本读不到(裸可执行文件):试常驻,起得来就按句
BARE = fake_component("9.9.9", serve=True, in_app=False)
s = Server(new_data_dir("dbare"), BARE)
reset_logs()
s.call("speak", text=LONG)
check(wait_until(lambda: len(lines(PLAY_LOG)) >= len(EXPECT), 10) and [a["argv"] for a in lines(ARGV_LOG)] == [["--serve"]],
      "unknown version: tries --serve, splits when it works")
s.close()
wait_until(lambda: not serve_pids(), 8)
BARE11 = fake_component("0.0.1", serve=False, in_app=False)
s = Server(new_data_dir("dbare11"), BARE11)
reset_logs()
s.call("speak", text=LONG)
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 8), "unknown version without --serve: still plays")
argv = [a["argv"] for a in lines(ARGV_LOG)]
check(argv[0] == ["--serve"] and "--text" in argv[1] and argv[1][argv[1].index("--text") + 1] == LONG,
      "unknown version without --serve: falls back to one-shot for the whole reply", argv)
reset_logs()
s.call("speak", text=LONG)
wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 8)
check(["--serve"] not in [a["argv"] for a in lines(ARGV_LOG)], "…and does not retry --serve on the next reply", lines(ARGV_LOG))
s.close()

# ── ⑤ ⑦ 两个会话 ──
dd2 = new_data_dir("dshared")
A = Server(dd2, V12)
B = Server(dd2, V12)
peak = [0]
stop_watch = threading.Event()


def watch():
    while not stop_watch.is_set():
        peak[0] = max(peak[0], len(serve_pids()))
        time.sleep(0.05)


threading.Thread(target=watch, daemon=True).start()
reset_logs()
A.call("speak", text=LONG)
wait_until(lambda: len(lines(PLAY_LOG)) >= len(EXPECT), 10)
pa = serve_pids()
check(len(pa) == 1, "A owns one resident process", pa)
# B 进入语音对话:A 刚用过,预热不抢
B.call("get_dialog_input", after_index=0)
time.sleep(1.5)
check(serve_pids() == pa, "B's dialog entry does not take over from an active A", (pa, serve_pids()))
# B 开口:请 A 让出(A 手上没有待合成的句子)→ A 的常驻进程退出、B 起自己的
reset_logs()
t0 = time.time()
B.call("speak", text="轮到 B 说话了，A 应该让出来。")
check(wait_until(lambda: len(lines(PLAY_LOG)) >= 1, 20), "B spoke via handoff")
pb = serve_pids()
check(len(pb) == 1 and pb != pa, "handoff: A's process gone, B owns the only one", (pa, pb))
check(json.load(open(os.path.join(dd2, "components", "tts_serve.json")))["pid"] == B.p.pid, "owner state names B")
check(all(e["mode"] == "serve" for e in lines(SYNTH_LOG)), "B used the resident process (not one-shot)", lines(SYNTH_LOG))
print(f"     handoff first sentence after {lines(PLAY_LOG)[0]['at'] - t0:.2f}s (fake load 0.3s)")
time.sleep(1.5)
# A 在 B 念长回话时开口:B 有待合成的句子不让出 → A 等不到就照旧一次性(此处 B 很快念完,A 等得到)
reset_logs()
th = threading.Thread(target=lambda: B.call("speak", text=LONG))
th.start()
time.sleep(0.2)
A.call("speak", text="A 也想说一句。")
th.join()
wait_until(lambda: len(lines(SYNTH_LOG)) >= len(EXPECT) + 1, 20)
modes = [(e["text"], e["mode"], e["pid"]) for e in lines(SYNTH_LOG)]
b_parts = [m for m in modes if m[0] in EXPECT]
check(len(b_parts) == len(EXPECT) and len({m[2] for m in b_parts}) == 1,
      "B's long reply is not cut off by A's request (one process synthesized all of it)", modes)
time.sleep(2)
stop_watch.set()
check(peak[0] <= 1, f"never more than one resident process across both sessions (peak {peak[0]})")
A.close()
B.close()
check(wait_until(lambda: not serve_pids(), 8), "both sessions closed: no resident process left", serve_pids())

print(f"\n{fails} failure(s); work dir {ROOT}")
sys.exit(1 if fails else 0)
