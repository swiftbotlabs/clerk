// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {Tusd8Paymaster, PackedUserOperation, IEntryPointStake, IERC20Min} from "../../src/Tusd8Paymaster.sol";

/// Tusd8Paymaster on a fork of Aevum testnet with the REAL EntryPoint v0.7, the REAL treasury Kernel v3.1 account 0xc0bC…2d1C,
/// the REAL tUSD8 (FiatToken proxy) and the live approval-page PayRunV3 0x4De4…7985. The treasury's owner approvals (reject a
/// run; confirm a payee and pay a run staged here) are UserOperations whose gas the paymaster pays from its EntryPoint deposit,
/// charging the treasury in tUSD8. Nothing here touches the real chain: run it against a LOCAL anvil fork:
///   anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8565
///   forge test --match-path test/fork/Tusd8PaymasterFork.t.sol --fork-url http://127.0.0.1:8565
/// The treasury's real signer key is NOT used: the test swaps the ECDSA validator's stored owner for the treasury to a test key
/// (vm.store), after checking the slot really held the owner 0x666F…3739.
contract Tusd8PaymasterForkTest is Test {
    IEP7 constant EP = IEP7(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    IERC20F constant TUSD8 = IERC20F(0x456569838f1d43009A91ebA4263147Afd7233483);
    address constant TREASURY = 0xc0bC2ab048dCa250417bEaFf6B68A222a4ae2d1C;
    address constant OWNER_EOA = 0x666Fd4F7E262A2bD4aE14bBB2B2eCAe1255C3739;
    address constant ECDSA_VALIDATOR = 0x845ADb2C711129d4f3966735eD98a9F09fC4cE57;
    IPayRunV3 constant PR = IPayRunV3(0x4De4Fa1F0e64C6dc080084098ca9c72789787985);
    address constant CLERK = 0xf166152955308B71C0a923AD1326812CDCeF8E5a;
    IRegistry constant REG2 = IRegistry(0x31649fDbe494050a8e5E9E7000f742F8CfA51C1F);

    uint256 constant PRICE = 1e6;          // 1 tUSD8 per 1 tQDAY (owner-set, testnet)
    uint256 constant CAP = 0.01 ether;     // max tQDAY one op may cost
    uint256 constant OVERHEAD = 35_000;    // postOp's own gas inside handleOps (token slots warm from validation: ~20-25k; cold worst case ~57k)
    uint128 constant PM_VERIF = 150_000;
    uint128 constant PM_POSTOP = 80_000;
    uint128 constant PRIO = 1.5 gwei;

    Tusd8Paymaster pm;
    address pmOwner = makeAddr("paymaster owner");
    address bundler = makeAddr("bundler");
    uint256 signerPk;
    bool live;
    uint256 lastPmCost;     // actualGasCost the paymaster saw in postOp (before postOp's own gas)
    uint256 lastCharged;
    uint256 lastCredited;

    function setUp() public {
        if (block.chainid != 44005 || TREASURY.code.length == 0) return;
        live = true;
        (, signerPk) = makeAddrAndKey("treasury test signer");
        bytes32 slot = keccak256(abi.encode(TREASURY, uint256(0)));
        assertEq(address(uint160(uint256(vm.load(ECDSA_VALIDATOR, slot)))), OWNER_EOA, "validator slot is not the treasury owner");
        vm.store(ECDSA_VALIDATOR, slot, bytes32(uint256(uint160(vm.addr(signerPk)))));
        pm = new Tusd8Paymaster(IEntryPointStake(address(EP)), IERC20Min(address(TUSD8)), pmOwner, PRICE, CAP, OVERHEAD);
        vm.deal(pmOwner, 2 ether);
        vm.startPrank(pmOwner);
        pm.deposit{value: 0.05 ether}();
        pm.addStake{value: 0.1 ether}(86400);
        pm.setAllowed(TREASURY, true);
        vm.stopPrank();
        // the treasury approves the paymaster (its own UserOperation, gas from its own tQDAY: the one-time setup step)
        _send(_op(_single(address(TUSD8), abi.encodeWithSelector(IERC20F.approve.selector, address(pm), 100_000)), false), true);
        assertEq(TUSD8.allowance(TREASURY, address(pm)), 100_000);
    }

    // ------------------------------------------------------------------ helpers

    function _single(address to, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IKernelX.execute.selector, bytes32(0), abi.encodePacked(to, uint256(0), data));
    }

    function _batch(Exec[] memory calls) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IKernelX.execute.selector, bytes32(bytes1(0x01)), abi.encode(calls));
    }

    function _op(bytes memory callData, bool withPm) internal view returns (PackedUserOperation memory op) {
        op.sender = TREASURY;
        op.nonce = EP.getNonce(TREASURY, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(150_000) << 128) | 400_000);
        op.preVerificationGas = 70_000;
        uint256 base = block.basefee;
        op.gasFees = bytes32((uint256(PRIO) << 128) | (2 * base + PRIO));
        if (withPm) op.paymasterAndData = abi.encodePacked(address(pm), PM_VERIF, PM_POSTOP);
        _sign(op);
    }

    function _sign(PackedUserOperation memory op) internal view {
        bytes32 h = EP.getUserOpHash(op);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h)));
        op.signature = abi.encodePacked(r, s, v);
    }

    /// handleOps from the bundler; returns (success, actualGasCost) from UserOperationEvent.
    function _send(PackedUserOperation memory op, bool expectSuccess) internal returns (uint256 actualGasCost) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.recordLogs();
        vm.prank(bundler, bundler);
        EP.handleOps(ops, payable(bundler));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
        bytes32 chg = keccak256("Charged(address,uint256,uint256,uint256,uint256)");
        bytes32 cred = keccak256("RefundCredited(address,uint256)");
        bool found;
        lastPmCost = 0; lastCharged = 0; lastCredited = 0;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(EP) && logs[i].topics[0] == sig) {
                (, bool ok, uint256 cost,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertEq(ok, expectSuccess, "UserOperation success flag");
                actualGasCost = cost;
                found = true;
            }
            if (address(pm) != address(0) && logs[i].emitter == address(pm) && logs[i].topics[0] == chg) {
                (lastCharged,, lastPmCost,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
            if (address(pm) != address(0) && logs[i].emitter == address(pm) && logs[i].topics[0] == cred) {
                lastCredited = abi.decode(logs[i].data, (uint256));
            }
        }
        require(found, "no UserOperationEvent");
    }

    function _expectAA33(PackedUserOperation memory op, bytes memory inner) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.expectRevert(abi.encodeWithSelector(IEP7.FailedOpWithRevert.selector, uint256(0), "AA33 reverted", inner));
        vm.prank(bundler, bundler);
        EP.handleOps(ops, payable(bundler));
    }

    struct Snap { uint256 tq; uint256 tqDep; uint256 tu; uint256 pmDep; uint256 pmTok; }

    function _snap() internal view returns (Snap memory s) {
        s = Snap(TREASURY.balance, EP.balanceOf(TREASURY), TUSD8.balanceOf(TREASURY), EP.balanceOf(address(pm)), TUSD8.balanceOf(address(pm)));
    }

    /// Paid via the paymaster: treasury tQDAY (balance and its own EntryPoint deposit) unchanged; paymaster deposit down by
    /// exactly actualGasCost; tUSD8 moved from treasury to paymaster = ceil((actualGasCost + OVERHEAD*fee) * PRICE / 1e18).
    function _checkPaid(Snap memory a, Snap memory b, uint256 cost, uint256 otherTusd8Out, string memory what) internal view {
        assertEq(b.tq, a.tq, "treasury tQDAY balance changed");
        assertEq(b.tqDep, a.tqDep, "treasury EntryPoint deposit changed");
        assertEq(a.pmDep - b.pmDep, cost, "paymaster deposit not reduced by the op's gas cost");
        uint256 charged = b.pmTok - a.pmTok;
        assertEq(a.tu - b.tu, charged + otherTusd8Out, "treasury tUSD8 out != charge + payments");
        assertEq(charged, lastCharged, "Charged event != tokens received");
        // exact formula on what the paymaster saw: ceil((actualGasCost before postOp + OVERHEAD * fee) * price)
        assertEq(charged, ((lastPmCost + OVERHEAD * _fee()) * PRICE + 1e18 - 1) / 1e18, "charge formula");
        assertLe(lastPmCost, cost, "postOp cost above final cost");
        // and about the real gas cost the paymaster's deposit paid (within 10%: the EntryPoint adds postOp's real gas and its unused-gas penalty after postOp)
        uint256 real = (cost * PRICE) / 1e18;
        assertApproxEqRel(charged, real, 0.10e18, "charge not ~ real gas cost * price");
        console2.log(what);
        console2.log("  gas cost wei (paymaster deposit spent):", cost);
        console2.log("  tUSD8 units charged to the treasury:", charged);
        console2.log("  gas cost * price (units):", real);
    }

    /// The fee per gas the EntryPoint charges: min(maxFeePerGas, maxPriorityFeePerGas + basefee).
    function _fee() internal view returns (uint256) {
        uint256 maxFee = 2 * block.basefee + PRIO;
        uint256 f = PRIO + block.basefee;
        return f < maxFee ? f : maxFee;
    }

    // ------------------------------------------------------------------ the approval actions

    function test_fork_reject_run_paid_in_tusd8() public {
        if (!live) return;
        (uint8 st,,,,) = PR.runs(1);
        assertEq(st, 1, "run 1 not staged on the fork");
        Snap memory a = _snap();
        uint256 cost = _send(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "fork: paymaster test")), true), true);
        Snap memory b = _snap();
        (st,,,,) = PR.runs(1);
        assertEq(st, 3, "run 1 not rejected");
        _checkPaid(a, b, cost, 0, "reject run 1 via paymaster");
    }

    function test_fork_confirm_and_execute_staged_run_paid_in_tusd8() public {
        if (!live) return;
        address globex = REG2.getAgentWallet(2);
        assertTrue(globex != address(0));
        IPayRunV3.Line[] memory lines = new IPayRunV3.Line[](1);
        lines[0] = IPayRunV3.Line(2, globex, 1_000, keccak256("r19 paymaster fork invoice"), bytes32("R19-PM-1"));
        vm.prank(CLERK);
        uint256 runId = PR.stage(lines);
        // owner confirms the held payee
        Snap memory a = _snap();
        uint256 cost = _send(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.confirmPayee.selector, 2, globex)), true), true);
        _checkPaid(a, _snap(), cost, 0, "confirmPayee via paymaster");
        // owner pays the run
        uint256 v0 = TUSD8.balanceOf(globex);
        a = _snap();
        cost = _send(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.execute.selector, runId)), true), true);
        (uint8 st,,,,) = PR.runs(runId);
        assertEq(st, 2, "run not executed");
        assertEq(TUSD8.balanceOf(globex) - v0, 1_000, "vendor not paid");
        _checkPaid(a, _snap(), cost, 1_000, "execute (pay) via paymaster");
    }

    /// The treasury tries to dodge the fee: its op revokes the paymaster's allowance and moves its whole tUSD8 balance away.
    /// The pre-charge was already taken in validation, so the paymaster is still paid, and the refund goes back to the treasury.
    function test_fork_dodge_attempt_still_charged() public {
        if (!live) return;
        address sink = makeAddr("sink");
        Snap memory a = _snap();
        Exec[] memory calls = new Exec[](2);
        calls[0] = Exec(address(TUSD8), 0, abi.encodeWithSelector(IERC20F.approve.selector, address(pm), 0));
        calls[1] = Exec(address(TUSD8), 0, abi.encodeWithSelector(IERC20F.transfer.selector, sink, a.tu - 5_000));
        uint256 cost = _send(_op(_batch(calls), true), true);
        Snap memory b = _snap();
        assertEq(TUSD8.allowance(TREASURY, address(pm)), 0);
        _checkPaid(a, b, cost, a.tu - 5_000, "dodge attempt (approve 0 + move tUSD8) via paymaster");
    }

    // ------------------------------------------------------------------ negatives: the EntryPoint refuses (AA33)

    function test_fork_refuses_non_allowlisted_sender() public {
        if (!live) return;
        vm.prank(pmOwner);
        pm.setAllowed(TREASURY, false);
        _expectAA33(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "x")), true),
            abi.encodeWithSelector(Tusd8Paymaster.SenderNotAllowed.selector, TREASURY));
    }

    function test_fork_refuses_insufficient_allowance() public {
        if (!live) return;
        _send(_op(_single(address(TUSD8), abi.encodeWithSelector(IERC20F.approve.selector, address(pm), 1)), false), true);
        PackedUserOperation memory op = _op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "x")), true);
        uint256 need = pm.preChargeFor(_maxCost(op));
        _expectAA33(op, abi.encodeWithSelector(Tusd8Paymaster.InsufficientAllowance.selector, 1, need));
    }

    function test_fork_refuses_max_cost_above_cap() public {
        if (!live) return;
        PackedUserOperation memory op = _op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "x")), true);
        uint256 mc = _maxCost(op);
        vm.prank(pmOwner);
        pm.setMaxCostCap(mc - 1);
        _expectAA33(op, abi.encodeWithSelector(Tusd8Paymaster.MaxCostTooHigh.selector, mc, mc - 1));
    }

    function test_fork_refuses_when_paused() public {
        if (!live) return;
        vm.prank(pmOwner);
        pm.setPaused(true);
        _expectAA33(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "x")), true),
            abi.encodeWithSelector(Tusd8Paymaster.PausedErr.selector));
    }

    /// A refund the token refuses to transfer in postOp (the treasury is blacklisted-like: transfer to it reverts). postOp must
    /// not revert: the op's call still lands, the paymaster keeps the pre-charge, and the refund is credited.
    function test_fork_postop_refund_failure_is_safe() public {
        if (!live) return;
        Snap memory a = _snap();
        PackedUserOperation memory op = _op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "fork: refund fails")), true);
        uint256 pre = pm.preChargeFor(_maxCost(op));
        vm.mockCallRevert(address(TUSD8), abi.encodeWithSelector(IERC20F.transfer.selector, TREASURY), "blocked");
        uint256 cost = _send(op, true);
        vm.clearMockedCalls();
        (uint8 st,,,,) = PR.runs(1);
        assertEq(st, 3, "the op's own call must still land");
        assertEq(a.tu - TUSD8.balanceOf(TREASURY), pre, "pre-charge kept");
        cost;
        uint256 charge = lastCharged;
        assertEq(charge, ((lastPmCost + OVERHEAD * _fee()) * PRICE + 1e18 - 1) / 1e18, "charge formula");
        assertGt(lastCredited, 0, "no RefundCredited");
        assertEq(pm.refundOwed(TREASURY), pre - charge, "refund credited");
        assertEq(TREASURY.balance, a.tq);
        vm.prank(TREASURY);
        pm.claimRefund(TREASURY);
        assertEq(a.tu - TUSD8.balanceOf(TREASURY), charge, "after claim the treasury paid exactly the charge");
    }

    /// Without a paymaster the same op is paid by the treasury in tQDAY (the page's current path): the baseline this replaces.
    function test_fork_baseline_without_paymaster_costs_treasury_tqday() public {
        if (!live) return;
        Snap memory a = _snap();
        _send(_op(_single(address(PR), abi.encodeWithSelector(IPayRunV3.reject.selector, 1, "baseline")), false), true);
        Snap memory b = _snap();
        assertLt(b.tq + b.tqDep, a.tq + a.tqDep, "treasury tQDAY should pay without a paymaster");
        assertEq(b.tu, a.tu);
    }

    /// Measures postOp's own gas on the real tUSD8 (calibrates OVERHEAD).
    function test_fork_measure_postop_gas() public {
        if (!live) return;
        PackedUserOperation memory op = _op(hex"", true);
        vm.prank(address(EP));
        (bytes memory ctx,) = pm.validatePaymasterUserOp(op, bytes32(0), 0.002 ether);
        vm.prank(address(EP));
        uint256 g0 = gasleft();
        pm.postOp(0, ctx, 0.0005 ether, 1.5 gwei);
        uint256 used = g0 - gasleft();
        console2.log("postOp gas (warm-ish, includes refund transfer):", used);
        assertLt(used, PM_POSTOP, "postOp gas limit too small");
    }

    function _maxCost(PackedUserOperation memory op) internal pure returns (uint256) {
        uint256 verif = uint256(op.accountGasLimits) >> 128;
        uint256 call = uint128(uint256(op.accountGasLimits));
        uint256 fee = uint128(uint256(op.gasFees));
        return (verif + call + op.preVerificationGas + PM_VERIF + PM_POSTOP) * fee;
    }
}

import {Vm} from "forge-std/Vm.sol";

struct Exec {
    address target;
    uint256 value;
    bytes callData;
}

interface IEP7 {
    error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner);
    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(PackedUserOperation calldata op) external view returns (bytes32);
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
}

interface IKernelX {
    function execute(bytes32 execMode, bytes calldata executionCalldata) external payable;
}

interface IERC20F {
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IRegistry {
    function getAgentWallet(uint256 agentId) external view returns (address);
}

interface IPayRunV3 {
    struct Line {
        uint256 payeeAgentId;
        address payee;
        uint128 amount;
        bytes32 invoiceHash;
        bytes32 invoiceRef;
    }
    function runs(uint256) external view returns (uint8 status, address stagedBy, uint64 stagedAt, uint128 total, uint32 lineCount);
    function stage(Line[] calldata lines) external returns (uint256);
    function reject(uint256 runId, string calldata reason) external;
    function confirmPayee(uint256 agentId, address wallet) external;
    function execute(uint256 runId) external returns (bool);
}
