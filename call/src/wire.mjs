// Cryptography and message format. Specified in PROTOCOL.md, sections 1 and 2.
import crypto from 'node:crypto';

export const LABEL = 'voxai-call/1';
export const VERSION = 1;
export const A2P = 1;
export const P2A = 2;
export const NO_CALL = Buffer.alloc(16);
export const MAX_ENVELOPE = 16 * 1024;
export const MAX_INCOMING = 3 * 1024;
const PAD = 256;
const HEADER = 6;
const OVERHEAD = HEADER + 12 + 16;

const label = (s) => Buffer.from(`${LABEL} ${s}`);
export const b64 = (b) => Buffer.from(b).toString('base64url');
export const unb64 = (s) => Buffer.from(String(s), 'base64url');
export const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
export const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();
export const equal = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

// X25519 keys travel as 32 raw bytes; node wants them wrapped.
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const privateKey = (raw) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: 'der', type: 'pkcs8' });
const publicKey = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' });

export function publicFromPrivate(raw) {
  return crypto.createPublicKey(privateKey(raw)).export({ format: 'der', type: 'spki' }).subarray(-32);
}

export function newKeyPair() {
  const priv = crypto.randomBytes(32);
  return { priv, pub: Buffer.from(publicFromPrivate(priv)) };
}

function agree(priv, pub) {
  if (pub.length !== 32) throw new Error('bad public key');
  const shared = crypto.diffieHellman({ privateKey: privateKey(priv), publicKey: publicKey(pub) });
  if (equal(shared, Buffer.alloc(32))) throw new Error('bad public key');
  return shared;
}

// ── Pairing ────────────────────────────────────────────────────────────────

export function encodeLink(page, { pairingId, connectorPub, qrSecret }) {
  return `${page}#${b64(Buffer.concat([Buffer.from([VERSION]), pairingId, connectorPub, qrSecret]))}`;
}

export function decodeLink(link) {
  const at = link.indexOf('/pair#');
  if (at < 0) throw new Error('not_a_pairing_link');
  const raw = unb64(link.slice(at + 6));
  if (raw.length < 1) throw new Error('not_a_pairing_link');
  if (raw[0] > VERSION) throw new Error('newer_version');
  if (raw[0] !== VERSION || raw.length !== 65) throw new Error('not_a_pairing_link');
  return {
    pairingId: raw.subarray(1, 17),
    connectorPub: raw.subarray(17, 49),
    qrSecret: raw.subarray(49, 65),
  };
}

export const claimToken = (qrSecret, pairingId) => hkdf(qrSecret, pairingId, label('claim-token'));

export function transcript(pairingId, connectorPub, phonePub) {
  return sha256(Buffer.from(LABEL), pairingId, connectorPub, phonePub);
}

export function phoneProof(qrSecret, pairingId, T) {
  return hmac(hkdf(qrSecret, pairingId, label('claim-mac')), Buffer.from('phone'), T);
}

export function rootKey(ownPriv, peerPub, qrSecret, T) {
  return hkdf(Buffer.concat([agree(ownPriv, peerPub), qrSecret]), T, label('root'));
}

export function connectorProof(root, T) {
  return hmac(hkdf(root, T, label('confirm')), Buffer.from('connector'), T);
}

// ── Messages ───────────────────────────────────────────────────────────────

/** One end of one call: seals in one direction, opens the other, and enforces ordering. */
export class Channel {
  constructor({ root, pairingId, callId, send }) {
    this.pairingId = pairingId;
    this.callId = callId;
    this.sendDir = send;
    this.recvDir = send === A2P ? P2A : A2P;
    const key = (dir) => hkdf(root, callId, label(dir === A2P ? 'msg a2p' : 'msg p2a'));
    this.sendKey = key(this.sendDir);
    this.recvKey = key(this.recvDir);
    this.sent = 0;
    this.received = 0;
  }

  aad(header) {
    return Buffer.concat([Buffer.from(LABEL), this.pairingId, this.callId, header]);
  }

  /** `first` seals the seq-0 message (incoming, hello) without advancing the counter. */
  seal(message, { first = false, nonce = crypto.randomBytes(12) } = {}) {
    const json = Buffer.from(JSON.stringify(message));
    const size = Math.ceil((2 + json.length) / PAD) * PAD;
    if (json.length > 0xffff || size + OVERHEAD > MAX_ENVELOPE) throw new Error('message_too_long');
    const plain = Buffer.alloc(size);
    plain.writeUInt16BE(json.length, 0);
    json.copy(plain, 2);
    const header = Buffer.alloc(HEADER);
    header[0] = VERSION;
    header[1] = this.sendDir;
    header.writeUInt32BE(first ? 0 : ++this.sent, 2);
    const c = crypto.createCipheriv('chacha20-poly1305', this.sendKey, nonce, { authTagLength: 16 });
    c.setAAD(this.aad(header), { plaintextLength: plain.length });
    return Buffer.concat([header, nonce, c.update(plain), c.final(), c.getAuthTag()]);
  }

  /** Returns the message, or null for a repeat. Throws if it was not sealed by the peer for this call. */
  open(envelope, { first = false } = {}) {
    if (envelope.length < OVERHEAD + PAD || envelope.length > MAX_ENVELOPE) throw new Error('bad_envelope');
    const header = envelope.subarray(0, HEADER);
    const seq = header.readUInt32BE(2);
    if (header[0] !== VERSION || header[1] !== this.recvDir || (seq === 0) !== first) throw new Error('bad_envelope');
    const d = crypto.createDecipheriv('chacha20-poly1305', this.recvKey, envelope.subarray(HEADER, HEADER + 12), { authTagLength: 16 });
    const body = envelope.subarray(HEADER + 12, -16);
    d.setAAD(this.aad(header), { plaintextLength: body.length });
    d.setAuthTag(envelope.subarray(-16));
    const plain = Buffer.concat([d.update(body), d.final()]);
    if (!first) {
      if (seq <= this.received) return null;
      this.received = seq;              // only after the tag checked out
    }
    const n = plain.readUInt16BE(0);
    if (n > plain.length - 2) throw new Error('bad_envelope');
    return JSON.parse(plain.subarray(2, 2 + n).toString('utf8'));
  }
}
