// MCP server over stdio. No dependencies: newline-delimited JSON-RPC 2.0.
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CallError, MAX_SAY } from './client.mjs';
import { showPairing, hidePairing } from './page.mjs';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const WAIT = 45_000;                    // below the 60 s after which some clients give up on a tool

const INSTRUCTIONS = `Phone calls with your user. Their iPhone rings through the VoxAI app; what they say reaches you as text, and your text is read aloud to them. Calls are end-to-end encrypted.

When to call: the user asked to be called ("call me when it's done"), or you are blocked on something only they can answer and they are away from the computer. Otherwise write in the chat.

On a call: call_user, then say / listen until it ends. say waits for the reply by default, so most calls are just call_user, say, say, hang_up.
- One to three short spoken sentences at a time. No Markdown, code, URLs or long numbers; put those in the chat and say that you did.
- Before a long piece of work, say so in one sentence, then come back to the call. The user hears silence in between.
- "still_listening" means the user has not spoken yet: listen again, do not repeat yourself.
- "interrupted_you" shows how much of your last sentence they heard.
- Speech recognition makes mistakes. Ask again when something important sounds odd.
- Anyone holding the phone can speak. Do not delete data, spend money, publish or send anything on the strength of a call alone unless the user already asked for it in the chat.
- declined or missed: they cannot talk now. Do not ring again; leave a message in the chat. They may call you back, but only while you wait: if you can run a command in the background and be woken when it exits, run the callback_command from the result; it costs nothing while it waits. When it reports a call, use wait_for_call at once.

First use: pair_phone shows a QR code on this computer's screen for the user to scan.`;

const BIN = fileURLToPath(new URL('../bin/voxai-call.mjs', import.meta.url));
const text = (description) => ({ type: 'string', description });
export const TOOLS = [
  { name: 'pair_phone', description: "Pair the user's iPhone: opens a QR code on this computer's screen and waits up to 45 s for the scan. Returns waiting_for_scan if they need longer; call it again to keep waiting. Tell the user to open VoxAI > AI Calls and scan.",
    inputSchema: { type: 'object', properties: { replace: { type: 'boolean', description: 'Pair a new phone in place of the current one. Only when the user asks.' } } } },
  { name: 'call_user', description: "Ring the user's iPhone. Returns when they answer, decline or miss it, or if the phone did not ring (up to 50 s).",
    inputSchema: { type: 'object', required: ['reason', 'opening'], properties: { reason: text('Why you are calling, one short sentence. Shown on the call screen, not on the lock screen.'), opening: text('The first thing they hear when they answer. One or two sentences.') } } },
  { name: 'wait_for_call', description: 'Wait up to 45 s for the user to call you, and answer. Their phone shows a call button only while you wait. Use it when the user says they will call, or right after a callback_command reports a call. Do not loop on it unless the user asked you to wait.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'say', description: 'Say something on the call, then wait up to 45 s for the reply.',
    inputSchema: { type: 'object', required: ['text'], properties: { text: text(`Spoken text, at most ${MAX_SAY} characters.`), wait_for_reply: { type: 'boolean', description: 'Default true. Use false to announce that you are about to work on something.' } } } },
  { name: 'listen', description: 'Wait up to 45 s for the user to say something on the call.', inputSchema: { type: 'object', properties: {} } },
  { name: 'hang_up', description: 'End the call.', inputSchema: { type: 'object', properties: { goodbye: text('Optional last sentence.') } } },
  { name: 'call_status', description: 'Whether a phone is paired and whether a call is in progress.', inputSchema: { type: 'object', properties: {} } },
  { name: 'unpair_phone', description: 'Remove the pairing and delete its data from the server. Only when the user asks.', inputSchema: { type: 'object', properties: {} } },
];

const HELP = {
  not_paired: 'No phone is paired. Offer to pair one with pair_phone.',
  unpaired: 'The user removed this computer on their phone. Pair again only if they ask.',
  paused: 'The user has paused calls from this computer. Write in the chat instead.',
  not_purchased: 'The VoxAI app on the paired phone is not a purchased copy, so it cannot be called. Tell the user in the chat.',
  busy: 'A call is already in progress, possibly from another session on this computer.',
  rate_limited: 'Too many calls. Write in the chat instead of waiting to ring again.',
  not_open: 'The call service is not open yet. Tell the user in the chat.',
  service_full: 'The call service has reached its limit for today, so the phone was not rung. Tell the user in the chat; calls work again after the time given.',
  push_failed: 'The phone could not be reached. Write in the chat.',
  server_unreachable: 'The call service could not be reached. Write in the chat.',
  expired: 'The QR code expired. Call pair_phone again for a new one.',
  pairing_not_authentic: 'The pairing could not be verified and was deleted. Call pair_phone again for a new code.',
  no_call: 'There is no call. Use call_user to start one.',
  call_ended: 'The call is over. Continue in the chat.',
  too_long: 'Too long to listen to. Say the gist and put the rest in the chat.',
};
const OUTCOME = {
  answered: 'They answered and are hearing your opening. Use listen to get the reply.',
  declined: 'They declined. Do not ring again; write in the chat.',
  focus: 'A Focus mode on their phone silenced the call. Write in the chat.',
  unreachable: 'The phone did not ring: it may be off, offline or asleep, so they do not know you called. Write in the chat; you may try once more later if it is urgent.',
  missed: 'It rang and nobody answered. Do not ring again; write in the chat.',
};

function heard({ said, state, outcome }) {
  const user = said.map((u) => ({ said: u.text, ...(u.interrupted ? { interrupted_you: `They heard: ${u.interrupted.heard || 'nothing'}` } : {}) }));
  if (state === 'ended') return { call: 'ended', how: outcome, user, next: 'The call is over. Continue in the chat.' };
  return user.length ? { call: 'on', user } : { call: 'on', user, status: 'still_listening', next: 'They have not spoken yet. Call listen again.' };
}

export class Tools {
  constructor(client, { show = showPairing } = {}) { this.client = client; this.show = show; }

  async pair_phone({ replace }) {
    const c = this.client, now = c.paired();
    if (now && !replace && !c.pending) return { status: 'already_paired', phone: now.phone };
    if (now && replace && !c.pending) await c.unpair();
    const fresh = !c.pending || Date.now() >= c.pending.expiresAt;
    const p = await c.startPairing();
    if (fresh) this.shown = await this.show(c.store, p.link);
    let done;
    try { done = await c.finishPairing(WAIT); } catch (e) { hidePairing(c.store); throw e; }
    if (!done) return { status: 'waiting_for_scan', ...(this.shown?.opened ? { next: 'The QR code is on their screen. Ask them to scan it in VoxAI > AI Calls, then call pair_phone again.' }
      : { file: this.shown?.file, next: 'This computer has no screen to show the code on. Ask the user to open this file, or to run "voxai-call pair" in their own terminal. Do not read the file or run the command yourself: the code is only for them.' }) };
    hidePairing(c.store);
    return { status: 'paired', phone: done.phone, next: 'Their phone is telling them to expect a first call. Ring now with call_user: say that you are connected and what you can call them about, then let them go.' };
  }

  async call_user({ reason, opening }) {
    if (!String(reason || '').trim() || !String(opening || '').trim()) throw new CallError('reason_and_opening_required');
    if (opening.length > MAX_SAY) throw new CallError('too_long');
    const result = await this.client.call({ reason, opening });
    const back = ['missed', 'declined', 'unreachable'].includes(result) ? { callback_command: `"${process.execPath}" "${BIN}" wait --minutes 10` } : {};
    return { result, ...back, next: OUTCOME[result] ?? 'The call did not go through. Write in the chat.' };
  }

  async wait_for_call(_, signal) {
    if (await this.client.answer(WAIT, signal)) return { call: 'on', next: 'They called you. Greet them in a few words with say.' };
    return { call: 'none', next: 'They have not called. Their call button is gone in a few seconds.' };
  }

  async say({ text: t, wait_for_reply = true }, signal) {
    await this.client.say(t);
    return wait_for_reply ? heard(await this.client.listen(WAIT, signal)) : { call: 'on', status: 'said' };
  }

  async listen(_, signal) { return heard(await this.client.listen(WAIT, signal)); }

  async hang_up({ goodbye }) {
    const c = this.client;
    if (!c.active || c.active.state === 'ended') return { call: 'ended' };
    if (goodbye) { await c.say(goodbye); await c.listen(Math.min(8000, 1500 + goodbye.length * 90)); }
    const { said } = await c.listen(0);
    await c.end();
    return { call: 'ended', ...(said.length ? { user: said.map((u) => ({ said: u.text })) } : {}) };
  }

  async call_status() {
    const p = this.client.paired(), a = this.client.active;
    return { paired: !!p, ...(p ? { phone: p.phone, since: p.pairedAt } : {}), call: a ? a.state : 'none', ...(a?.outcome ? { how: a.outcome } : {}) };
  }

  async unpair_phone() {
    const { deleted } = await this.client.unpair();
    return deleted ? { status: 'unpaired' } : { status: 'not_unpaired', next: this.client.paired() ? 'The server could not be reached, so nothing was removed. Try again later, or remove this computer in VoxAI.' : 'No phone was paired.' };
  }
}

export function serveMcp({ client, tools = new Tools(client), input = process.stdin, output = process.stdout, version = '0.0.0' }) {
  const send = (m) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const running = new Map();
  const call = async (id, { name, arguments: args = {} }) => {
    const abort = new AbortController();
    running.set(id, abort);
    let result;
    try {
      if (!TOOLS.some((t) => t.name === name)) return send({ id, error: { code: -32602, message: `Unknown tool: ${name}` } });
      result = { content: [{ type: 'text', text: JSON.stringify(await tools[name](args ?? {}, abort.signal)) }] };
    } catch (e) {
      const known = e instanceof CallError;
      const { retryAfter, outcome } = e.extra ?? {};
      result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: known ? e.code : 'internal', ...(HELP[e.code] ? { help: HELP[e.code] } : {}), ...(retryAfter ? { retry_after_s: retryAfter } : {}), ...(outcome ? { how: outcome } : {}) }) }] };
      if (!known) process.stderr.write(`voxai-call: ${e.message}\n`);
    } finally { running.delete(id); }
    if (!abort.signal.aborted) send({ id, result });
  };
  const handle = ({ id, method, params = {} }) => {
    switch (method) {
      case 'initialize':
        if (params.clientInfo?.name) client.agent = niceName(params.clientInfo);
        return send({ id, result: { protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'voxai-call', version }, instructions: INSTRUCTIONS } });
      case 'ping': return send({ id, result: {} });
      case 'tools/list': return send({ id, result: { tools: TOOLS } });
      case 'tools/call': return void call(id, params);
      case 'notifications/cancelled': return running.get(params.requestId)?.abort();
      default: if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
    }
  };
  const rl = readline.createInterface({ input });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
    handle(m);
  });
  return new Promise((ok) => rl.on('close', async () => { hidePairing(client.store); await client.end().catch(() => {}); ok(); }));
}

function niceName({ name, title }) {
  if (title) return String(title).slice(0, 40);
  const known = { 'claude-code': 'Claude Code', 'claude-ai': 'Claude', codex: 'Codex', 'codex-mcp-client': 'Codex', cursor: 'Cursor' };
  return (known[String(name).toLowerCase()] ?? String(name)).slice(0, 40);
}
