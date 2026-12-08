// r19 PAYMASTER variant of fork_page_check_gasless.cjs: the built approval page on a LOCAL fork (chain id 440050, anvil on
// 127.0.0.1:8565, mock bundler on :8927, page on :8928) where e2e/deploy_v3_page.sh staged held run 1 and
// e2e/deploy_paymaster_fork.sh deployed Tusd8Paymaster at the address app.js pins for 440050. The owner's signer REJECTS run 1
// on the page; checks: the bundler sent it (handleOps from the bundler address), the owner key's balance did not change, the
// treasury Kernel's tQDAY (balance + its EntryPoint deposit) did not change, the paymaster's EntryPoint deposit went down,
// the treasury's tUSD8 went down by exactly the paymaster's Charged amount, and the page's note names that amount.
// EXPECT=nopm (paymaster paused before the run) is the positive control: the page must NOT use the paymaster, the treasury
// pays in tQDAY, and the note must not claim tUSD8.
// The EIP-1193 shim signs personal_sign in THIS process with the testnet owner key (KEYS file, never printed). Local only.
const { chromium } = require('playwright');
const { privateKeyToAccount } = require('viem/accounts');
const { formatUnits } = require('viem');
const fs = require('fs');
const RPC = process.env.RPC || 'http://127.0.0.1:8565', PAGE = process.env.PAGE_URL || 'http://127.0.0.1:8928/?chain=440050', OUT = process.env.OUT || '.';
if (!/^http:\/\/127\.0\.0\.1:/.test(RPC)) throw new Error('local RPC only');
const owner = privateKeyToAccount(JSON.parse(fs.readFileSync(process.env.KEYS, 'utf8')).owner.private_key);
const EXPECT = process.env.EXPECT || 'pm', BUNDLER = '0x00000000000000000000000000000000b0d1e400';
const EP = '0x0000000071727de22e5e9d8baf0edac6f37da032', TUSD8 = '0x456569838f1d43009A91ebA4263147Afd7233483';
const TREASURY = '0xc0bC2ab048dCa250417bEaFf6B68A222a4ae2d1C', PM = (process.env.PM || '').toLowerCase();
const CHARGED = '0x0d3c9578af6bc84de6b75dd175fc93622eca1bea6cdd09237d15a726cd271f53';
const V = String(process.env.V3_ADDR || '').slice(2, 10).toLowerCase();
if (!/^[0-9a-f]{8}$/.test(V) || !/^0x[0-9a-f]{40}$/.test(PM)) throw new Error('V3_ADDR / PM?');
const sentByWallet = [];
const fail = (m) => { console.log('FORK PAGE FAIL: ' + m); process.exitCode = 1; };
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), j.error); return j.result;
}
const call = async (to, data) => BigInt(await rpc('eth_call', [{ to, data }, 'latest']));
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const bal = (a) => rpc('eth_getBalance', [a, 'latest']).then(BigInt);
const epDep = (a) => call(EP, '0x70a08231' + pad(a));
const tok = (a) => call(TUSD8, '0x70a08231' + pad(a));
const art = (k) => `article[data-key="${V}-${k}"]`;
const txt = (p, k) => p.$eval(`${art(k)} .slip.status`, (e) => e.innerText).catch(() => '');
(async () => {
  const b = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {});
  try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.exposeFunction('__wallet', async (method, params) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [owner.address];
      if (method === 'personal_sign') return await owner.signMessage({ message: { raw: params[0] } });
      if (method === 'eth_sendTransaction') { sentByWallet.push(owner.address); await rpc('anvil_impersonateAccount', [owner.address]); }
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
      return await rpc(method, params || []);
    });
    await ctx.addInitScript(() => { window.ethereum = { request: async ({ method, params }) => window.__wallet(method, params), on() {}, removeListener() {} }; });
    const p = await ctx.newPage(); const errors = [], dialogs = [];
    p.on('pageerror', (e) => errors.push(String(e))); p.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
    await p.goto(PAGE); await p.waitForSelector(art(1), { timeout: 120000 });
    const st0 = await p.$eval(`${art(1)} .status`, (e) => e.innerText); console.log('V3 run 1:', st0);
    if (!/^PayRunV3 run 1: Held/.test(st0)) fail('run 1 is not shown as held: ' + st0);
    await p.click('#connect'); await p.waitForFunction(() => /signer/.test(document.querySelector('#net').innerText), null, { timeout: 20000 });
    const net = await p.innerText('#net'); console.log('owner net:', net); if (!/owner's signer$/.test(net)) fail('owner signer not recognised');
    const from0 = Number(await rpc('eth_blockNumber', [])) + 1;
    const a = { key: await bal(owner.address), tq: await bal(TREASURY), tqDep: await epDep(TREASURY), pmDep: await epDep(PM), tu: await tok(TREASURY), pmTok: await tok(PM) };
    // record every text the page shows in run 1's status slip (progress messages are replaced quickly)
    await p.evaluate((sel) => { window.__said = []; new MutationObserver(() => { const t = document.querySelector(sel)?.innerText || '';
      if (t && window.__said[window.__said.length - 1] !== t) window.__said.push(t); }).observe(document.body, { subtree: true, childList: true, characterData: true }); }, `${art(1)} .slip.status`);
    await p.click(`${art(1)} button[data-act="reject"]`);
    await p.waitForFunction((sel) => /^Rejected\.|Not sent|refused/.test(document.querySelector(sel)?.innerText || ''), `${art(1)} .slip.status`, { timeout: 120000 })
      .catch(() => fail('no final status within 120 s'));
    const said = await p.evaluate(() => window.__said || []);
    const note = await txt(p, 1); console.log('progress notes:', JSON.stringify(said.slice(0, 4)).slice(0, 600)); console.log('final note:', note.slice(0, 300));
    if (!/^Rejected\./.test(note)) fail('run 1 not rejected');
    const z = { key: await bal(owner.address), tq: await bal(TREASURY), tqDep: await epDep(TREASURY), pmDep: await epDep(PM), tu: await tok(TREASURY), pmTok: await tok(PM) };
    const head = Number(await rpc('eth_blockNumber', [])); const ops = [];
    for (let n = head; n >= from0; n--) { const blk = await rpc('eth_getBlockByNumber', ['0x' + n.toString(16), true]);
      for (const t of blk.transactions) if (String(t.to).toLowerCase() === EP) ops.push({ from: String(t.from).toLowerCase(), hash: t.hash }); }
    console.log('handleOps txs:', ops.map((o) => o.hash.slice(0, 12) + ' from ' + o.from).join(' | '));
    let charged = null, opPm = null, pmSaw = null, opGas = null, opCost = null;
    for (const o of ops) { const rc = await rpc('eth_getTransactionReceipt', [o.hash]);
      for (const l of rc.logs) {
        if (l.address.toLowerCase() === PM && l.topics[0] === CHARGED) { charged = BigInt('0x' + l.data.slice(2, 66)); pmSaw = BigInt('0x' + l.data.slice(130, 194)); }
        if (l.address.toLowerCase() === EP && l.topics[0] === '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f') { opPm = '0x' + l.topics[3].slice(26); opGas = BigInt('0x' + l.data.slice(194, 258)); opCost = BigInt('0x' + l.data.slice(130, 194)); }
      } }
    const d = (k) => String(z[k] - a[k]);
    console.log(`deltas: owner key ${d('key')} wei | treasury tQDAY ${d('tq')} + EP deposit ${d('tqDep')} wei | paymaster EP deposit ${d('pmDep')} wei | treasury tUSD8 ${d('tu')} | paymaster tUSD8 ${d('pmTok')} | Charged ${charged} | UserOperationEvent paymaster ${opPm} actualGasUsed ${opGas} actualGasCost ${opCost} | cost seen in postOp ${pmSaw} | fee/gas ${opGas ? opCost / opGas : '?'}`);
    if (z.key !== a.key) fail('the owner key paid gas');
    if (sentByWallet.length) fail('the wallet was asked to send a transaction');
    if (ops.length !== 1 || ops[0].from !== BUNDLER) fail('expected exactly one handleOps, sent by the bundler');
    if (EXPECT === 'pm') {
      if (opPm !== PM) fail('UserOperationEvent paymaster is not the Tusd8Paymaster: ' + opPm);
      if (z.tq !== a.tq || z.tqDep !== a.tqDep) fail('the treasury paid tQDAY');
      if (!(z.pmDep < a.pmDep)) fail('the paymaster deposit did not pay');
      if (charged == null || charged <= 0n) fail('no Charged event');
      if (a.tu - z.tu !== charged || z.pmTok - a.pmTok !== charged) fail('tUSD8 moved != Charged');
      const gasWei = a.pmDep - z.pmDep, approx = gasWei * 1000000n / 10n ** 18n;   // price 1e6 (1 tUSD8 per tQDAY)
      console.log(`charge ${charged} units vs gas ${gasWei} wei * price = ${approx} units`);
      if (charged == null || charged * 100n < approx * 90n || charged * 100n > approx * 110n) fail("charge not within 10% of gas cost * price");
      const want = formatUnits(charged ?? 0n, 6) + ' tUSD8';
      if (!note.includes('paid the gas in tUSD8 through Clerk\'s paymaster (' + want + ')')) fail('the note does not name the tUSD8 charge ' + want);
      if (!/your key paid none/.test(note)) fail('the note does not say the approver paid no gas');
    } else {
      if (opPm !== '0x' + '0'.repeat(40)) fail('paymaster used although paused: ' + opPm);
      if (!(z.tq + z.tqDep < a.tq + a.tqDep)) fail('control: the treasury did not pay tQDAY');
      if (z.tu !== a.tu) fail('control: tUSD8 moved');
      if (/tUSD8/.test(note)) fail('control: the note claims tUSD8');
      if (!said.some((s) => /paymaster can't pay this one(: | \()paused/.test(s))) fail('control: the page did not say why the paymaster was skipped');
      if (!/the treasury account paid the gas, your key paid none/.test(note)) fail('control: note is not the plain gasless note');
    }
    await p.screenshot({ path: OUT + '/fork_paymaster_after.png', fullPage: true });
    if (dialogs.length) fail('dialogs: ' + dialogs.join(' | '));
    if (errors.length) fail('page errors: ' + errors.join(' | '));
    await ctx.close();
    console.log(process.exitCode ? 'PAYMASTER FORK CHECK FAILED (' + EXPECT + ')' : 'PAYMASTER FORK CHECK OK (' + EXPECT + ')');
  } catch (e) { fail(String(e)); console.log('PAYMASTER FORK CHECK FAILED (' + EXPECT + ')'); } finally { await b.close(); }
})();
