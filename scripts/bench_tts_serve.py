#!/usr/bin/env python3
"""本地 Qwen 朗读开口时间对比(2.3):不出声,用真组件、真模型。

播放命令换成钩子(VOXAI_MCP_AUDIO_HOOK,C 写,记下开播时刻、按音频时长空等),量「speak 调用 → 第一句开播」
与「→ 最后一句放完」。数据目录是临时的,模型缓存用符号链接指向已下载的那份(只读;HF_HUB_OFFLINE=1 不联网)。

用法: python3 scripts/bench_tts_serve.py <voxai-mcp> <组件 1.2.0 的 voxsage-tts> <组件 1.1.0 的 voxsage-tts> [hf-cache 目录]
  改前 = 组件 1.1.0(没有常驻模式,走整段一次性合成,与 2.2.0 同一段代码)
  改后 = 组件 1.2.0:冷启动(第一次朗读才装模型)/ 预热后(进入语音对话时已装好)/ 热(紧接着的下一段回话)
"""
import json, os, statistics, subprocess, sys, tempfile, time

BIN, V12, V11 = (os.path.abspath(a) for a in sys.argv[1:4])
HF = sys.argv[4] if len(sys.argv) > 4 else os.path.expanduser(
    "~/Library/Containers/com.ethanys.voxai/Data/Library/Application Support/VoxAI/hf-cache")
ROOT = tempfile.mkdtemp(prefix="voxai-tts-bench-")
PLAY_LOG = os.path.join(ROOT, "play.log")

TEXTS = {
    "短(9 字)": "好的，我来看一下。",
    "中(58 字)": "我看了一下，问题出在缓存上。旧的数据没有清掉，所以页面一直显示上一次的结果。我先把缓存清了，你再刷新试试。",
    "长(186 字)": "好的，我把三件事都看完了，结论先说在前面。第一件是合同的日期，对方写错了一天，应该是十二月八号，不是七号。"
                 "第二件是报价，比上次低了百分之五，但是运费改成我们承担，算下来其实差不多。第三件是交付时间，他们希望提前一周，"
                 "我觉得可以答应，前提是验收标准写清楚。另外附件里少了一页签字页，需要让他们补发。整体来看可以签，"
                 "我建议今天下午回复他们，把日期和签字页这两处改掉。",
}

HOOK_C = r"""
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>
static double wav_secs(const char *p) {
    FILE *f = fopen(p, "rb"); if (!f) return 0.3;
    unsigned char h[4096]; size_t n = fread(h, 1, sizeof h, f); fclose(f);
    if (n < 12 || memcmp(h, "RIFF", 4)) return 0.3;
    uint32_t rate = 0; size_t i = 12;
    while (i + 8 <= n) {
        uint32_t len = h[i+4] | h[i+5] << 8 | h[i+6] << 16 | (uint32_t)h[i+7] << 24;
        if (!memcmp(h + i, "fmt ", 4) && i + 20 <= n) rate = h[i+16] | h[i+17] << 8 | h[i+18] << 16 | (uint32_t)h[i+19] << 24;
        else if (!memcmp(h + i, "data", 4)) return rate ? (double)len / rate : 0.3;
        i += 8 + len + (len & 1);
    }
    return 0.3;
}
int main(int argc, char **argv) {
    struct timeval a, b; gettimeofday(&a, NULL);
    const char *cmd = argc > 1 ? argv[1] : "", *arg = argc > 2 ? argv[argc - 1] : "";
    size_t L = strlen(cmd);
    int play = L >= 6 && !strcmp(cmd + L - 6, "afplay");
    double secs = play ? wav_secs(arg) : 0.3;
    char line[512];
    const char *log = getenv("VOXAI_TEST_PLAY_LOG");
    int n = snprintf(line, sizeof line, "{\"ev\": \"start\", \"pid\": %d, \"cmd\": \"%s\", \"at\": %.6f, \"secs\": %.3f}\n",
                     getpid(), play ? "afplay" : "say", a.tv_sec + a.tv_usec / 1e6, secs);
    int fd = open(log, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd >= 0) { write(fd, line, n); close(fd); }
    usleep((useconds_t)(secs * 1e6));
    gettimeofday(&b, NULL);
    n = snprintf(line, sizeof line, "{\"ev\": \"end\", \"pid\": %d, \"at\": %.6f}\n", getpid(), b.tv_sec + b.tv_usec / 1e6);
    fd = open(log, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd >= 0) { write(fd, line, n); close(fd); }
    return 0;
}
"""
HOOK = os.path.join(ROOT, "audio-hook")
open(HOOK + ".c", "w").write(HOOK_C)
subprocess.run(["clang", "-O2", "-o", HOOK, HOOK + ".c"], check=True)
subprocess.run([HOOK, "warmup"], env=dict(os.environ, VOXAI_TEST_PLAY_LOG=os.devnull), check=True)


def data_dir(name):
    d = os.path.join(ROOT, name)
    os.makedirs(d)
    os.symlink(HF, os.path.join(d, "hf-cache"))
    json.dump({"cn_engine": "local", "cn_voice": "Vivian", "language": "auto"}, open(os.path.join(d, "config.json"), "w"))
    return d


class Server:
    def __init__(self, tts, name):
        env = dict(os.environ, VOXAI_MCP_DATA_DIR=data_dir(name), VOXAI_TTS=tts, VOXAI_MCP_AUDIO_HOOK=HOOK,
                   VOXAI_TEST_PLAY_LOG=PLAY_LOG, HF_HUB_OFFLINE="1")
        self.p = subprocess.Popen([BIN], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        self.i = 0
        self.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "bench", "version": "0"}})

    def rpc(self, method, params):
        self.i += 1
        self.p.stdin.write((json.dumps({"jsonrpc": "2.0", "id": self.i, "method": method, "params": params}) + "\n").encode())
        self.p.stdin.flush()
        while True:
            r = json.loads(self.p.stdout.readline())
            if r.get("id") == self.i:
                return r

    def call(self, name, **a):
        return self.rpc("tools/call", {"name": name, "arguments": a})["result"]["content"][0]["text"]

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=30)


def events():
    if not os.path.exists(PLAY_LOG):
        return []
    return [json.loads(l) for l in open(PLAY_LOG) if l.strip()]


def plays():
    """每段一项:{cmd, start, end, secs};还没放完的 end 为 None"""
    out, by_pid = [], {}
    for e in events():
        if e["ev"] == "start":
            by_pid[e["pid"]] = {"cmd": e["cmd"], "start": e["at"], "end": None, "secs": e["secs"]}
            out.append(by_pid[e["pid"]])
        elif e["pid"] in by_pid:
            by_pid[e["pid"]]["end"] = e["at"]
    return out


def speak(s, text, settle=8.0):
    if os.path.exists(PLAY_LOG):
        os.unlink(PLAY_LOG)
    t0 = time.time()
    r = s.call("speak", text=text)
    ret = time.time() - t0
    # 等放完:开播的段都放完了,且 settle 秒内没有新的一段开播
    quiet_since = None
    while True:
        ps = plays()
        idle = ps and all(p["end"] for p in ps)
        if idle:
            quiet_since = quiet_since or (time.time(), len(ps))
            if len(ps) != quiet_since[1]:
                quiet_since = (time.time(), len(ps))
            elif time.time() - quiet_since[0] >= settle:
                break
        else:
            quiet_since = None
        if time.time() - t0 > 300:
            break
        time.sleep(0.1)
    ps = plays()
    first = ps[0]["start"] - t0
    end = ps[-1]["end"] - t0
    gaps = [ps[i + 1]["start"] - ps[i]["end"] for i in range(len(ps) - 1)]
    audio = sum(p["secs"] for p in ps)
    return {"label": r.split(", ")[-1].rstrip(")"), "first": first, "ret": ret, "end": end, "n": len(ps),
            "audio": audio, "maxgap": max(gaps) if gaps else 0.0, "cmds": sorted({p["cmd"] for p in ps})}


def fmt(m):
    return (f"开口 {m['first']:5.2f}s  (speak 返回 {m['ret']:5.2f}s)  放完 {m['end']:5.2f}s  "
            f"{m['n']} 段 / 音频 {m['audio']:5.1f}s  句间最大空档 {m['maxgap']:.2f}s  {m['cmds']}")


rows = []
for key, text in TEXTS.items():
    # 改前:组件 1.1.0(整段一次性)
    s = Server(V11, f"before-{len(rows)}")
    m = speak(s, text)
    s.close()
    rows.append(("改前 1.1.0 整段", key, m))
    print("改前 1.1.0 整段 ", key, fmt(m), flush=True)
    # 改后冷启动:新进程,第一次朗读才起常驻进程装模型
    s = Server(V12, f"cold-{len(rows)}")
    m = speak(s, text)
    rows.append(("改后 冷启动", key, m))
    print("改后 冷启动    ", key, fmt(m), flush=True)
    # 改后热:紧接着的下一段回话
    m = speak(s, text)
    rows.append(("改后 热", key, m))
    print("改后 热        ", key, fmt(m), flush=True)
    s.close()
    # 改后预热:进入语音对话(get_dialog_input)后等它装好,再朗读
    s = Server(V12, f"warm-{len(rows)}")
    s.call("get_dialog_input", after_index=0)
    time.sleep(10)
    m = speak(s, text)
    rows.append(("改后 预热后", key, m))
    print("改后 预热后    ", key, fmt(m), flush=True)
    s.close()

json.dump([{"case": c, "text": k, **m} for c, k, m in rows], open(os.path.join(ROOT, "bench.json"), "w"),
          ensure_ascii=False, indent=1)
print(f"\n结果另存 {ROOT}/bench.json")
