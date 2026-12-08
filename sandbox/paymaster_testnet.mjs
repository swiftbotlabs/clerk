// r19: Tusd8Paymaster on Aevum testnet, phase by phase (r19/TASK-paymaster-deploy.md). Keys are read in-process from KEYS
// (never printed); every phase prints only addresses, tx hashes, statuses and amounts, and records state in ST (JSON).
//   node sandbox/paymaster_testnet.mjs <phase>      phases: plan | deploy | setup | approve | stage | proof | check | pause | rollback | withdraw-stake
// FORK=1: the same phases against a LOCAL anvil fork of Aevum testnet (127.0.0.1:8565, chain id 44005) and the mock bundler
// (127.0.0.1:8927) - the rehearsal. Without FORK it talks to https://rpc-test.qday.info and https://bundler.qday.info.
// The proof: the clerk stages a 1-unit run on the RETIRED PayRunV3 0x1447… (held, never payable without the owner), then the owner's
// treasury Kernel account rejects it in a UserOperation whose gas the paymaster pays (charged in tUSD8). Nothing is paid to anyone.
import { readFileSync, writeFileSync, renameSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, encodePacked, keccak256, toHex, formatUnits, formatEther, decodeEventLog } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const FORK = process.env.FORK === '1';
const RPC = FORK ? 'http://127.0.0.1:8565' : 'https://rpc-test.qday.info';
const BUNDLER = FORK ? 'http://127.0.0.1:8927' : 'https://bundler.qday.info';
const ST = process.env.ST || (FORK ? 'e2e/work/paymaster-testnet-fork.json' : 'e2e/testnet_paymaster.json');
const KEYS = process.env.KEYS || `${homedir()}/agent/secrets/aevum_testnet_keys.json`;
const EP = '0x0000000071727De22E5E9d8BAf0edAc6f37da032', TUSD8 = '0x456569838f1d43009A91ebA4263147Afd7233483';
const TREASURY = '0xc0bC2ab048dCa250417bEaFf6B68A222a4ae2d1C', OWNER = '0x666Fd4F7E262A2bD4aE14bBB2B2eCAe1255C3739';
const RETIRED = '0x1447B820a51bb83FC58fB13BF3b8c791361C682b', LIVE_PAGE_RUN = '0x4De4Fa1F0e64C6dc080084098ca9c72789787985';
const CFG = { price: 1_000_000n, cap: 10n ** 16n, overhead: 35_000n, deposit: BigInt(process.env.DEPOSIT_WEI || 2n * 10n ** 16n),
  stake: BigInt(process.env.STAKE_WEI || 10n ** 17n), unstakeDelay: 86400, approve: BigInt(process.env.APPROVE_UNITS || 20_000n) };
const PM_VERIF = 150000n, PM_POSTOP = 80000n;
const OPT = '(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)';
const EPA = parseAbi([`function getUserOpHash(${OPT} op) view returns (bytes32)`, 'function getNonce(address sender, uint192 key) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)', 'function getDepositInfo(address) view returns ((uint256 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime) info)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)']);
const PMA = parseAbi(['function deposit() payable', 'function addStake(uint32) payable', 'function setAllowed(address,bool)', 'function setPaused(bool)',
  'function withdrawDeposit(address,uint256)', 'function unlockStake()', 'function withdrawStake(address)', 'function withdrawToken(address,uint256)',
  'function owner() view returns (address)', 'function paused() view returns (bool)', 'function allowed(address) view returns (bool)', 'function priceE18() view returns (uint256)',
  'function maxCostCap() view returns (uint256)', 'function postOpOverheadGas() view returns (uint256)', 'function preChargeFor(uint256) view returns (uint256)', 'function token() view returns (address)',
  'event Charged(address indexed sender, uint256 tokenCharged, uint256 tokenRefunded, uint256 actualGasCost, uint256 priceE18)']);
const ERC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const PR = parseAbi(['function stage((uint256 payeeAgentId,address payee,uint128 amount,bytes32 invoiceHash,bytes32 invoiceRef)[] lines) returns (uint256)',
  'function reject(uint256 runId, string reason)', 'function runs(uint256) view returns (uint8 status, address stagedBy, uint64 stagedAt, uint128 total, uint32 lineCount)',
  'function runCount() view returns (uint256)', 'function owner() view returns (address)', 'function registry() view returns (address)', 'function signedOnly(uint256) view returns (bool)']);
const REG = parseAbi(['function getAgentWallet(uint256) view returns (address)']);
const KER = parseAbi(['function execute(bytes32 mode, bytes executionCalldata)']);

const pub = createPublicClient({ transport: http(RPC, { timeout: 30000 }) });
const say = (...a) => console.log(...a);
const die = (m) => { console.log('STOP: ' + m); process.exit(1); };
function loadKeys() {
  const st = lstatSync(KEYS); if (st.isSymbolicLink() || !st.isFile() || st.size > 65536) die('keys file must be a small regular file');
  const k = JSON.parse(readFileSync(KEYS, 'utf8')); const o = privateKeyToAccount(k.owner.private_key), c = privateKeyToAccount(k.clerk.private_key);
  if (o.address.toLowerCase() !== OWNER.toLowerCase()) die('owner key is not 0x666F…');
  return { owner: o, clerk: c };
}
const loadSt = () => { try { return JSON.parse(readFileSync(ST, 'utf8')); } catch { return {}; } };
const saveSt = (s) => { writeFileSync(ST + '.tmp', JSON.stringify(s, null, 1)); renameSync(ST + '.tmp', ST); };
const wal = (acct) => createWalletClient({ account: acct, transport: http(RPC, { timeout: 30000 }) });
async function send(acct, req) {
  const w = wal(acct); const hash = await w.sendTransaction({ chain: null, type: 'legacy', ...req });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
  if (rc.status !== 'success') die('tx reverted ' + hash);
  return { hash, rc };
}
async function brpc(method, params) {
  const r = await fetch(BUNDLER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(String(j.error.message).slice(0, 300)); return j.result;
}
const hx = (n) => '0x' + BigInt(n).toString(16);
const rd = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

// One UserOperation from the treasury Kernel account, signed by the owner key, sent through the bundler (as the approval page does).
async function userOp(owner, target, inner, pm) {
  const callData = encodeFunctionData({ abi: KER, functionName: 'execute', args: ['0x' + '00'.repeat(32), encodePacked(['address', 'uint256', 'bytes'], [target, 0n, inner])] });
  const nonce = await rd(EP, EPA, 'getNonce', [TREASURY, 0n]);
  let call = 600000n; try { call = (await pub.estimateGas({ account: TREASURY, to: target, data: inner })) * 13n / 10n + 20000n; } catch {}
  const prio = BigInt(await brpc('rundler_maxPriorityFeePerGas', [])) * 5n / 4n;
  const base = (await pub.getBlock()).baseFeePerGas || 0n;
  const fee = 2n * base + prio, verif = 150000n, pre = 70000n + 16n * BigInt(Math.max(0, (inner.length - 2) / 2 - 36));
  const op = { sender: TREASURY, nonce, initCode: '0x', callData, accountGasLimits: encodePacked(['uint128', 'uint128'], [verif, call]), preVerificationGas: pre,
    gasFees: encodePacked(['uint128', 'uint128'], [prio, fee]), paymasterAndData: pm ? encodePacked(['address', 'uint128', 'uint128'], [pm, PM_VERIF, PM_POSTOP]) : '0x', signature: '0x' };
  const maxCost = (verif + call + pre + (pm ? PM_VERIF + PM_POSTOP : 0n)) * fee;
  if (pm) {
    const need = await rd(pm, PMA, 'preChargeFor', [maxCost]);
    const [alw, bal, dep, cap] = await Promise.all([rd(TUSD8, ERC, 'allowance', [TREASURY, pm]), rd(TUSD8, ERC, 'balanceOf', [TREASURY]), rd(EP, EPA, 'balanceOf', [pm]), rd(pm, PMA, 'maxCostCap')]);
    say(`paymaster pre-check: maxCost ${maxCost} wei (cap ${cap}), pre-charge ${need} units, treasury tUSD8 ${bal} allowance ${alw}, paymaster deposit ${dep}`);
    if (maxCost > cap || alw < need || bal < need || dep < maxCost) die('paymaster pre-check failed (nothing sent)');
  }
  const h = await rd(EP, EPA, 'getUserOpHash', [op]);
  op.signature = await owner.signMessage({ message: { raw: h } });
  const wire = { sender: TREASURY, nonce: hx(nonce), callData, callGasLimit: hx(call), verificationGasLimit: hx(verif), preVerificationGas: hx(pre),
    maxFeePerGas: hx(fee), maxPriorityFeePerGas: hx(prio), signature: op.signature };
  if (pm) Object.assign(wire, { paymaster: pm, paymasterVerificationGasLimit: hx(PM_VERIF), paymasterPostOpGasLimit: hx(PM_POSTOP), paymasterData: '0x' });
  // read-only estimate first (the bundler simulates validation, incl. its ERC-7562 checks); a refusal here sends nothing
  try { const est = await brpc('eth_estimateUserOperationGas', [wire, EP]); say('bundler estimate:', JSON.stringify(est)); }
  catch (e) { if (!FORK) die('bundler estimate refused: ' + e.message); say('estimate (mock bundler has none): ' + e.message.slice(0, 80)); }
  const uoh = await brpc('eth_sendUserOperation', [wire, EP]);
  say('userOpHash', uoh);
  for (let i = 0; i < 90; i++) {
    const r = await brpc('eth_getUserOperationReceipt', [uoh]).catch(() => null);
    if (r && r.receipt) return { uoh, tx: r.receipt.transactionHash, success: r.success === true || r.success === '0x1' };
    await new Promise((res) => setTimeout(res, 2000));
  }
  die('UserOperation not mined after 3 minutes (userOpHash ' + uoh + '): read state before retrying');
}

async function plan() {
  const [ob, tb, td, tu, cb] = await Promise.all([pub.getBalance({ address: OWNER }), pub.getBalance({ address: TREASURY }), rd(EP, EPA, 'balanceOf', [TREASURY]),
    rd(TUSD8, ERC, 'balanceOf', [TREASURY]), pub.getBalance({ address: '0xf166152955308B71C0a923AD1326812CDCeF8E5a' })]);
  const gp = await pub.getGasPrice();
  say(`chain ${await pub.getChainId()} ${FORK ? '(FORK)' : ''} gasPrice ${gp}; owner EOA ${formatEther(ob)} tQDAY; treasury ${formatEther(tb)} tQDAY + EP deposit ${formatEther(td)}, ${formatUnits(tu, 6)} tUSD8; clerk ${formatEther(cb)} tQDAY`);
  say(`owner locks: deposit ${formatEther(CFG.deposit)} + stake ${formatEther(CFG.stake)} (withdrawable; stake after unlock + ${CFG.unstakeDelay}s); gas ~2.0M x gasPrice for deploy+setup`);
  const st = loadSt(); if (st.paymaster) say('state:', JSON.stringify(st));
}

async function deploy(k) {
  const st = loadSt(); if (st.paymaster) die('already deployed: ' + st.paymaster);
  const art = JSON.parse(readFileSync('contracts/out/Tusd8Paymaster.sol/Tusd8Paymaster.json', 'utf8'));
  if (!/^0\.8\.34/.test(art.metadata?.compiler?.version || '')) die('artifact not built with solc 0.8.34');
  const w = wal(k.owner);
  const hash = await w.deployContract({ chain: null, type: 'legacy', abi: art.abi, bytecode: art.bytecode.object, args: [EP, TUSD8, OWNER, CFG.price, CFG.cap, CFG.overhead] });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180000 });
  if (rc.status !== 'success' || !rc.contractAddress) die('deploy failed ' + hash);
  saveSt({ paymaster: rc.contractAddress, deploy_tx: hash, deploy_block: String(rc.blockNumber), price: String(CFG.price), cap: String(CFG.cap), overhead: String(CFG.overhead) });
  say('DEPLOYED Tusd8Paymaster', rc.contractAddress, 'tx', hash, 'gasUsed', String(rc.gasUsed));
}

async function setup(k) {
  const st = loadSt(); const pm = st.paymaster || die('deploy first');
  if ((await rd(pm, PMA, 'owner')).toLowerCase() !== OWNER.toLowerCase()) die('paymaster owner is not 0x666F');
  const info = await rd(EP, EPA, 'getDepositInfo', [pm]);
  if (info.deposit < CFG.deposit) { const r = await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'deposit' }), value: CFG.deposit - info.deposit }); st.deposit_tx = r.hash; say('deposit', r.hash); }
  if (!info.staked) { const r = await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'addStake', args: [CFG.unstakeDelay] }), value: CFG.stake }); st.stake_tx = r.hash; say('stake', r.hash); }
  if (!(await rd(pm, PMA, 'allowed', [TREASURY]))) { const r = await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'setAllowed', args: [TREASURY, true] }) }); st.allow_tx = r.hash; say('allow-list treasury', r.hash); }
  saveSt(st); await check();
}

async function approve(k) {
  const st = loadSt(); const pm = st.paymaster || die('deploy first');
  if ((await rd(TUSD8, ERC, 'allowance', [TREASURY, pm])) >= CFG.approve) return say('allowance already set');
  const r = await userOp(k.owner, TUSD8, encodeFunctionData({ abi: ERC, functionName: 'approve', args: [pm, CFG.approve] }), null);
  if (!r.success) die('approve UserOperation failed ' + r.tx);
  st.approve_tx = r.tx; saveSt(st); say('treasury approved', String(CFG.approve), 'tUSD8 units to the paymaster, tx', r.tx);
}

async function stage(k) {
  const st = loadSt(); if (st.proof_run) return say('proof run already staged:', st.proof_run);
  if ((await rd(RETIRED, PR, 'owner')).toLowerCase() !== TREASURY.toLowerCase()) die('0x1447 owner is not the treasury');
  const reg = await rd(RETIRED, PR, 'registry'); const wallet = await rd(reg, REG, 'getAgentWallet', [2n]);
  if (await rd(RETIRED, PR, 'signedOnly', [2n])) die('Globex is signedOnly on 0x1447');
  const line = { payeeAgentId: 2n, payee: wallet, amount: 1n, invoiceHash: keccak256(toHex('r19 paymaster proof ' + new Date().toISOString())), invoiceRef: toHex('R19-PAYMASTER-PROOF', { size: 32 }) };
  const data = encodeFunctionData({ abi: PR, functionName: 'stage', args: [[line]] });
  const runId = (await pub.call({ account: k.clerk.address, to: RETIRED, data })).data;   // simulate first
  const r = await send(k.clerk, { to: RETIRED, data });
  st.proof_run = String(BigInt(runId)); st.stage_tx = r.hash; saveSt(st);
  say('clerk staged run', st.proof_run, 'on the retired PayRunV3 0x1447 (1 unit to Globex, held), tx', r.hash);
}

async function proof(k) {
  const st = loadSt(); const pm = st.paymaster || die('deploy first'); const run = BigInt(st.proof_run || die('stage first'));
  if (st.proof_tx) return say('proof already done:', st.proof_tx);
  const [status] = await rd(RETIRED, PR, 'runs', [run]); if (Number(status) !== 1) die('proof run is not staged (status ' + status + ')');
  const before = { tq: await pub.getBalance({ address: TREASURY }), tqDep: await rd(EP, EPA, 'balanceOf', [TREASURY]), tu: await rd(TUSD8, ERC, 'balanceOf', [TREASURY]),
    pmDep: await rd(EP, EPA, 'balanceOf', [pm]), ownerBal: await pub.getBalance({ address: OWNER }), ownerNonce: await pub.getTransactionCount({ address: OWNER }) };
  const r = await userOp(k.owner, RETIRED, encodeFunctionData({ abi: PR, functionName: 'reject', args: [run, 'r19 paymaster proof: gas paid in tUSD8'] }), pm);
  st.proof_tx = r.tx; st.proof_userop = r.uoh; saveSt(st);
  const rc = await pub.waitForTransactionReceipt({ hash: r.tx, timeout: 180000 });
  let ev = null, ch = null;
  for (const l of rc.logs) { try { const d = decodeEventLog({ abi: [...EPA, ...PMA], data: l.data, topics: l.topics });
    if (d.eventName === 'UserOperationEvent' && l.address.toLowerCase() === EP.toLowerCase()) ev = d.args; if (d.eventName === 'Charged' && l.address.toLowerCase() === pm.toLowerCase()) ch = d.args; } catch {} }
  const after = { tq: await pub.getBalance({ address: TREASURY }), tqDep: await rd(EP, EPA, 'balanceOf', [TREASURY]), tu: await rd(TUSD8, ERC, 'balanceOf', [TREASURY]),
    pmDep: await rd(EP, EPA, 'balanceOf', [pm]), ownerBal: await pub.getBalance({ address: OWNER }), ownerNonce: await pub.getTransactionCount({ address: OWNER }) };
  const [st2] = await rd(RETIRED, PR, 'runs', [run]);
  const ok = r.success && ev && ev.success && ev.paymaster.toLowerCase() === pm.toLowerCase() && ch && Number(st2) === 3 && after.tq === before.tq && after.tqDep === before.tqDep
    && before.tu - after.tu === ch.tokenCharged && before.pmDep - after.pmDep === ev.actualGasCost && after.ownerBal === before.ownerBal && after.ownerNonce === before.ownerNonce
    && rc.from.toLowerCase() !== OWNER.toLowerCase();
  Object.assign(st, { proof_ok: Boolean(ok), proof_sender: rc.from, proof_gas_wei: String(ev?.actualGasCost ?? ''), proof_tusd8_units: String(ch?.tokenCharged ?? ''),
    proof_date: new Date().toISOString().slice(0, 16) + 'Z' }); saveSt(st);
  say(`run ${run} status ${st2}; tx ${r.tx} sent by ${rc.from}; UserOperationEvent paymaster ${ev?.paymaster} success ${ev?.success}; gas ${ev?.actualGasCost} wei from the paymaster deposit; treasury tUSD8 -${before.tu - after.tu} (Charged ${ch?.tokenCharged}); treasury tQDAY change ${after.tq - before.tq} + deposit ${after.tqDep - before.tqDep}; owner key balance change ${after.ownerBal - before.ownerBal}, nonce ${before.ownerNonce}->${after.ownerNonce}`);
  if (!ok) die('PROOF READ-BACK FAILED (see above)');
  say('PAYMASTER PROOF OK: ' + r.tx);
}

async function check() {
  const st = loadSt(); const pm = st.paymaster || die('no paymaster in ' + ST);
  const info = await rd(EP, EPA, 'getDepositInfo', [pm]);
  const [own, paused, allowed, price, cap, oh, tok, alw, pmTok] = await Promise.all([rd(pm, PMA, 'owner'), rd(pm, PMA, 'paused'), rd(pm, PMA, 'allowed', [TREASURY]), rd(pm, PMA, 'priceE18'),
    rd(pm, PMA, 'maxCostCap'), rd(pm, PMA, 'postOpOverheadGas'), rd(pm, PMA, 'token'), rd(TUSD8, ERC, 'allowance', [TREASURY, pm]), rd(TUSD8, ERC, 'balanceOf', [pm])]);
  say(`CHECK paymaster ${pm}: owner ${own} paused ${paused} treasuryAllowed ${allowed} price ${price} cap ${cap} overhead ${oh} token ${tok}; EP deposit ${info.deposit} staked ${info.staked} stake ${info.stake} delay ${info.unstakeDelaySec} withdrawTime ${info.withdrawTime}; treasury allowance ${alw}; paymaster tUSD8 ${pmTok}`);
  const ok = own.toLowerCase() === OWNER.toLowerCase() && tok.toLowerCase() === TUSD8.toLowerCase() && price === CFG.price && cap === CFG.cap && oh === CFG.overhead;
  if (!ok) die('CHECK FAILED: constructor values differ'); say('CHECK OK');
}

async function pause(k, on = true) { const pm = loadSt().paymaster || die('no paymaster'); say('setPaused', on, (await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'setPaused', args: [on] }) })).hash); }
async function rollback(k) {
  const pm = loadSt().paymaster || die('no paymaster'); await pause(k, true);
  const dep = await rd(EP, EPA, 'balanceOf', [pm]);
  if (dep > 0n) say('withdrawDeposit', String(dep), (await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'withdrawDeposit', args: [OWNER, dep] }) })).hash);
  const tok = await rd(TUSD8, ERC, 'balanceOf', [pm]);
  if (tok > 0n) say('withdrawToken to treasury', String(tok), (await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'withdrawToken', args: [TREASURY, tok] }) })).hash);
  const info = await rd(EP, EPA, 'getDepositInfo', [pm]);
  if (info.staked) say('unlockStake', (await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'unlockStake' }) })).hash, '- withdraw-stake after', CFG.unstakeDelay, 's');
}
async function withdrawStake(k) { const pm = loadSt().paymaster || die('no paymaster'); say('withdrawStake', (await send(k.owner, { to: pm, data: encodeFunctionData({ abi: PMA, functionName: 'withdrawStake', args: [OWNER] }) })).hash); }

const phase = process.argv[2];
if (!FORK && process.env.I_AM_THE_LOCAL_AGENT !== '1' && !['plan', 'check'].includes(phase)) die('testnet phases that send run only from the local agent task (I_AM_THE_LOCAL_AGENT=1)');
if ((await pub.getChainId()) !== 44005) die('chain id is not 44005 (fork: run anvil without --chain-id)');
const needKeys = !['plan', 'check'].includes(phase);
const k = needKeys ? loadKeys() : null;
const P = { plan, deploy: () => deploy(k), setup: () => setup(k), approve: () => approve(k), stage: () => stage(k), proof: () => proof(k), check,
  pause: () => pause(k, true), rollback: () => rollback(k), 'withdraw-stake': () => withdrawStake(k) };
if (!P[phase]) die('phase? ' + Object.keys(P).join(' | '));
void LIVE_PAGE_RUN; void realpathSync;
await P[phase]();
process.exit(0);   // viem's receipt-wait timers would otherwise keep the process alive for minutes
