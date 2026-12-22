// Pairing state on this computer: one file, readable by the owner only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const home = () => process.env.VOXAI_CALL_HOME || path.join(os.homedir(), '.voxai-call');

export class Store {
  constructor(dir = home()) { this.dir = dir; this.file = path.join(dir, 'pairing.json'); }

  load() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error(`cannot read ${this.file}`);
    }
  }

  read(name) { try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return null; } }

  write(name, text) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, name), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return file;
  }

  save(pairing) { this.write('pairing.json', JSON.stringify(pairing, null, 2)); }
  clear() { fs.rmSync(this.file, { force: true }); }
  remove(name) { fs.rmSync(path.join(this.dir, name), { force: true }); }
}
