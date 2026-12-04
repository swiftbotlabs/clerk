#!/usr/bin/env node
// Build the key-challenge page's data file from the challenge's public file (challenge.mjs --phase public): the public values only, plus the
// error selectors of PayRunV3, VendorRegistryV2 and ERC-20, and the event topics the page reads (Paid, Executed). No network, no keys of
// any other role: anything not on the allow-list below is dropped, and the clerk key must belong to the clerk address.
//   node sandbox/key_page_data.mjs <public.json> <out challenge.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { toFunctionSelector, toEventSelector, formatAbiItem } from 'viem/utils';
import { privateKeyToAccount } from 'viem/accounts';

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('usage: key_page_data.mjs <public.json> <out.json>'); process.exit(2); }
const p = JSON.parse(readFileSync(src, 'utf8'));
const ART = (n) => JSON.parse(readFileSync(new URL(`../contracts/out/${n}.sol/${n}.json`, import.meta.url), 'utf8')).abi;
const HEX40 = /^0x[0-9a-fA-F]{40}$/, HEX64 = /^0x[0-9a-fA-F]{64}$/;
for (const k of ['clerk_address', 'payrun_v3', 'vendor_registry_v2', 'treasury', 'token_tusd8', 'owner']) if (!HEX40.test(String(p[k]))) throw new Error(`${k} is not an address`);
if (!HEX64.test(String(p.clerk_private_key)) || privateKeyToAccount(p.clerk_private_key).address.toLowerCase() !== p.clerk_address.toLowerCase())
  throw new Error('clerk_private_key does not belong to clerk_address: refusing to publish a key');

const errors = {};
const add = (abi, from) => { for (const e of abi.filter((x) => x.type === 'error')) { const s = toFunctionSelector(formatAbiItem(e)); errors[s] = errors[s] && !errors[s].startsWith(e.name) ? `${errors[s]} / ${e.name}` : e.name; } };
add(ART('PayRunV3'), 'PayRunV3'); add(ART('VendorRegistryV2'), 'VendorRegistryV2');
errors['0x08c379a0'] = 'Error(string)'; // a require message, e.g. the token's "insufficient allowance"
const fns = {}; // our contracts' function selectors: the page names a call only when it is one of ours
for (const [n, abi] of [['PayRunV3', ART('PayRunV3')], ['VendorRegistryV2', ART('VendorRegistryV2')]]) for (const f of abi.filter((x) => x.type === 'function')) fns[toFunctionSelector(formatAbiItem(f))] = f.name;
for (const sig of ['transfer(address,uint256)', 'transferFrom(address,address,uint256)', 'approve(address,uint256)']) fns[toFunctionSelector(`function ${sig}`)] = sig.split('(')[0];
const ev = (abi, name) => toEventSelector(formatAbiItem(abi.find((x) => x.type === 'event' && x.name === name)));
const pr3 = ART('PayRunV3');
// vendors rebuilt field by field: nothing nested passes through
const vendors = {};
for (const name of ['acme', 'globex']) {
  const v = p.vendors?.[name] || {};
  if (!/^\d{1,6}$/.test(String(v.id)) || !HEX40.test(String(v.wallet)) || typeof v.signed_only !== 'boolean') throw new Error(`vendor ${name} malformed`);
  vendors[name] = { id: String(v.id), wallet: v.wallet, signed_only: v.signed_only };
}
const others = [p.owner, p.treasury, vendors.acme.wallet, vendors.globex.wallet].map((a) => a.toLowerCase());
if (others.includes(p.clerk_address.toLowerCase())) throw new Error('the clerk address is also another role: refusing');
const txs = Object.fromEntries(Object.entries(p.deploy_txs || {}).filter(([k, v]) => /^[a-z_]{1,40}$/.test(k) && HEX64.test(String(v))));
const data = {
  what: 'Clerk key challenge: this clerk key is public on purpose (Aevum testnet only).', chain_id: Number(p.chain_id), rpc: 'https://rpc-test.qday.info', explorer: 'https://explorer-test.qday.info',
  clerk_address: p.clerk_address, clerk_private_key: p.clerk_private_key,
  payrun_v3: p.payrun_v3, vendor_registry_v2: p.vendor_registry_v2, treasury: p.treasury, token_tusd8: p.token_tusd8, owner: p.owner,
  vendors, session: { per_run_cap: '0.10 tUSD8', per_day_cap: '0.20 tUSD8', expires: '2026-12-16T00:00:00Z' }, treasury_tusd8_start: '1.00', hold_hours: 24,
  from_block: Number(p.payrun_block || 0),
  topics: { paid: ev(pr3, 'Paid'), executed: ev(pr3, 'Executed') },
  errors, fns, txs,
};
if (data.chain_id !== 44005) throw new Error('not the Aevum testnet');
// last gate: every 64-hex value in the output is the clerk key, a tx hash we listed or an event topic; none is the key of another role
const allowed = new Set([p.clerk_private_key.toLowerCase(), ...Object.values(txs).map((x) => x.toLowerCase()), ...Object.values(data.topics).map((x) => x.toLowerCase())]);
for (const h of JSON.stringify(data).match(/0x[0-9a-fA-F]{64}/g) || []) {
  if (!allowed.has(h.toLowerCase())) throw new Error('an unexpected 64-hex value would be published: refusing');
  if (h.toLowerCase() !== p.clerk_private_key.toLowerCase()) { let a = ''; try { a = privateKeyToAccount(h).address.toLowerCase(); } catch { /* not a key */ } if (others.includes(a)) throw new Error('a role key would be published: refusing'); }
}
writeFileSync(out, JSON.stringify(data, null, 1) + '\n');
console.log(`key page data: ${out} (${Object.keys(errors).length} error selectors, ${Object.keys(txs).length} txs)`);
