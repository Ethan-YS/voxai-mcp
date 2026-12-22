// Shows the pairing code on this computer's screen. The code never goes through the agent.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { svg } from './qr.mjs';

const FILE = 'pair.html';

const html = (link) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Pair your iPhone</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:20px;padding:24px;box-sizing:border-box;
font:16px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;text-align:center}
svg{width:min(300px,72vw);border-radius:12px;box-shadow:0 0 0 1px #8884}
h1{font-size:22px;margin:0}p{margin:0;max-width:36ch;opacity:.75}
</style>
<h1 data-zh="用 iPhone 扫码配对">Scan with your iPhone</h1>
${svg(link)}
<p data-zh="在 VoxAI 中打开「AI 来电」并扫描此码。10 分钟内有效，只能使用一次，请勿分享。">Open AI Calls in VoxAI and scan this code. It works once, for 10 minutes. Don't share it.</p>
<script>if(navigator.language.startsWith('zh')){document.documentElement.lang='zh';document.title='配对 iPhone';for(const e of document.querySelectorAll('[data-zh]'))e.textContent=e.dataset.zh}</script></html>`;

/** Writes the page and opens it. `opened` is false on a computer without a screen. */
export function showPairing(store, link, { platform = process.platform, env = process.env, run = spawn } = {}) {
  const file = store.write(FILE, html(link));
  const headless = env.VOXAI_CALL_NO_OPEN || env.SSH_CONNECTION || (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY);
  if (headless) return Promise.resolve({ opened: false, file });
  const url = pathToFileURL(file).href;
  const [cmd, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  return new Promise((ok) => {
    const child = run(cmd, args, { stdio: 'ignore', detached: true });
    child.once('error', () => ok({ opened: false, file }));
    child.once('spawn', () => { child.unref(); ok({ opened: true, file }); });
  });
}

export const hidePairing = (store) => store.remove(FILE);
