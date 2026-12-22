// Pairing and calls, as seen from the computer.
import crypto from 'node:crypto';
import os from 'node:os';
import * as w from './wire.mjs';

export const SERVER = 'https://call.ethanflow.com';
export const LINK = 'https://voxai.ethanflow.com/pair';                 // opened when a phone without the app scans the code
export const CONFIG = 'https://voxai.ethanflow.com/call.json';          // { "v": 1, "server": "https://…" }, a static file
const CONFIG_TTL = 6 * 3_600_000;
export const MAX_SAY = 2000;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class CallError extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; this.extra = extra; }
}

export class Client {
  constructor({ store, server = process.env.VOXAI_CALL_SERVER, config = CONFIG, agent = 'AI agent', fetch = globalThis.fetch, Socket = globalThis.WebSocket, stallAfter = 120_000, retry = 800, beat = 25_000 }) {
    Object.assign(this, { store, fixed: server, config, agent, fetch, Socket, stallAfter, retry, beat });
    this.pending = null;                       // a pairing whose QR code is on screen
    this.active = null;                        // the call in progress
  }

  /** Where the service is today. A moved service answers for old pairings too, so this wins over what was
      saved while pairing. Reading it must never be the reason a call fails: fall back to the last known. */
  async server() {
    if (this.fixed) return this.fixed;
    const known = this.store.read('server.json');
    if (known && Date.now() - known.at < CONFIG_TTL) return known.server;
    try {
      const r = await this.fetch(this.config, { signal: AbortSignal.timeout(4000), redirect: 'error' }), v = r.ok ? await r.json() : {};
      const u = new URL(v.server);
      if (v.v === 1 && u.protocol === 'https:' && u.origin === v.server) { this.store.write('server.json', JSON.stringify({ server: v.server, at: Date.now() })); return v.server; }
    } catch { /* offline, or not published yet */ }
    return known?.server ?? SERVER;
  }

  async http(auth, method, path, data, { signal, tries = 4 } = {}) {
    for (let i = 1; ; i++) {
      const cut = new AbortController(), stop = () => cut.abort();        // a dead connection must not hang a call
      const timer = setTimeout(stop, method === 'GET' ? 65_000 : 15_000);
      signal?.addEventListener('abort', stop);
      let r;
      try {
        if (signal?.aborted) throw new Error('aborted');
        r = await this.fetch(`${await this.server()}/v1/pairings${path}`, { method, signal: cut.signal,
          headers: { ...(process.env.VOXAI_CALL_TEST && path === '' ? { 'x-voxai-test': process.env.VOXAI_CALL_TEST } : {}), ...(auth.token ? { authorization: `Bearer ${auth.id}.${auth.token}` } : {}), 'content-type': 'application/json' },
          body: data === undefined ? undefined : JSON.stringify(data) });
        const v = r.status === 204 ? null : await r.json().catch(() => ({}));
        if (r.ok) return v;
        const { error, ...extra } = v ?? {};
        // An answer from the service is final. Only "try again", or a 5xx without one, is worth repeating.
        if (r.status < 500 || (error && !['try_again', 'internal'].includes(error))) throw new CallError(error ?? `http_${r.status}`, extra);
      } catch (e) { if (e instanceof CallError || signal?.aborted) throw e; } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
      if (i >= tries) throw new CallError('server_unreachable');
      await sleep(this.retry * i);
    }
  }

  // ── Pairing ──
  paired() { return this.store.load(); }

  /** Creates a pairing and returns the link to show as a QR code. The link is for the screen only. */
  async startPairing() {
    if (this.pending && Date.now() < this.pending.expiresAt) return this.pending;
    const keys = w.newKeyPair(), pairingId = crypto.randomBytes(16), qrSecret = crypto.randomBytes(16), token = w.b64(crypto.randomBytes(32));
    const auth = { id: pairingId.toString('hex'), token };
    const { expiresAt } = await this.http({}, 'POST', '', { id: auth.id,
      agentTokenHash: w.b64(w.sha256(w.unb64(token))), claimTokenHash: w.b64(w.sha256(w.claimToken(qrSecret, pairingId))) });
    return (this.pending = { auth, keys, pairingId, qrSecret, expiresAt, link: w.encodeLink(LINK, { pairingId, connectorPub: keys.pub, qrSecret }) });
  }

  /** Resolves with the pairing once a phone has scanned the code, or null when `ms` has passed. */
  async finishPairing(ms) {
    const p = this.pending;
    if (!p) throw new CallError('no_pairing_in_progress');
    const end = Date.now() + ms;
    let r;
    try {
      do r = await this.http(p.auth, 'GET', `/${p.auth.id}?known=open&wait=${Math.max(0, Math.min(45, Math.ceil((end - Date.now()) / 1000)))}`);
      while (r.state === 'open' && Date.now() < end);
    } catch (e) { if (['expired', 'unauthorized', 'unpaired'].includes(e.code)) { this.pending = null; throw new CallError('expired'); } throw e; }
    if (r.state === 'open') return null;
    this.pending = null;
    let root, T, peer;
    try {
      const phonePub = w.unb64(r.claim.phonePublicKey);
      T = w.transcript(p.pairingId, p.keys.pub, phonePub);
      if (!w.equal(w.unb64(r.claim.proof), w.phoneProof(p.qrSecret, p.pairingId, T))) throw new Error('proof');
      root = w.rootKey(p.keys.priv, phonePub, p.qrSecret, T);
      peer = this.hello(root, p.pairingId).open(w.unb64(r.claim.hello), { first: true });
    } catch {
      await this.http(p.auth, 'DELETE', `/${p.auth.id}`).catch(() => {});
      throw new CallError('pairing_not_authentic');
    }
    const hello = this.hello(root, p.pairingId).seal({ type: 'hello', computer: os.hostname().replace(/\.local$/, ''), agent: this.agent }, { first: true });
    await this.http(p.auth, 'POST', `/${p.auth.id}/confirm`, { proof: w.b64(w.connectorProof(root, T)), hello: w.b64(hello) });
    const saved = { v: 1, id: p.auth.id, token: p.auth.token, root: w.b64(root), phone: String(peer.name || 'iPhone').slice(0, 60), pairedAt: new Date().toISOString() };
    this.store.save(saved);
    return saved;
  }

  hello(root, pairingId) { return new w.Channel({ root, pairingId, callId: w.NO_CALL, send: w.A2P }); }

  async unpair() {
    const p = this.paired();
    if (!p) return { deleted: false };
    let server = true;
    try { await this.http(p, 'DELETE', `/${p.id}`); } catch (e) { server = ['unauthorized', 'expired', 'unpaired'].includes(e.code); }
    if (server) this.store.clear();
    return { deleted: server };
  }

  // ── Calls ──
  /** Rings the phone. Resolves when it is answered, declined, missed, unreachable or refused. */
  async call({ reason, opening }) {
    const p = this.paired();
    if (!p) throw new CallError('not_paired');
    if (this.active && this.active.state !== 'ended') throw new CallError('busy');
    const id = crypto.randomBytes(16).toString('hex'), c = this.open(p, id);
    const incoming = c.ch.seal({ type: 'incoming', caller: this.agent, reason: String(reason).slice(0, 400), at: Math.floor(Date.now() / 1000) }, { first: true });
    try { await this.http(p, 'POST', `/${p.id}/calls`, { callId: id, incoming: w.b64(incoming) }, { tries: 1 }); } catch (e) {
      if (['unauthorized', 'expired', 'unpaired'].includes(e.code)) { this.store.clear(); throw new CallError('unpaired'); }
      throw e;
    }
    this.active = c;
    c.pump = this.pump(c);
    if (opening) await this.send(c, { type: 'say', id: crypto.randomUUID(), text: opening }).catch(() => {});
    await this.until(c, 60_000, () => c.state !== 'ringing');
    if (c.state === 'ringing') await this.end(c, 'cancelled');
    return c.state === 'active' ? 'answered' : c.outcome;
  }

  /** Waits up to `ms` for the user to call. Says whether they are calling; does not answer. */
  async calling(ms, signal) {
    const p = this.paired();
    if (!p) throw new CallError('not_paired');
    const end = Date.now() + ms;
    try {
      for (;;) {
        const { call } = await this.http(p, 'GET', `/${p.id}/incoming?wait=${Math.max(0, Math.min(45, Math.ceil((end - Date.now()) / 1000)))}`, undefined, { signal });
        if (call) return { p, call };
        if (Date.now() >= end) return null;
      }
    } catch (e) {
      if (signal?.aborted) return null;
      if (['unauthorized', 'expired', 'unpaired'].includes(e.code)) { this.store.clear(); throw new CallError('unpaired'); }
      throw e;
    }
  }

  async stopWaiting() { const p = this.paired(); if (p) await this.http(p, 'DELETE', `/${p.id}/incoming`, undefined, { tries: 1 }).catch(() => {}); }

  /** Answers the user's call if there is one within `ms`. */
  async answer(ms, signal) {
    if (this.active && this.active.state !== 'ended') throw new CallError('busy');
    const hit = await this.calling(ms, signal);
    if (!hit) return false;
    const { p, call } = hit, c = this.open(p, call.id);
    try { c.ch.open(w.unb64(call.incoming), { first: true }); } catch { throw new CallError('not_authentic'); }
    await this.http(p, 'PUT', `/${p.id}/calls/${call.id}`, { state: 'active' });
    c.state = 'active'; this.active = c; c.pump = this.pump(c);
    return true;
  }

  open(p, id) {
    const callId = Buffer.from(id, 'hex'), ch = new w.Channel({ root: w.unb64(p.root), pairingId: Buffer.from(p.id, 'hex'), callId, send: w.A2P });
    return { p, id, ch, state: 'ringing', outcome: null, after: 0, queue: [], replies: new Map(), wakers: new Set(), touched: Date.now(), stalled: false, bad: 0, sending: Promise.resolve(), abort: new AbortController() };
  }

  /** Keeps the call alive and collects what the user says, also between tool calls. Over one socket where the
      service and this version of Node have them, otherwise by asking again and again. */
  async pump(c) {
    while (c.state !== 'ended') {
      if (await this.socket(c)) { if (c.state !== 'ended') await sleep(this.retry); continue; }
      if (c.state === 'ended') break;
      let r;
      try { r = await this.http(c.p, 'GET', `/${c.p.id}/calls/${c.id}/messages?after=${c.after}&known=${c.state}&wait=45`, undefined, { signal: c.abort.signal }); } catch (e) {
        if (c.state === 'ended') break;
        if (e.code && e.code !== 'server_unreachable') { this.settle(c, e.code === 'unpaired' ? 'unpaired' : 'lost'); break; }
        if (Date.now() - c.touched > 600_000) { this.settle(c, 'lost'); break; }
        await sleep(this.retry * 2); continue;
      }
      this.take(c, r);
      this.checkStall(c);
    }
  }

  take(c, r) {
    for (const m of r.items) {
      if (m.n <= c.after) continue;
      c.after = m.n;
      let msg;
      try { msg = c.ch.open(w.unb64(m.data)); } catch { c.bad++; continue; }
      if (msg?.type !== 'utterance' || !String(msg.text || '').trim()) continue;
      c.queue.push(msg);
      this.send(c, { type: 'heard', id: msg.id }).catch(() => {});
    }
    if (r.state === 'ended') this.settle(c, r.outcome); else c.state = r.state;
    this.wake(c);
  }

  checkStall(c) {
    const quiet = Date.now() - c.touched > this.stallAfter && !c.listening;
    if (c.state === 'active' && quiet !== c.stalled) { c.stalled = quiet; this.send(c, { type: 'status', state: quiet ? 'stalled' : 'working' }).catch(() => {}); }
  }

  /** Runs one socket until it closes. True if it was of use, so that a lost connection is tried again at once;
      false sends the caller to polling for one round. */
  async socket(c) {
    if (!this.Socket || c.noSocket) return false;
    const url = `${(await this.server()).replace(/^http/, 'ws')}/v1/pairings/${c.p.id}/calls/${c.id}/socket`;
    let ready; c.opening = new Promise((ok) => { ready = () => { c.opening = null; ok(); }; });
    return new Promise((done) => {
      let s, used = false, heard = Date.now(), beat, over = false;
      const finish = () => {
        if (over) return;
        over = true; ready(); clearInterval(beat); clearTimeout(slow); c.abort.signal.removeEventListener('abort', finish);
        c.socket = null; for (const f of c.replies.values()) f(null); c.replies.clear();
        try { s?.close(); } catch { /* closed */ }
        if (!used) c.noSocket = true;                  // an older service, or a proxy in between that does not let sockets through
        done(used);
      };
      const slow = setTimeout(finish, 8000);
      try { s = new this.Socket(url, { headers: { authorization: `Bearer ${c.p.id}.${c.p.token}` } }); } catch { return finish(); }
      c.abort.signal.addEventListener('abort', finish);
      s.addEventListener('message', (e) => {
        if (over) return;
        let r; try { r = JSON.parse(e.data); } catch { return; }
        heard = Date.now();
        if (!used) { used = true; clearTimeout(slow); c.socket = s; ready(); }
        if (r.ref !== undefined) { c.replies.get(r.ref)?.(r); c.replies.delete(r.ref); return; }
        if (!Array.isArray(r.items)) return;
        const before = c.after;
        this.take(c, r);
        if (c.after !== before && !over) s.send(JSON.stringify({ after: c.after }));
      });
      s.addEventListener('close', finish); s.addEventListener('error', finish);
      // The answer to a beat is how a connection that died without a word is noticed.
      beat = setInterval(() => {
        this.checkStall(c);
        if (!used) return;
        if (Date.now() - heard > this.beat * 2.5) return finish();
        s.send(JSON.stringify({ after: c.after, ref: 0, beat: 1 }));
      }, this.beat);
      beat.unref?.();
    });
  }

  /** Over the socket if there is one. Null means it is not known whether it arrived: the same bytes go by HTTP, and
      the phone ignores a second copy. */
  async overSocket(c, frame) {
    // A second connection takes longer to set up than the socket that is already on its way.
    if (!c.socket && c.opening) await Promise.race([c.opening, sleep(2500)]);
    if (!c.socket) return null;
    const ref = (c.ref = (c.ref ?? 0) + 1);
    const r = await new Promise((ok) => { const t = setTimeout(() => { c.replies.delete(ref); ok(null); }, 6000); c.replies.set(ref, (v) => { clearTimeout(t); ok(v); }); try { c.socket.send(JSON.stringify({ ...frame, ref })); } catch { c.replies.delete(ref); clearTimeout(t); ok(null); } });
    if (r?.error) { const { error, ref: _, ...extra } = r; throw new CallError(error, extra); }
    return r;
  }

  settle(c, outcome) { c.state = 'ended'; c.outcome ??= outcome; c.abort.abort(); this.wake(c); }
  wake(c) { for (const f of [...c.wakers]) f(); }

  until(c, ms, ready, signal) {
    if (ready() || signal?.aborted) return Promise.resolve();
    return new Promise((ok) => {
      const done = () => { clearTimeout(t); c.wakers.delete(check); signal?.removeEventListener('abort', done); ok(); };
      const check = () => { if (ready()) done(); };
      const t = setTimeout(done, ms);
      c.wakers.add(check); signal?.addEventListener('abort', done);
    });
  }

  /** Messages leave in the order they were sealed; a retry resends the same bytes. */
  send(c, message) {
    const data = w.b64(c.ch.seal(message));
    const job = c.sending.then(async () => (await this.overSocket(c, { data })) ?? this.http(c.p, 'POST', `/${c.p.id}/calls/${c.id}/messages`, { data }));
    c.sending = job.catch(() => {});
    return job;
  }

  live() {
    const c = this.active;
    if (!c) throw new CallError('no_call');
    c.touched = Date.now();
    return c;
  }

  async say(text) {
    const c = this.live(), t = String(text ?? '').trim();
    if (!t) throw new CallError('nothing_to_say');
    if (t.length > MAX_SAY) throw new CallError('too_long', { limit: MAX_SAY });
    if (c.state === 'ended') throw new CallError('call_ended', { outcome: c.outcome });
    await this.send(c, { type: 'say', id: crypto.randomUUID(), text: t });
  }

  /** What the user said since last time, waiting up to `ms`. A cancelled wait takes nothing. */
  async listen(ms, signal) {
    const c = this.live();
    c.listening = (c.listening || 0) + 1;
    try { await this.until(c, ms, () => c.queue.length || c.state === 'ended', signal); } finally { c.listening--; c.touched = Date.now(); }
    if (signal?.aborted) return { said: [], state: c.state, outcome: c.outcome };
    return { said: c.queue.splice(0), state: c.state, outcome: c.outcome };
  }

  async end(c = this.active, outcome = 'hangup') {
    if (!c || c.state === 'ended') return;
    await c.sending;
    await this.overSocket(c, { state: 'ended', outcome }).catch(() => {});            // the news that it ended comes back on the same socket
    if (c.state !== 'ended') await this.http(c.p, 'PUT', `/${c.p.id}/calls/${c.id}`, { state: 'ended', outcome }, { tries: 2 }).catch(() => {});
    this.settle(c, outcome);
  }
}
