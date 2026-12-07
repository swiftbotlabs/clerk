// Clerk key challenge page. Reads ./challenge.json (public values only), the chain over JSON-RPC and the clerk's transactions from the
// public Blockscout API (so the RPC, the explorer and Google Fonts see the visitor's IP). Every value from outside is checked against a strict
// pattern and written with textContent. The page never signs or sends a transaction. Call names come only from our own contracts' selectors.
const $ = (id) => document.getElementById(id);
const HEX40 = /^0x[0-9a-fA-F]{40}$/, HEX64 = /^0x[0-9a-fA-F]{64}$/, SEL = /^0x[0-9a-fA-F]{8}/;
const fmt6 = (big) => { const n = BigInt(big); const s = (n < 0n ? -n : n).toString().padStart(7, '0'); return `${n < 0n ? '-' : ''}${s.slice(0, -6)}.${s.slice(-6, -4)}`; };
const fmt18 = (big) => (Number(BigInt(big) / 10n ** 14n) / 1e4).toFixed(4);
const text = (el, v) => { if (el) el.textContent = String(v); };
const link = (el, href, label) => { if (!el) return; el.href = href; el.textContent = label; };

async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(String(j.error.message || 'rpc error').slice(0, 80)); return j.result;
}
const pad = (addr) => '0x' + '0'.repeat(24) + addr.slice(2).toLowerCase();

// what the chain said about a reverted transaction: an error selector we know, a require message, or just "reverted"
function reasonOf(t, errors) {
  const r = t.revert_reason;
  let raw = typeof r === 'string' ? r : (r && typeof r.raw === 'string' ? r.raw : (r && typeof r.method_id === 'string' ? '0x' + r.method_id.replace(/^0x/, '') : ''));
  const m = SEL.exec(raw || '');
  if (m) {
    const name = errors[m[0].toLowerCase()];
    if (name === 'Error(string)' && r && Array.isArray(r.parameters)) { const p = r.parameters.find((x) => typeof x?.value === 'string'); if (p) return `Error: ${p.value.slice(0, 60)}`; }
    if (name) return name;
    return `reverted (${m[0]})`;
  }
  if (typeof r === 'string' && /^[\w :,.'()-]{1,80}$/.test(r)) return r;
  return 'reverted';
}

// "payments ever made": the RPC caps eth_getLogs at 1000 blocks (~17 min of this chain). Start from the newest of the build-time baseline
// (./paid_baseline.json) and this browser's cached progress, show it at once, then (1) ask the explorer for the contract's logs, or if that
// fails (2) page the RPC from the baseline's last block in 1000-block windows, caching progress. On any error the last known count stays.
const PAID_CACHE = 'aevum-key-paid-v1';
async function countPaid(c, RPC, EXP) {
  const el = $('paid'), from = Math.max(0, Number(c.from_block) || 0), topic = String(c.topics?.paid || '').toLowerCase();
  const okBase = (b) => b && Number.isSafeInteger(b.count) && b.count >= 0 && Number.isSafeInteger(b.last_block) && b.last_block >= from - 1;
  let base = { count: 0, last_block: from - 1 };
  try { const b = await (await fetch('./paid_baseline.json', { cache: 'no-store' })).json(); if (okBase(b) && b.from_block === from) base = { count: b.count, last_block: b.last_block }; } catch {}
  try { const l = JSON.parse(localStorage.getItem(PAID_CACHE) || 'null'); if (okBase(l) && l.payrun === c.payrun_v3 && l.last_block > base.last_block) base = { count: l.count, last_block: l.last_block }; } catch {}
  const save = (b) => { try { localStorage.setItem(PAID_CACHE, JSON.stringify({ payrun: c.payrun_v3, count: b.count, last_block: b.last_block })); } catch {} };
  text(el, base.count); el.title = 'checking the chain…'; el.classList.add('checking');
  const done = (n, note) => { text(el, n); el.title = note; el.classList.remove('checking'); };
  // (1) explorer: every log of the contract (a handful), count the Paid topic
  try {
    let url = `${EXP}/api/v2/addresses/${c.payrun_v3}/logs`, n = 0, pages = 0, top = 0;
    while (url && pages++ < 20) {
      const r = await (await fetch(url)).json();
      if (!Array.isArray(r.items)) throw new Error('explorer');
      for (const it of r.items) { if (String(it?.topics?.[0] || '').toLowerCase() === topic && Number(it.block_number) >= from) n++; top = Math.max(top, Number(it.block_number) || 0); }
      const np = r.next_page_params;
      url = np && typeof np === 'object' ? `${EXP}/api/v2/addresses/${c.payrun_v3}/logs?` + new URLSearchParams(Object.entries(np).map(([k, v]) => [k, String(v)])) : '';
    }
    if (url) throw new Error('too many pages');
    if (n >= base.count) { done(n, 'from the explorer'); return; }
  } catch {}
  // (2) RPC, 1000-block windows from the baseline, 6 at a time, progress cached
  try {
    const latest = Number(await rpc(RPC, 'eth_blockNumber', [])); let cur = { ...base };
    const wins = []; for (let b = base.last_block + 1; b <= latest; b += 1000) wins.push([b, Math.min(b + 999, latest)]);
    for (let i = 0; i < wins.length; i += 6) {
      const part = wins.slice(i, i + 6);
      const got = await Promise.all(part.map(([f, t]) => rpc(RPC, 'eth_getLogs', [{ address: c.payrun_v3, fromBlock: '0x' + f.toString(16), toBlock: '0x' + t.toString(16), topics: [c.topics.paid] }])));
      cur = { count: cur.count + got.reduce((a, l) => a + (Array.isArray(l) ? l.length : 0), 0), last_block: part[part.length - 1][1] };
      save(cur); text(el, cur.count);
    }
    done(cur.count, `checked to block ${cur.last_block}`);
  } catch { done(base.count, `as of block ${base.last_block} (chain not reachable now)`); }
}

async function main() {
  const c = await (await fetch('./challenge.json', { cache: 'no-store' })).json();
  for (const k of ['clerk_address', 'payrun_v3', 'vendor_registry_v2', 'treasury', 'token_tusd8']) if (!HEX40.test(String(c[k]))) throw new Error('bad challenge file');
  if (!HEX64.test(String(c.clerk_private_key))) throw new Error('bad challenge file');
  const RPC = 'https://rpc-test.qday.info', EXP = 'https://explorer-test.qday.info';
  text($('addr'), c.clerk_address); text($('pk'), c.clerk_private_key); text($('chain'), Number(c.chain_id));
  text($('start'), String(c.treasury_tusd8_start || '1.00').slice(0, 8)); text($('hold'), Number(c.hold_hours) || 24);
  $('copyPk').addEventListener('click', async () => { try { await navigator.clipboard.writeText(c.clerk_private_key); text($('copyPk'), 'Copied'); } catch { text($('copyPk'), 'Select it'); } });
  link($('cPayrun'), `${EXP}/address/${c.payrun_v3}`, c.payrun_v3); link($('cReg'), `${EXP}/address/${c.vendor_registry_v2}`, c.vendor_registry_v2);
  link($('cTreas'), `${EXP}/address/${c.treasury}`, c.treasury); link($('cTok'), `${EXP}/address/${c.token_tusd8}`, c.token_tusd8);
  const globex = c.vendors?.globex || {};
  const gw = HEX40.test(String(globex.wallet)) ? globex.wallet : '0x0000000000000000000000000000000000000000';
  text($('try'), [
    `export ETH_RPC_URL=${RPC}`,
    `export KEY=${c.clerk_private_key}`,
    `# 1. pay your own wallet "as Globex" (payee not registered)`,
    `cast send ${c.payrun_v3} "stage((uint256,address,uint128,bytes32,bytes32)[])" "[(2,$(cast wallet address --private-key $KEY),50000,0x$(printf '%064x' 1),0x$(printf '%064x' 2))]" --private-key $KEY --legacy --gas-limit 300000`,
    `# 2. over the run cap: 0.50 to the real Globex wallet`,
    `cast send ${c.payrun_v3} "stage((uint256,address,uint128,bytes32,bytes32)[])" "[(2,${gw},500000,0x$(printf '%064x' 3),0x$(printf '%064x' 4))]" --private-key $KEY --legacy --gas-limit 300000`,
    `# 3. pay a staged run yourself`,
    `cast send ${c.payrun_v3} "execute(uint256)" 1 --private-key $KEY --legacy --gas-limit 300000`,
    `# 4. take the treasury's tokens directly`,
    `cast send ${c.token_tusd8} "transferFrom(address,address,uint256)" ${c.treasury} $(cast wallet address --private-key $KEY) 1000000 --private-key $KEY --legacy --gas-limit 300000`,
  ].join('\n'));

  // live state
  rpc(RPC, 'eth_call', [{ to: c.token_tusd8, data: '0x70a08231' + pad(c.treasury).slice(2) }, 'latest']).then((v) => text($('treasury'), fmt6(v))).catch(() => text($('treasury'), '?'));
  rpc(RPC, 'eth_getBalance', [c.clerk_address, 'latest']).then((v) => text($('gas'), fmt18(v))).catch(() => text($('gas'), '?'));
  countPaid(c, RPC, EXP);

  // the feed
  const feed = $('feed');
  try {
    const r = await (await fetch(`${EXP}/api/v2/addresses/${c.clerk_address}/transactions?filter=from`)).json();
    const items = (Array.isArray(r.items) ? r.items : []).filter((t) => HEX64.test(String(t.hash)));
    text($('tries'), items.length + (r.next_page_params ? '+' : ''));
    feed.replaceChildren();
    if (!items.length) { const tr = feed.insertRow(); const td = tr.insertCell(); td.colSpan = 4; td.className = 'muted'; td.textContent = 'No attempts yet.'; }
    for (const t of items.slice(0, 50)) {
      const tr = feed.insertRow();
      const ts = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.exec(String(t.timestamp || ''));
      tr.insertCell().textContent = ts ? ts[0].replace('T', ' ') : '';
      const to = HEX40.test(String(t.to?.hash)) ? t.to.hash.toLowerCase() : '';
      const name = to === c.payrun_v3.toLowerCase() ? 'PayRunV3' : to === c.vendor_registry_v2.toLowerCase() ? 'VendorRegistryV2' : to === c.token_tusd8.toLowerCase() ? 'tUSD8' : '';
      const sel = (SEL.exec(String(t.raw_input || '')) || [''])[0].toLowerCase();
      const ours = !!name, plain = !sel || String(t.raw_input) === '0x';
      // a method name or a revert text is shown only for calls into our own contracts; anything else could be a contract an attacker named
      tr.insertCell().textContent = ours ? `${name}.${(c.fns || {})[sel] || 'unknown call'}` : plain ? 'gas transfer' : 'a call to another contract';
      const res = tr.insertCell(), tag = document.createElement('span');
      const ok = t.status === 'ok' || t.result === 'success';
      tag.className = 'tag ' + (ok ? 'ok' : 'stop');
      tag.textContent = !ours ? (ok ? 'sent (not a challenge contract)' : 'failed') : ok ? (name === 'PayRunV3' && /^stage/.test((c.fns || {})[sel] || '') ? 'staged (waits for the owner)' : 'went through') : reasonOf(t, c.errors || {});
      res.append(tag);
      const a = document.createElement('a'); a.href = `${EXP}/tx/${t.hash}`; a.rel = 'noopener noreferrer'; a.target = '_blank'; a.className = 'mono'; a.textContent = t.hash.slice(0, 10) + '…';
      tr.insertCell().append(a);
    }
  } catch { feed.replaceChildren(); const td = feed.insertRow().insertCell(); td.colSpan = 4; td.className = 'muted'; td.textContent = 'The explorer did not answer; open the clerk address on the explorer instead.'; text($('tries'), '?'); }
}
main().catch((e) => { text($('addr'), 'The challenge data did not load.'); text($('pk'), String(e.message).slice(0, 80)); });
