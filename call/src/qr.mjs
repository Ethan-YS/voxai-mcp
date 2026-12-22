// QR code encoder: byte mode, error correction level M, versions 1 to 20 (ISO/IEC 18004).
const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = (x << 1) ^ (x & 0x80 ? 0x11d : 0); }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rawModules(v) {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) { const a = Math.floor(v / 7) + 2; n -= (25 * a - 10) * a - 55; if (v >= 7) n -= 36; }
  return n;
}
const dataBytes = (v) => Math.floor(rawModules(v) / 8) - ECC[v] * BLOCKS[v];

function remainder(data, degree) {
  let gen = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); });
    gen = next;
  }
  const r = new Uint8Array(degree);
  for (const b of data) {
    const f = b ^ r[0];
    r.copyWithin(0, 1); r[degree - 1] = 0;
    for (let i = 0; i < degree; i++) r[i] ^= mul(gen[i + 1], f);
  }
  return r;
}

function codewords(bytes, v) {
  const bits = [], put = (x, n) => { for (let i = n - 1; i >= 0; i--) bits.push((x >>> i) & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16); bytes.forEach((b) => put(b, 8));
  const cap = dataBytes(v) * 8;
  put(0, Math.min(4, cap - bits.length)); put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = new Uint8Array(cap / 8);
  bits.forEach((b, i) => { data[i >> 3] |= b << (7 - (i & 7)); });
  const raw = Math.floor(rawModules(v) / 8), n = BLOCKS[v], short = Math.floor(raw / n) - ECC[v], shortCount = n - (raw % n);
  const blocks = []; let at = 0;
  for (let i = 0; i < n; i++) { const d = data.subarray(at, at += short + (i < shortCount ? 0 : 1)); blocks.push({ d, e: remainder(d, ECC[v]) }); }
  const out = [];
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ECC[v]; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => (x * y) % 2 + (x * y) % 3, (x, y) => ((x * y) % 2 + (x * y) % 3) % 2, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2];

function penalty(m) {
  const n = m.length; let p = 0, dark = 0;
  const runs = (get) => {
    for (let y = 0; y < n; y++) {
      let run = 1, line = '';
      for (let x = 0; x < n; x++) {
        const c = get(x, y); line += c ? 1 : 0;
        if (x && c === get(x - 1, y)) { if (++run === 5) p += 3; else if (run > 5) p++; } else run = 1;
      }
      for (const f of ['10111010000', '00001011101']) for (let i = line.indexOf(f); i >= 0; i = line.indexOf(f, i + 1)) p += 40;
    }
  };
  runs((x, y) => m[y][x]); runs((x, y) => m[x][y]);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (m[y][x]) dark++;
    if (x && y && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) p += 3;
  }
  return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}

/** Returns rows of booleans, true = dark, without the quiet zone. */
export function encode(text) {
  const bytes = [...Buffer.from(text, 'utf8')];
  let v = 1;
  while (v <= 20 && Math.ceil((4 + (v < 10 ? 8 : 16) + bytes.length * 8) / 8) > dataBytes(v)) v++;
  if (v > 20) throw new Error('too long for a QR code');
  const n = 17 + 4 * v, m = Array.from({ length: n }, () => new Array(n).fill(false)), fixed = m.map((r) => r.slice());
  const set = (x, y, dark) => { if (x >= 0 && y >= 0 && x < n && y < n) { m[y][x] = !!dark; fixed[y][x] = true; } };
  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4);
  }
  if (v > 1) {
    const count = Math.floor(v / 7) + 2, step = Math.ceil((v * 4 + 4) / (count * 2 - 2)) * 2, pos = [6];
    for (let i = count - 2; i >= 0; i--) pos.push(n - 7 - i * step);
    pos.forEach((cx, i) => pos.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === count - 1) || (i === count - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
  }
  if (v >= 7) {
    let r = v; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
    const bits = (v << 12) | r;
    for (let i = 0; i < 18; i++) { const a = n - 11 + (i % 3), b = Math.floor(i / 3), d = (bits >>> i) & 1; set(a, b, d); set(b, a, d); }
  }
  const format = (mask) => {                         // level M is 00
    let r = mask; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    const bits = ((mask << 10) | r) ^ 0x5412, bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
    set(8, n - 8, 1);
  };
  format(0);
  const words = codewords(bytes, v); let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < n; k++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? n - 1 - k : k;
      if (!fixed[y][x] && i < words.length * 8) { m[y][x] = !!((words[i >> 3] >>> (7 - (i & 7))) & 1); i++; }
    }
  }
  const flip = (mask) => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && MASKS[mask](x, y) === 0) m[y][x] = !m[y][x]; };
  let best = 0, least = Infinity;
  for (let k = 0; k < 8; k++) { flip(k); format(k); const p = penalty(m); if (p < least) { least = p; best = k; } flip(k); }
  flip(best); format(best);
  return m;
}

export function svg(text, quiet = 4) {
  const m = encode(text), n = m.length + quiet * 2;
  const d = m.flatMap((row, y) => row.map((c, x) => (c ? `M${x + quiet} ${y + quiet}h1v1h-1z` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path d="${d}"/></svg>`;
}

/** Two modules per character; light modules are drawn, so it reads on a dark terminal. */
export function terminal(text, quiet = 2) {
  const m = encode(text), n = m.length, light = (x, y) => !(m[y]?.[x] ?? false);
  const rows = [];
  for (let y = -quiet; y < n + quiet; y += 2) {
    let s = '';
    for (let x = -quiet; x < n + quiet; x++) { const a = light(x, y), b = light(x, y + 1); s += a && b ? '█' : a ? '▀' : b ? '▄' : ' '; }
    rows.push(s);
  }
  return rows.join('\n');
}
