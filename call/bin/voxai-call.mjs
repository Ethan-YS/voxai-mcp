#!/usr/bin/env node
import fs from 'node:fs';
import { Client } from '../src/client.mjs';
import { Store } from '../src/store.mjs';
import { serveMcp } from '../src/mcp.mjs';
import { terminal } from '../src/qr.mjs';

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const USAGE = `voxai-call ${version}: let your AI agent call your iPhone

  voxai-call           run the MCP server (this is what your agent starts)
  voxai-call pair      show the pairing QR code in this terminal
  voxai-call wait [--minutes 10]
                       wait until you call from your phone, then exit
  voxai-call status    show the paired phone
  voxai-call unpair    remove the pairing, here and on the server
`;
const WHY = { not_open: 'The call service is not open yet.', not_paired: 'No phone paired.', unpaired: 'This computer was removed on the phone.', server_unreachable: 'The call service cannot be reached. Check your connection.', expired: 'The code expired. Run the command again.', pairing_not_authentic: 'The pairing could not be verified and was deleted. Run the command again.', service_full: 'The call service has reached its limit for today. Try again tomorrow.', rate_limited: 'Too many attempts. Try again in an hour.' };

const store = new Store(), client = new Client({ store });

async function main([command, ...args]) {
  switch (command) {
    case undefined: await serveMcp({ client, version }); return 0;
    case 'pair': {
      if (client.paired()) { console.log(`Already paired with ${client.paired().phone}. Run "voxai-call unpair" first to pair another phone.`); return 0; }
      if (!process.stdout.isTTY) { console.error('Run this in your own terminal: the code is for your eyes only.'); return 1; }
      const p = await client.startPairing();
      console.log(`${terminal(p.link)}\n\nOpen VoxAI > AI Calls on your iPhone and scan this code.\nIt works once, for 10 minutes. Waiting…`);
      let done = null;
      while (!done) done = await client.finishPairing(45_000);
      console.log(`Paired with ${done.phone}. Your agent can call you now.`);
      return 0;
    }
    case 'wait': {
      const minutes = Math.min(120, Math.max(1, Number(args[args.indexOf('--minutes') + 1]) || 10));
      const stop = async () => { await client.stopWaiting(); process.exit(0); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      const hit = await client.calling(minutes * 60_000);
      if (!hit) await client.stopWaiting();
      console.log(JSON.stringify(hit ? { event: 'calling', next: 'The user is calling. Use wait_for_call now to answer.' } : { event: 'timeout' }));
      return 0;
    }
    case 'status': { const p = client.paired(); console.log(p ? `Paired with ${p.phone} since ${p.pairedAt}` : 'No phone paired.'); return 0; }
    case 'unpair': {
      if (!client.paired()) { console.log('No phone paired.'); return 0; }
      const { deleted } = await client.unpair();
      console.log(deleted ? 'Unpaired.' : 'The call service cannot be reached; nothing was removed. Try again, or remove this computer in VoxAI.');
      return deleted ? 0 : 1;
    }
    case '--version': case '-v': console.log(version); return 0;
    case 'help': case '--help': case '-h': console.log(USAGE); return 0;
    default: console.error(USAGE); return 2;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(WHY[e.code] ?? `voxai-call: ${e.message}`); process.exit(1); });
