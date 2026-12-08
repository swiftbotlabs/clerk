// Local stand-in for Aevum's ERC-4337 bundler (bundler.qday.info, Rundler, EntryPoint v0.7) for fork tests ONLY: it listens on
// 127.0.0.1:${PORT} and talks only to the local anvil fork. eth_sendUserOperation: checks the fee floor and the pre-verification gas,
// simulates handleOps with eth_call (a bad signature -> an error like Rundler's "validation reverted: AA2x"), then submits handleOps
// from its own impersonated address (BUNDLER) so the test can see who paid the gas. MODE=refuse answers every send with an error; MODE=noreceipt sends but never answers eth_getUserOperationReceipt.
//   PORT=8917 RPC=http://127.0.0.1:8555 node sandbox/mock_bundler.mjs
import http from 'node:http';
import { createPublicClient, http as vhttp, encodeFunctionData, encodePacked, parseAbi, decodeEventLog } from 'viem';
const PORT = Number(process.env.PORT || 8917), RPC = process.env.RPC || 'http://127.0.0.1:8555', MODE = process.env.MODE || 'ok';
if (!/^http:\/\/127\.0\.0\.1:/.test(RPC)) throw new Error('mock bundler: local RPC only');
export const BUNDLER = '0x00000000000000000000000000000000b0d1e400';
const EP = '0x0000000071727De22E5E9d8BAf0edAc6f37da032', FLOOR = 1000000000n, MIN_PVG = 45000n;
const OP = '(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)';
const ABI = parseAbi([`function handleOps(${OP}[] ops, address beneficiary)`, `function getUserOpHash(${OP} op) view returns (bytes32)`,
  'function getDepositInfo(address account) view returns ((uint256 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime) info)',
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)']);
const pub = createPublicClient({ transport: vhttp(RPC) });
const raw = async (method, params) => { const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; };
const receipts = new Map(); const log = (...a) => console.log(new Date().toISOString(), ...a);
async function send(w) {
  if (MODE === 'refuse') throw new Error('mock bundler: refusing every UserOperation (MODE=refuse)');
  const n = (k) => BigInt(w[k]);
  if (n('maxPriorityFeePerGas') < FLOOR) throw new Error('maxPriorityFeePerGas below the bundler floor');
  if (n('preVerificationGas') < MIN_PVG) throw new Error('preVerificationGas too low');
  // r19: v0.7 paymaster fields. Like Rundler under ERC-7562, refuse a paymaster that is not staked (ours reads its own storage and
  // the token's in validation and returns a context, which only a staked paymaster may do).
  let pmd = '0x';
  if (w.paymaster) {
    const info = await pub.readContract({ address: EP, abi: ABI, functionName: 'getDepositInfo', args: [w.paymaster] });
    if (!info.staked) throw new Error('paymaster ' + w.paymaster + ' is not staked');
    pmd = encodePacked(['address', 'uint128', 'uint128', 'bytes'], [w.paymaster, n('paymasterVerificationGasLimit'), n('paymasterPostOpGasLimit'), w.paymasterData || '0x']);
  }
  const op = { sender: w.sender, nonce: n('nonce'), initCode: '0x', callData: w.callData,
    accountGasLimits: encodePacked(['uint128', 'uint128'], [n('verificationGasLimit'), n('callGasLimit')]), preVerificationGas: n('preVerificationGas'),
    gasFees: encodePacked(['uint128', 'uint128'], [n('maxPriorityFeePerGas'), n('maxFeePerGas')]), paymasterAndData: pmd, signature: w.signature };
  const data = encodeFunctionData({ abi: ABI, functionName: 'handleOps', args: [[op], BUNDLER] });
  try { await raw('eth_call', [{ from: BUNDLER, to: EP, data }, 'latest']); } catch (e) { throw new Error('validation reverted: ' + e.message); }
  const uoh = await pub.readContract({ address: EP, abi: ABI, functionName: 'getUserOpHash', args: [op] });
  await raw('anvil_impersonateAccount', [BUNDLER]); await raw('anvil_setBalance', [BUNDLER, '0x8AC7230489E80000']);
  const hash = await raw('eth_sendTransaction', [{ from: BUNDLER, to: EP, data, gas: '0x1e8480' }]);
  const rc = await pub.waitForTransactionReceipt({ hash });
  const ev = rc.logs.filter((l) => l.address.toLowerCase() === EP.toLowerCase()).map((l) => { try { return decodeEventLog({ abi: ABI, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'UserOperationEvent');
  receipts.set(uoh, { userOpHash: uoh, success: Boolean(ev?.args.success), receipt: { transactionHash: hash, status: rc.status === 'success' ? '0x1' : '0x0' } });
  log('sent', uoh, 'tx', hash, 'success', ev?.args.success, 'paymaster', ev?.args.paymaster);
  return uoh;
}
http.createServer(async (req, res) => {
  const h = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS', 'content-type': 'application/json' };
  if (req.method === 'OPTIONS') { res.writeHead(200, h); return res.end(); }
  let body = ''; for await (const c of req) body += c;
  let id = 1, out;
  try {
    const j = JSON.parse(body); id = j.id;
    if (j.method === 'rundler_maxPriorityFeePerGas') out = { result: '0x' + FLOOR.toString(16) };
    else if (j.method === 'eth_supportedEntryPoints') out = { result: [EP] };
    else if (j.method === 'eth_sendUserOperation') out = { result: await send(j.params[0]) };
    else if (j.method === 'eth_getUserOperationReceipt') out = { result: MODE === 'noreceipt' ? null : (receipts.get(j.params[0]) || null) };   // noreceipt: a bundler whose receipt index lags
    else out = { error: { code: -32601, message: 'method not found' } };
  } catch (e) { log('error', e.message.slice(0, 160)); out = { error: { code: -32500, message: e.message.slice(0, 300) } }; }
  res.writeHead(200, h); res.end(JSON.stringify({ jsonrpc: '2.0', id, ...out }));
}).listen(PORT, '127.0.0.1', () => log(`mock bundler on 127.0.0.1:${PORT} (mode ${MODE}) -> ${RPC}`));
