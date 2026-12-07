// r17 key page: count PayRunV3 Paid events from the deploy block to the latest block, in 1000-block windows (rpc-test.qday.info caps
// eth_getLogs at 1000 blocks), and write the public baseline {count, last_block} that docs/key/key.js starts from. No keys.
// node key_paid_baseline.mjs <challenge.json (built by key_page_data.mjs)> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';
const [inp, out] = process.argv.slice(2);
const c = JSON.parse(readFileSync(inp, 'utf8'));
const RPC = c.rpc || 'https://rpc-test.qday.info';
if (!/^0x[0-9a-fA-F]{40}$/.test(c.payrun_v3) || !/^0x[0-9a-fA-F]{64}$/.test(c.topics?.paid)) throw new Error('bad challenge file');
async function rpc(method, params) {
  for (let k = 0; ; k++) {
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
    } catch (e) { if (k === 3) throw e; await new Promise((r) => setTimeout(r, 1500 * (k + 1))); }
  }
}
const from = Number(c.from_block) || 0, latest = Number(await rpc('eth_blockNumber', []));
const wins = []; for (let b = from; b <= latest; b += 1000) wins.push([b, Math.min(b + 999, latest)]);
let count = 0;
for (let i = 0; i < wins.length; i += 8) {
  const got = await Promise.all(wins.slice(i, i + 8).map(([f, t]) => rpc('eth_getLogs', [{ address: c.payrun_v3, fromBlock: '0x' + f.toString(16), toBlock: '0x' + t.toString(16), topics: [c.topics.paid] }])));
  count += got.reduce((a, l) => a + (Array.isArray(l) ? l.length : 0), 0);
}
writeFileSync(out, JSON.stringify({ count, last_block: latest, from_block: from, windows: wins.length, at: new Date().toISOString() }) + '\n');
console.log(`paid baseline: ${count} Paid events in blocks ${from}..${latest} (${wins.length} windows)`);
