// r18: prove on the REAL Aevum testnet that an owner action from the approval page costs the approver's key no gas.
// Run AFTER TASK 1208-1000 (page switched to the PayRunV3 on VendorRegistryV2): it rejects the RETIRED instance's open run
// (PayRunV3 0x1447… run 3, the pre-switch page's held run; no money moves on a reject) from a local copy of the built page.
// The page signs the UserOperation with the owner key (in this process, never printed) and hands it to Aevum's bundler. The wallet shim
// REFUSES eth_sendTransaction, so the only way this can succeed is the bundler path. Checks: run 3 Rejected on chain, the tx was sent
// by someone other than the owner's key, the owner key's tQDAY balance is unchanged, the page note says the key paid no gas.
//   PAGE_URL=http://127.0.0.1:8918/?report=report-reg1.json#history KEYS=... node e2e/video/gasless_live_proof.cjs
// Rehearsal on a fork: CHAIN=440050 (page ?chain=440050, RPC http://127.0.0.1:8555, mock bundler on 8917).
const { chromium } = require('playwright');
const { privateKeyToAccount } = require('viem/accounts');
const fs = require('fs');
const CHAIN = process.env.CHAIN || '44005';
const RPC = CHAIN === '440050' ? 'http://127.0.0.1:8555' : 'https://rpc-test.qday.info';
const PAYRUN = (process.env.PAYRUN || '0x1447B820a51bb83FC58fB13BF3b8c791361C682b'), RUN = process.env.RUN || '3';
const PAGE = process.env.PAGE_URL, OUT = process.env.OUT || '.';
if (!PAGE || !/^http:\/\/127\.0\.0\.1:\d+\//.test(PAGE)) throw new Error('PAGE_URL must be a local copy of the page');
const owner = privateKeyToAccount(JSON.parse(fs.readFileSync(process.env.KEYS, 'utf8')).owner.private_key);
const fail = (m) => { console.log('GASLESS LIVE FAIL: ' + m); process.exitCode = 1; };
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'clerk-e2e/1' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), j.error); return j.result;
}
const { encodeFunctionData, parseAbi } = require('viem');
const runStatus = async () => { const d = await rpc('eth_call', [{ to: PAYRUN, data: '0x' + encodeFunctionData({ abi: parseAbi(['function runs(uint256) view returns (uint8,address,uint64,uint128,uint32)']), functionName: 'runs', args: [BigInt(RUN)] }).slice(2) }, 'latest']); return Number(BigInt('0x' + d.slice(2, 66))); };
(async () => {
  const k = PAYRUN.slice(2, 10).toLowerCase() + '-' + RUN, art = `article[data-key="${k}"]`;
  const st0 = await runStatus(); console.log(`${PAYRUN} run ${RUN} status before: ${st0} (1 = staged)`);
  if (st0 !== 1) { fail('run is not open (status ' + st0 + '); nothing to reject'); return; }
  const bal0 = BigInt(await rpc('eth_getBalance', [owner.address, 'latest']));
  const b = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {});
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    let walletSends = 0;
    await ctx.exposeFunction('__wallet', async (method, params) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [owner.address];
      if (method === 'eth_chainId') return '0x' + Number(CHAIN).toString(16);
      if (method === 'personal_sign') return await owner.signMessage({ message: { raw: params[0] } });
      if (method === 'eth_sendTransaction') { walletSends++; throw Object.assign(new Error('this proof wallet never sends transactions'), { code: -32000 }); }
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
      return await rpc(method, params || []);
    });
    await ctx.addInitScript(() => { window.ethereum = { request: async ({ method, params }) => window.__wallet(method, params), on() {}, removeListener() {} }; });
    // RPC_LAG=<s> (fork rehearsal only): the page's RPC answers eth_getTransactionReceipt with null for <s> seconds after the first ask,
    // like a public node that has not seen a block the bundler's node already mined (the 08 Dec live status-line timeout).
    const LAG = Number(process.env.RPC_LAG || 0);
    if (LAG && CHAIN === '440050') { let first = 0, lagged = 0;
      await ctx.route('http://127.0.0.1:8555/**', async (route) => {
        const req = route.request(); let body = null; try { body = JSON.parse(req.postData() || 'null'); } catch {}
        const one = (m) => m && m.method === 'eth_getTransactionReceipt';
        if (body && !Array.isArray(body) && one(body)) { first = first || Date.now();
          if (Date.now() - first < LAG * 1000) { lagged++; return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }) }); } }
        return route.continue();
      });
      process.on('exit', () => console.log(`rpc lag: ${lagged} receipt read(s) answered null for ${LAG} s`)); }
    const p = await ctx.newPage(); const errors = []; p.on('pageerror', (e) => errors.push(String(e)));
    await p.goto(PAGE); await p.waitForSelector(art, { state: 'attached', timeout: 120000 });
    // 1208-1045 fix: since the r16 switch, 0x1447 runs render inside the closed "History" toggle; open it (the page also honours #history)
    await p.evaluate(() => { const d = document.getElementById('history'); if (d) d.open = true; });
    await p.waitForSelector(art, { timeout: 30000 });
    await p.click('#connect'); await p.waitForFunction(() => /signer/.test(document.querySelector('#net').innerText), null, { timeout: 30000 });
    console.log('net:', await p.innerText('#net'));
    await p.click(`${art} button[data-act="reject"]`);
    await p.waitForFunction((sel) => /Rejected\.|Not sent|cancelled/.test(document.querySelector(sel)?.innerText || ''), `${art} .slip.status`, { timeout: 300000 });
    const note = await p.$eval(`${art} .slip.status`, (e) => e.innerText); console.log('note:', note.slice(0, 220));
    const hash = (note.match(/0x[0-9a-fA-F]{64}/) || [])[0] || (await p.$$eval(`${art} a`, (as) => as.map((a) => a.href).find((h) => /\/tx\/0x/.test(h)) || '')).split('/tx/')[1];
    await p.screenshot({ path: OUT + '/gasless_live_proof.png', fullPage: true });
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash || '')) { fail('no tx hash on the page'); return; }
    const tx = await rpc('eth_getTransactionByHash', [hash]); const rc = await rpc('eth_getTransactionReceipt', [hash]);
    const st1 = await runStatus(); const bal1 = BigInt(await rpc('eth_getBalance', [owner.address, 'latest']));
    console.log(`tx ${hash} from ${tx.from} status ${rc.status}; run ${RUN} status after: ${st1} (3 = Rejected); owner key balance change: ${String(bal1 - bal0)} wei; wallet sends: ${walletSends}`);
    if (st1 !== 3) fail('run not Rejected');
    if (String(tx.from).toLowerCase() === owner.address.toLowerCase()) fail('the owner key sent the transaction');
    if (bal1 !== bal0) fail('the owner key balance changed');
    if (walletSends) fail('the wallet was asked to send');
    if (!/your key paid none/.test(note)) fail('note does not say the key paid no gas');
    if (errors.length) fail('page errors: ' + errors.join(' | '));
    console.log(process.exitCode ? 'GASLESS LIVE PROOF FAILED' : `GASLESS LIVE PROOF OK: ${hash} sent by ${tx.from}, approver key spent 0 gas`);
  } catch (e) { fail(String(e)); try { const pg = b.contexts()[0]?.pages()[0]; if (pg) { console.log('slip at failure: ' + (await pg.$eval(`article[data-key="${PAYRUN.slice(2, 10).toLowerCase()}-${RUN}"] .slip.status`, (x) => x.innerText).catch(() => '(none)')).slice(0, 300)); await pg.screenshot({ path: OUT + '/gasless_live_proof_fail.png', fullPage: true }); } } catch {} } finally { await b.close(); }
})();
