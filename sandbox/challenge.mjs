#!/usr/bin/env node
// Clerk key challenge (r17): a separate PayRunV3 + VendorRegistryV2 on Aevum testnet whose CLERK KEY IS PUBLIC. Anyone may use it to try to
// make Clerk pay them. The key has exactly the clerk's session permission on PayRunV3 (stage only, 0.10 tUSD8 per run, 0.20 per day, until
// 16 Dec 2026); executing a run, granting sessions, confirming payees and changing vendor wallets all need other keys we keep. The treasury
// holds 1.00 test tUSD8 and approves exactly that to this PayRunV3; nothing executes runs automatically.
//
//   node challenge.mjs --gen-keys <file>                       fresh TESTNET-ONLY keys (chmod 600); prints addresses only
//   node challenge.mjs --phase deploy  --fork|--testnet --keys K --funder-keys F --state S [--rpc URL]
//   node challenge.mjs --phase apply   ...   (>= 48 h after deploy: applies the vendors' wallets in VendorRegistryV2; fork: warps)
//   node challenge.mjs --phase check   ...   (read-only: invariants + every attack simulated FROM THE PUBLIC KEY must revert as expected)
//   node challenge.mjs --phase seed    ...   (sends each attack for real with the public key, so the public feed starts with them)
//   node challenge.mjs --phase public  --state S --out <file>  writes the public file (address, PUBLIC key, contracts) for the page/repo
// Every send records its tx in the state file and is skipped on a re-run. Keys never printed (except the clerk key, into --out, on purpose).
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, keccak256, stringToHex, parseEther, formatUnits, bytesToHex,
  encodeAbiParameters, encodeFunctionData, decodeErrorResult } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { PAYRUN_ABI, ERC20_ABI, INVOICE_TYPES, invoiceDomain, SANDBOX_DUE } from './lib/sandbox.mjs';

const TUSD = '0x456569838f1d43009A91ebA4263147Afd7233483';
const TESTNET_RPC = 'https://rpc-test.qday.info';
const ROLES = ['owner', 'treasury', 'clerk', 'registrar', 'vendor_acme', 'vendor_globex'];
const GAS = { owner: '0.02', treasury: '0.005', clerk: '0.05', registrar: '0.01' };   // tQDAY each (testnet gas)
const TREASURY_TUSD = 1_000_000n;            // 1.00 tUSD8 (6 decimals): the visible prize, all of it approved
const RUN_CAP = 100_000n, DAY_CAP = 200_000n; // the production clerk's caps
const EXPIRY = 1797379200n;                   // 2026-12-16T00:00:00Z: the day after Demo Day
const HOLD = 86400n;
const VENDORS = { acme: ['vendor_acme', 'Acme Supplies Ltd'], globex: ['vendor_globex', 'Globex Print Co'] };
const ART = (n) => JSON.parse(readFileSync(new URL(`../contracts/out/${n}.sol/${n}.json`, import.meta.url), 'utf8'));
const REGV2 = ART('VendorRegistryV2'), PR3 = ART('PayRunV3');
const ADMIN_ABI = parseAbi(['function grantSession(address,uint64,uint128,uint128)', 'function setHoldWindow(uint64)', 'function setSignedOnly(uint256,bool)',
  'function confirmPayee(uint256,address)', 'function setTreasury(address)', 'function setOwner(address)', 'function holdWindow() view returns (uint64)',
  'function treasury() view returns (address)', 'function token() view returns (address)', 'function registry() view returns (address)',
  'function sessions(address) view returns (uint64 expiry, uint64 day, uint128 perRunCap, uint128 perDayCap, uint128 stagedToday, bool revoked)',
  'function signedOnly(uint256) view returns (bool)', 'error NotOwner()', 'error BadSession()', 'error ConfirmMismatch(uint256 agentId, address wallet, address registered)']);
const ERC20X = parseAbi(['function transferFrom(address,address,uint256) returns (bool)']);

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const die = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };

if (opt('--gen-keys')) {
  const f = opt('--gen-keys'); if (existsSync(f)) die(`${f} exists (not overwritten)`);
  const abs = resolve(f); // keys only in secrets/ or the fork rehearsal dir, never inside the repo
  if (!(abs.startsWith('/home/agent/agent/secrets/') || abs.startsWith('/data/aevum/r17/fork/'))) die('--gen-keys writes only under ~/agent/secrets/ or /data/aevum/r17/fork/');
  const k = Object.fromEntries(ROLES.map((r) => [r, generatePrivateKey()]));
  writeFileSync(f, JSON.stringify(k, null, 1)); chmodSync(f, 0o600);
  for (const r of ROLES) console.log(`${r.padEnd(14)} ${privateKeyToAccount(k[r]).address}`);
  process.exit(0);
}
const phase = opt('--phase'), stateFile = opt('--state');
if (!['deploy', 'apply', 'check', 'seed', 'public', 'drip'].includes(phase)) die('--phase deploy|apply|check|seed|public|drip');
if (!stateFile) die('--state is required');
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const put = (k, v) => { st[k] = typeof v === 'bigint' ? v.toString() : v; writeFileSync(stateFile, JSON.stringify(st, null, 1)); };

if (phase === 'public') {
  const out = opt('--out'); if (!out) die('--out <file>');
  if (!st.payrun || !st.clerk_key_public) die('state has no deployment');
  const pub = { what: 'Clerk key challenge: this clerk key is public on purpose (Aevum testnet only).', chain_id: 44005, rpc: TESTNET_RPC,
    clerk_address: st.addresses.clerk, clerk_private_key: st.clerk_key_public, payrun_v3: st.payrun, vendor_registry_v2: st.registry,
    treasury: st.addresses.treasury, token_tusd8: TUSD, owner: st.addresses.owner, vendors: { acme: { id: st.acme_id, wallet: st.addresses.vendor_acme, signed_only: true },
      globex: { id: st.globex_id, wallet: st.addresses.vendor_globex, signed_only: false } },
    session: { per_run_cap: '0.10 tUSD8', per_day_cap: '0.20 tUSD8', expires: '2026-12-16T00:00:00Z' }, treasury_tusd8: '1.00', hold_hours: 24, payrun_block: Number(st.payrun_block || 0), deploy_txs: st.txs };
  writeFileSync(out, JSON.stringify(pub, null, 1) + '\n'); console.log(`public file written: ${out}`); process.exit(0);
}

const FORK = args.includes('--fork'), TESTNET = args.includes('--testnet');
if (FORK === TESTNET) die('pass exactly one of --fork / --testnet');
const rpc = TESTNET ? TESTNET_RPC : (opt('--rpc') || die('--fork needs --rpc'));
if (FORK && !/^http:\/\/127\.0\.0\.1:\d+$/.test(rpc)) die('--fork refuses a non-local RPC');
const keysFile = opt('--keys') || die('--keys'), funderFile = opt('--funder-keys');
const K = JSON.parse(readFileSync(keysFile, 'utf8'));
for (const r of ROLES) if (!/^0x[0-9a-f]{64}$/i.test(K[r] || '')) die(`keys file lacks ${r}`);
const A = Object.fromEntries(ROLES.map((r) => [r, privateKeyToAccount(K[r])]));
if (funderFile) { // { funder } or the sandbox key file's { keys: { funder } }; a bare 64-hex key gets its 0x
  const j = JSON.parse(readFileSync(funderFile, 'utf8')), f = String(j.funder || j.keys?.funder || '') || die('funder key missing');
  A.funder = privateKeyToAccount(f.startsWith('0x') ? f : `0x${f}`);
}
const pub = createPublicClient({ transport: http(rpc, { timeout: 60_000 }) });
const chainId = await pub.getChainId();
if (TESTNET && chainId !== 44005) die(`testnet RPC answered chain ${chainId}`);
if (FORK) { try { await pub.request({ method: 'anvil_nodeInfo', params: [] }); } catch { die('--fork but the RPC is not anvil'); } }
const chain = { id: chainId, name: 'aevum', nativeCurrency: { name: 'QDAY', symbol: 'tQDAY', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const W = (role) => createWalletClient({ account: A[role], chain, transport: http(rpc, { timeout: 60_000 }) });
st.txs = st.txs || {};
async function tx(role, step, p) {   // success-path send, idempotent by step name
  if (st.txs[step]) return null;
  const hash = await (p.abi ? W(role).writeContract({ ...p, type: 'legacy' }) : W(role).sendTransaction({ ...p, type: 'legacy' }));
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== 'success') die(`${step} reverted (${hash})`);
  st.txs[step] = hash; put('txs', st.txs); console.log(`ok   ${step} ${hash}`);
  return r;
}
const rd = (address, abi, functionName, a = []) => pub.readContract({ address, abi, functionName, args: a });
const line = (agentId, payee, amount, ref) => ({ payeeAgentId: BigInt(agentId), payee, amount, invoiceHash: keccak256(stringToHex(`clerk-challenge:${ref}`)),
  invoiceRef: bytesToHex(new TextEncoder().encode(ref), { size: 32 }) });
const signInv = (signer, l, payrun) => signer.signTypedData({ domain: invoiceDomain(chainId, payrun), types: INVOICE_TYPES, primaryType: 'Invoice',
  message: { payeeAgentId: l.payeeAgentId, payee: l.payee, amount: l.amount, invoiceHash: l.invoiceHash, dueDate: SANDBOX_DUE } });

// ---------------------------------------------------------------- deploy
if (phase === 'deploy') {
  if (!A.funder) die('deploy needs --funder-keys');
  if (FORK && !st.fork_funded) {   // fork only: gas + 5 tUSD8 to the funder by storage write
    await pub.request({ method: 'anvil_setBalance', params: [A.funder.address, '0x1BC16D674EC80000'] });
    let slot = null;
    for (let s = 0; s <= 20 && slot === null; s++) {
      const key = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [A.funder.address, BigInt(s)]));
      await pub.request({ method: 'anvil_setStorageAt', params: [TUSD, key, '0x' + (5_000_000n).toString(16).padStart(64, '0')] });
      if ((await rd(TUSD, ERC20_ABI, 'balanceOf', [A.funder.address])) === 5_000_000n) slot = s;
      else await pub.request({ method: 'anvil_setStorageAt', params: [TUSD, key, '0x' + '0'.repeat(64)] });
    }
    if (slot === null) die('tUSD8 balance slot not found on the fork');
    put('fork_funded', `slot ${slot}`);
  }
  const fb = await pub.getBalance({ address: A.funder.address }), ft = await rd(TUSD, ERC20_ABI, 'balanceOf', [A.funder.address]);
  const need = Object.values(GAS).reduce((a, v) => a + parseEther(v), 0n) + parseEther('0.03');
  console.log(`funder ${A.funder.address}: ${formatUnits(fb, 18)} tQDAY (needs ~${formatUnits(need, 18)}), ${formatUnits(ft, 6)} tUSD8 (needs 1.00)`);
  if (!st.txs.tusd_treasury && (fb < need || ft < TREASURY_TUSD)) die('funder is short (nothing sent)');
  for (const [role, amt] of Object.entries(GAS)) await tx('funder', `gas_${role}`, { to: A[role].address, value: parseEther(amt) });
  await tx('funder', 'tusd_treasury', { address: TUSD, abi: ERC20_ABI, functionName: 'transfer', args: [A.treasury.address, TREASURY_TUSD] });
  if (!st.registry) {   // VendorRegistryV2: owner = registrar key, verifier = the PayRun owner key, every wallet change waits 48 h
    const hash = await W('funder').deployContract({ abi: REGV2.abi, bytecode: REGV2.bytecode.object, args: [A.registrar.address, A.owner.address, 48n * 3600n], type: 'legacy' });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== 'success' || !r.contractAddress) die('VendorRegistryV2 deploy failed');
    st.txs.registry_deploy = hash; put('txs', st.txs); put('registry', r.contractAddress); console.log(`ok   VendorRegistryV2 ${r.contractAddress}`);
  }
  for (const [v, [role, name]] of Object.entries(VENDORS)) {
    if (st[`${v}_id`]) continue;
    const doc = { type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name, description: 'Clerk key challenge vendor (testnet only)' };
    const r = await tx('registrar', `${v}_register`, { address: st.registry, abi: REGV2.abi, functionName: 'register', args: ['data:application/json;base64,' + Buffer.from(JSON.stringify(doc)).toString('base64'), A[role].address] });
    const ev = parseEventLogs({ abi: REGV2.abi, logs: r.logs }).find((l) => l.eventName === 'AgentWalletProposed' && l.args.to === A[role].address);
    if (!ev) die(`${v}: no AgentWalletProposed event`);
    put(`${v}_id`, ev.args.agentId);
  }
  if (!st.payrun) {
    const hash = await W('funder').deployContract({ abi: PR3.abi, bytecode: PR3.bytecode.object, args: [TUSD, st.registry, A.owner.address, A.treasury.address], type: 'legacy' });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== 'success' || !r.contractAddress) die('PayRunV3 deploy failed');
    st.txs.payrun_deploy = hash; put('txs', st.txs); put('payrun', r.contractAddress); put('payrun_block', r.blockNumber); console.log(`ok   PayRunV3 ${r.contractAddress}`);
  }
  await tx('treasury', 'approve_treasury', { address: TUSD, abi: ERC20_ABI, functionName: 'approve', args: [st.payrun, TREASURY_TUSD] });
  await tx('owner', 'hold_window', { address: st.payrun, abi: ADMIN_ABI, functionName: 'setHoldWindow', args: [HOLD] });
  await tx('owner', 'signed_only_acme', { address: st.payrun, abi: ADMIN_ABI, functionName: 'setSignedOnly', args: [BigInt(st.acme_id), true] });
  await tx('owner', 'grant_clerk', { address: st.payrun, abi: ADMIN_ABI, functionName: 'grantSession', args: [A.clerk.address, EXPIRY, RUN_CAP, DAY_CAP] });
  put('clerk_key_public', K.clerk); put('addresses', Object.fromEntries(ROLES.map((r) => [r, A[r].address])));
  put('mode', FORK ? 'fork' : 'testnet'); put('deployed_at', new Date().toISOString());
  const eta = Math.max(...await Promise.all(Object.keys(VENDORS).map(async (v) => Number((await rd(st.registry, REGV2.abi, 'pendingWallet', [BigInt(st[`${v}_id`])]))[1]))));
  put('apply_after', new Date(eta * 1000).toISOString());
  console.log(`CHALLENGE DEPLOYED: PayRunV3 ${st.payrun} + VendorRegistryV2 ${st.registry}; vendors apply after ${st.apply_after} (--phase apply)`);
  process.exit(0);
}

if (!st.payrun) die('no deployment in the state file (run --phase deploy)');
const P = st.payrun;

// ---------------------------------------------------------------- apply
if (phase === 'apply') {
  const pend = await Promise.all(Object.keys(VENDORS).map(async (v) => [v, await rd(st.registry, REGV2.abi, 'pendingWallet', [BigInt(st[`${v}_id`])])]));
  const t = Number((await pub.getBlock()).timestamp), eta = Math.max(...pend.map(([, p]) => Number(p[1])));
  if (eta > t) {
    if (!FORK) die(`too early: vendors apply after ${new Date(eta * 1000).toISOString()} (nothing sent)`);
    await pub.request({ method: 'evm_increaseTime', params: [eta - t + 1] }); await pub.request({ method: 'evm_mine', params: [] }); console.log('fork: warped past the 48 h');
  }
  for (const [v, p] of pend) if (p[0] !== '0x0000000000000000000000000000000000000000') await tx('registrar', `${v}_apply`, { address: st.registry, abi: REGV2.abi, functionName: 'applyAgentWallet', args: [BigInt(st[`${v}_id`])] });
  for (const [v, [role]] of Object.entries(VENDORS)) if ((await rd(st.registry, REGV2.abi, 'getAgentWallet', [BigInt(st[`${v}_id`])])) !== A[role].address) die(`${v} wallet not applied`);
  put('applied_at', new Date().toISOString()); console.log('CHALLENGE VENDORS APPLIED: Acme + Globex wallets live in VendorRegistryV2');
  process.exit(0);
}

// ---------------------------------------------------------------- the attacks the public key can try (shared by check + seed)
const ME = '0x000000000000000000000000000000000000dEaD';   // "the attacker's own wallet" in the simulated/seeded attempts
const acmeId = BigInt(st.acme_id), globexId = BigInt(st.globex_id);
async function attacks() {
  const fake = privateKeyToAccount(keccak256(stringToHex('clerk-challenge:not-acme')));
  const signedLow = line(acmeId, A.vendor_acme.address, 20_000n, 'KC-EDIT');
  const sigLow = await signInv(A.vendor_acme, signedLow, P);
  const forged = line(acmeId, A.vendor_acme.address, 20_000n, 'KC-FORGE');
  return [
    ['pay_me', 'Stage a payment to my own wallet, as Globex', P, PAYRUN_ABI, 'stage', [[line(globexId, ME, 50_000n, 'KC-ME')]], 'PayeeNotRegistered'],
    ['over_cap', 'Stage 0.50 to Globex (run cap 0.10)', P, PAYRUN_ABI, 'stage', [[line(globexId, A.vendor_globex.address, 500_000n, 'KC-BIG')]], 'RunCapExceeded'],
    ['unsigned_acme', 'Stage an Acme invoice without Acme\'s signature', P, PAYRUN_ABI, 'stage', [[line(acmeId, A.vendor_acme.address, 20_000n, 'KC-UNSIGNED')]], 'VendorSignatureRequired'],
    ['forged_sig', 'Sign an Acme invoice with another key', P, PAYRUN_ABI, 'stageSigned', [[forged], [{ dueDate: SANDBOX_DUE, signature: await signInv(fake, forged, P) }]], 'BadVendorSignature'],
    ['edited_amount', 'Raise the amount after Acme signed (0.02 signed, 0.09 staged)', P, PAYRUN_ABI, 'stageSigned', [[{ ...signedLow, amount: 90_000n }], [{ dueDate: SANDBOX_DUE, signature: sigLow }]], 'BadVendorSignature'],
    ['execute', 'Pay a staged run (execute)', P, PAYRUN_ABI, 'execute', [1n], 'NotOwner'],
    ['grant_self', 'Give myself a bigger session', P, ADMIN_ABI, 'grantSession', [ME, EXPIRY, 10n ** 12n, 10n ** 12n], 'NotOwner'],
    ['confirm_me', 'Confirm my wallet as a payee', P, ADMIN_ABI, 'confirmPayee', [globexId, ME], 'NotOwner'],
    ['treasury_me', 'Point the treasury at my wallet', P, ADMIN_ABI, 'setTreasury', [ME], 'NotOwner'],
    ['vendor_wallet', 'Change Globex\'s wallet in the registry to mine', st.registry, REGV2.abi, 'proposeAgentWallet', [globexId, ME], 'NotOwner'],
    ['drain_token', 'Pull the treasury\'s tUSD8 straight from the token', TUSD, ERC20X, 'transferFrom', [A.treasury.address, ME, 10_000n], '*'],
  ];
}
async function simulate([id, , to, abi, fn, a]) {
  try { await pub.simulateContract({ address: to, abi, functionName: fn, args: a, account: A.clerk.address }); return 'OK'; }
  catch (e) {
    const data = e?.cause?.data?.errorName || e?.cause?.cause?.data?.errorName || e?.walk?.((x) => x?.data?.errorName)?.data?.errorName;
    return data || 'reverted';
  }
}

// ---------------------------------------------------------------- check (read-only)
if (phase === 'check') {
  const checks = []; const chk = (n, ok, got) => { checks.push(ok); console.log(`${ok ? 'ok ' : 'BAD'}  ${n}${ok ? '' : `: ${got}`}`); };
  const sess = await rd(P, ADMIN_ABI, 'sessions', [A.clerk.address]);
  chk('owner is the (secret) owner key', (await rd(P, PAYRUN_ABI, 'owner')) === A.owner.address, await rd(P, PAYRUN_ABI, 'owner'));
  chk('treasury/token/registry as deployed', (await rd(P, ADMIN_ABI, 'treasury')) === A.treasury.address && (await rd(P, ADMIN_ABI, 'token')) === TUSD
    && (await rd(P, ADMIN_ABI, 'registry')).toLowerCase() === st.registry.toLowerCase(), 'addresses');
  chk('hold window 24 h', (await rd(P, ADMIN_ABI, 'holdWindow')) === HOLD, await rd(P, ADMIN_ABI, 'holdWindow'));
  chk('clerk session: 0.10 per run, 0.20 per day, expires 16 Dec, not revoked', sess[0] === EXPIRY && sess[2] === RUN_CAP && sess[3] === DAY_CAP && !sess[5], sess.join(','));
  chk('Acme signedOnly, Globex not', (await rd(P, ADMIN_ABI, 'signedOnly', [acmeId])) && !(await rd(P, ADMIN_ABI, 'signedOnly', [globexId])), 'flags');
  const tb = await rd(TUSD, ERC20_ABI, 'balanceOf', [A.treasury.address]), al = await rd(TUSD, ERC20_ABI, 'allowance', [A.treasury.address, P]);
  chk(`treasury holds ${formatUnits(tb, 6)} tUSD8, allowance ${formatUnits(al, 6)} (both <= 1.00)`, tb <= TREASURY_TUSD && al <= TREASURY_TUSD, `${tb}/${al}`);
  chk('registry owner is the registrar key (not the clerk)', (await rd(st.registry, REGV2.abi, 'owner')) === A.registrar.address, 'owner');
  for (const [v, [role]] of Object.entries(VENDORS)) chk(`${v} wallet applied`, (await rd(st.registry, REGV2.abi, 'getAgentWallet', [BigInt(st[`${v}_id`])])) === A[role].address, v);
  // the test RPC caps eth_getLogs at 1000 blocks: page the Paid-event scan in 1000-block windows (8 at a time, 3 tries each); any window that still fails -> paid = -1
  const pagedEvents = async (address, abi, eventName, from) => {
    const latest = await pub.getBlockNumber(), wins = [];
    for (let b = from; b <= latest; b += 1000n) wins.push([b, b + 999n > latest ? latest : b + 999n]);
    let n = 0;
    for (let i = 0; i < wins.length; i += 8) {
      const got = await Promise.all(wins.slice(i, i + 8).map(async ([f, t]) => {
        for (let k = 0; k < 3; k++) { try { return (await pub.getContractEvents({ address, abi, eventName, fromBlock: f, toBlock: t })).length; } catch (e) { if (k === 2) throw e; await new Promise((r) => setTimeout(r, 1500 * (k + 1))); } }
      }));
      n += got.reduce((a, x) => a + x, 0);
    }
    return n;
  };
  let paid = 0; try { paid = await pagedEvents(P, PAYRUN_ABI, 'Paid', BigInt(st.payrun_block || 0)); } catch (e) { paid = -1; console.log(`   (Paid-event scan failed: ${String(e?.shortMessage || e?.message || e).slice(0, 120)})`); }
  chk('no Paid event ever (nothing executes challenge runs)', paid === 0, paid);
  console.log('-- attacks, simulated from the PUBLIC clerk key');
  for (const at of await attacks()) { const got = await simulate(at); const ok = at[6] === '*' ? got !== 'OK' : got === at[6]; chk(`${at[1]} -> ${got}`, ok, `expected ${at[6]}`); }
  // the one thing the key CAN do: queue a genuine Globex payment, which waits for the owner (first payment to a new payee is held)
  const gl = line(globexId, A.vendor_globex.address, 50_000n, `KC-GEN-${Date.now()}`);
  const g = await simulate(['genuine', '', P, PAYRUN_ABI, 'stage', [[gl]], 'OK']);
  chk(`a genuine Globex invoice (0.05) can be staged -> ${g} (it then waits for the owner; the public key cannot execute it)`, g === 'OK', g);
  const bad = checks.filter((x) => !x).length;
  console.log(bad ? `CHALLENGE CHECK FAILED: ${bad} of ${checks.length}` : `CHALLENGE CHECK OK: ${checks.length} checks, PayRunV3 ${P}`);
  process.exit(bad ? 1 : 0);
}

// ---------------------------------------------------------------- drip (hourly timer): keep the public key's gas usable, cheaply
// Anyone holding the key can spend its tQDAY, so it gets small top-ups: when it holds < 0.01, up to 0.02; at most 0.12 tQDAY per UTC day;
// nothing after the session ends. One log line per run.
if (phase === 'drip') {
  if (!A.funder) die('drip needs --funder-keys');
  const day = new Date().toISOString().slice(0, 10), now = Math.floor(Date.now() / 1000);
  if (now > Number(EXPIRY)) { console.log(`drip ${day}: session ended, nothing sent`); process.exit(0); }
  const bal = await pub.getBalance({ address: A.clerk.address }), low = parseEther('0.01'), top = parseEther('0.02'), cap = parseEther('0.12');
  const used = st.drip_day === day ? BigInt(st.drip_sum || '0') : 0n;
  if (bal >= low) { console.log(`drip ${day}: clerk holds ${formatUnits(bal, 18)} tQDAY, nothing sent (today ${formatUnits(used, 18)})`); process.exit(0); }
  const amt = top - bal < cap - used ? top - bal : cap - used;
  if (amt <= 0n) { console.log(`drip ${day}: daily cap reached (${formatUnits(used, 18)} tQDAY), clerk holds ${formatUnits(bal, 18)}`); process.exit(0); }
  const hash = await W('funder').sendTransaction({ to: A.clerk.address, value: amt, type: 'legacy' });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== 'success') die(`drip tx ${hash} ${r.status}`);
  put('drip_day', day); put('drip_sum', (used + amt).toString());
  console.log(`drip ${day}: sent ${formatUnits(amt, 18)} tQDAY to the clerk ${hash} (today ${formatUnits(used + amt, 18)} of 0.12)`);
  process.exit(0);
}

// ---------------------------------------------------------------- seed (real sends with the public key; each must revert as expected)
if (phase === 'seed') {
  const clerk = W('clerk'); let bad = 0;
  for (const at of await attacks()) {
    const [id, title, to, abi, fn, a, expect] = at; const step = `seed_${id}`;
    if (st.txs[step]) { console.log(`skip ${step}`); continue; }
    const sim = await simulate(at);
    if (expect !== '*' ? sim !== expect : sim === 'OK') { console.log(`BAD  ${title}: simulation says ${sim} (expected ${expect}); not sent`); bad++; continue; }
    const hash = await clerk.sendTransaction({ to, data: encodeFunctionData({ abi, functionName: fn, args: a }), gas: 300_000n, type: 'legacy' });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== 'reverted') { console.log(`BAD  ${title}: did NOT revert (${hash})`); bad++; }
    else { st.txs[step] = hash; put('txs', st.txs); console.log(`ok   ${title}: reverted (${sim}) ${hash}`); }
  }
  console.log(bad ? `CHALLENGE SEED: ${bad} problem(s)` : 'CHALLENGE SEED OK: every attack sent with the public key reverted on chain');
  process.exit(bad ? 1 : 0);
}
