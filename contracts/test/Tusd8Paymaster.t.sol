// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Tusd8Paymaster, PackedUserOperation, IEntryPointStake, IERC20Min} from "../src/Tusd8Paymaster.sol";

/// Minimal EntryPoint stand-in for unit tests: holds deposits and stakes; the test pranks as it to call the paymaster.
contract MockEP is IEntryPointStake {
    mapping(address => uint256) public deposits;
    mapping(address => uint256) public stakes;
    mapping(address => uint32) public delays;
    function depositTo(address a) external payable { deposits[a] += msg.value; }
    function withdrawTo(address payable to, uint256 amt) external {
        deposits[msg.sender] -= amt;
        (bool ok,) = to.call{value: amt}("");
        require(ok);
    }
    function addStake(uint32 d) external payable { stakes[msg.sender] += msg.value; delays[msg.sender] = d; }
    function unlockStake() external {}
    function withdrawStake(address payable to) external {
        uint256 s = stakes[msg.sender];
        stakes[msg.sender] = 0;
        (bool ok,) = to.call{value: s}("");
        require(ok);
    }
    function balanceOf(address a) external view returns (uint256) { return deposits[a]; }
}

/// ERC-20 with switches: failTransfer (transfer returns false), noReturn (USDT-style, returns nothing).
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public failTransfer;
    bool public revertTransfer;
    function setFail(bool f, bool r) external { failTransfer = f; revertTransfer = r; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) {
        if (revertTransfer) revert("transfer reverted");
        if (failTransfer) return false;
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
        return true;
    }
}

contract Tusd8PaymasterTest is Test {
    MockEP ep;
    MockToken tok;
    Tusd8Paymaster pm;
    address owner = makeAddr("pm owner");
    address treasury = makeAddr("treasury");
    address stranger = makeAddr("stranger");
    uint256 constant PRICE = 1e6;           // 1 tUSD8 (6 decimals) per 1 native coin
    uint256 constant CAP = 0.05 ether;
    uint256 constant OVERHEAD = 45_000;

    function setUp() public {
        ep = new MockEP();
        tok = new MockToken();
        pm = new Tusd8Paymaster(IEntryPointStake(address(ep)), IERC20Min(address(tok)), owner, PRICE, CAP, OVERHEAD);
        vm.prank(owner);
        pm.setAllowed(treasury, true);
        tok.mint(treasury, 10e6);
        vm.prank(treasury);
        tok.approve(address(pm), type(uint256).max);
    }

    function _op(address sender, uint128 postOpGas, uint128 maxFee) internal view returns (PackedUserOperation memory op) {
        op.sender = sender;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | maxFee);
        op.paymasterAndData = abi.encodePacked(address(pm), uint128(150_000), postOpGas, "");
    }

    function _validate(address sender, uint256 maxCost) internal returns (bytes memory ctx, uint256 vd) {
        vm.prank(address(ep));
        return pm.validatePaymasterUserOp(_op(sender, 60_000, 2 gwei), keccak256("uoh"), maxCost);
    }

    // ------------------------------------------------------------------ happy path

    function test_validatePreChargesCeilOfMaxCost() public {
        uint256 maxCost = 1_234_567_890_123_456; // wei
        uint256 want = (maxCost * PRICE + 1e18 - 1) / 1e18;
        (bytes memory ctx, uint256 vd) = _validate(treasury, maxCost);
        assertEq(vd, 0);
        assertEq(tok.balanceOf(address(pm)), want);
        assertEq(tok.balanceOf(treasury), 10e6 - want);
        (address s, uint256 pre, uint256 price) = abi.decode(ctx, (address, uint256, uint256));
        assertEq(s, treasury);
        assertEq(pre, want);
        assertEq(price, PRICE);
        assertEq(pm.preChargeFor(maxCost), want);
    }

    function test_postOpChargesActualAndRefunds() public {
        uint256 maxCost = 0.002 ether;
        (bytes memory ctx,) = _validate(treasury, maxCost);
        uint256 actual = 0.0007 ether;
        uint256 fee = 1.5 gwei;
        uint256 charge = ((actual + OVERHEAD * fee) * PRICE + 1e18 - 1) / 1e18;
        vm.prank(address(ep));
        pm.postOp(0, ctx, actual, fee);
        assertEq(tok.balanceOf(address(pm)), charge);
        assertEq(tok.balanceOf(treasury), 10e6 - charge);
        assertEq(pm.refundOwed(treasury), 0);
    }

    function test_postOpOnRevertedOpStillCharges() public {
        (bytes memory ctx,) = _validate(treasury, 0.002 ether);
        vm.prank(address(ep));
        pm.postOp(1, ctx, 0.001 ether, 1 gwei);
        assertGt(tok.balanceOf(address(pm)), 0);
    }

    function test_chargeNeverAbovePreCharge() public {
        (bytes memory ctx,) = _validate(treasury, 0.001 ether);
        uint256 pre = tok.balanceOf(address(pm));
        vm.prank(address(ep));
        pm.postOp(0, ctx, 0.01 ether, 100 gwei); // nonsense actual cost above maxCost
        assertEq(tok.balanceOf(address(pm)), pre);
    }

    function test_priceChangeMidOpUsesValidationPrice() public {
        (bytes memory ctx,) = _validate(treasury, 0.002 ether);
        vm.prank(owner);
        pm.setPrice(1e12); // owner raises the price after validation
        vm.prank(address(ep));
        pm.postOp(0, ctx, 0.001 ether, 1 gwei);
        uint256 charge = ((0.001 ether + OVERHEAD * 1 gwei) * PRICE + 1e18 - 1) / 1e18;
        assertEq(tok.balanceOf(address(pm)), charge);
    }

    // ------------------------------------------------------------------ negatives

    function test_onlyEntryPoint() public {
        vm.expectRevert(Tusd8Paymaster.NotEntryPoint.selector);
        pm.validatePaymasterUserOp(_op(treasury, 60_000, 2 gwei), bytes32(0), 1);
        vm.expectRevert(Tusd8Paymaster.NotEntryPoint.selector);
        pm.postOp(0, abi.encode(treasury, uint256(1), PRICE), 1, 1);
    }

    function test_rejectsNonAllowlistedSender() public {
        tok.mint(stranger, 10e6);
        vm.prank(stranger);
        tok.approve(address(pm), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.SenderNotAllowed.selector, stranger));
        _validate(stranger, 0.001 ether);
    }

    function test_rejectsRemovedSender() public {
        vm.prank(owner);
        pm.setAllowed(treasury, false);
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.SenderNotAllowed.selector, treasury));
        _validate(treasury, 0.001 ether);
    }

    function test_rejectsMaxCostAboveCap() public {
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.MaxCostTooHigh.selector, CAP + 1, CAP));
        _validate(treasury, CAP + 1);
        _validate(treasury, CAP); // the cap itself is fine
    }

    function test_rejectsWhenPaused() public {
        vm.prank(owner);
        pm.setPaused(true);
        vm.expectRevert(Tusd8Paymaster.PausedErr.selector);
        _validate(treasury, 0.001 ether);
        vm.prank(owner);
        pm.setPaused(false);
        _validate(treasury, 0.001 ether);
    }

    function test_rejectsInsufficientAllowance() public {
        vm.prank(treasury);
        tok.approve(address(pm), 999);
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.InsufficientAllowance.selector, 999, 1000));
        _validate(treasury, 0.001 ether); // needs 1000 units
    }

    function test_rejectsInsufficientBalance() public {
        address poor = makeAddr("poor");
        vm.prank(owner);
        pm.setAllowed(poor, true);
        tok.mint(poor, 999);
        vm.prank(poor);
        tok.approve(address(pm), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.InsufficientBalance.selector, 999, 1000));
        _validate(poor, 0.001 ether);
    }

    function test_rejectsPostOpGasBelowOverhead() public {
        vm.prank(address(ep));
        vm.expectRevert(abi.encodeWithSelector(Tusd8Paymaster.PostOpGasTooLow.selector, OVERHEAD - 1, OVERHEAD));
        pm.validatePaymasterUserOp(_op(treasury, uint128(OVERHEAD - 1), 2 gwei), bytes32(0), 0.001 ether);
    }

    /// The refund transfer fails in postOp: postOp must NOT revert (a v0.7 postOp revert also reverts the op's execution);
    /// the refund is credited and claimable later.
    function test_refundFailureIsCreditedNotReverted() public {
        (bytes memory ctx,) = _validate(treasury, 0.002 ether);
        uint256 pre = tok.balanceOf(address(pm));
        tok.setFail(true, false);
        vm.prank(address(ep));
        pm.postOp(0, ctx, 0.0005 ether, 1 gwei);
        uint256 charge = ((0.0005 ether + OVERHEAD * 1 gwei) * PRICE + 1e18 - 1) / 1e18;
        assertEq(pm.refundOwed(treasury), pre - charge);
        tok.setFail(false, true); // now the token reverts outright: still no revert
        (ctx,) = _validate(treasury, 0.002 ether);
        vm.prank(address(ep));
        pm.postOp(0, ctx, 0.0005 ether, 1 gwei);
        assertEq(pm.refundOwed(treasury), 2 * (pre - charge));
        tok.setFail(false, false);
        uint256 b0 = tok.balanceOf(treasury);
        vm.prank(treasury);
        pm.claimRefund(treasury);
        assertEq(tok.balanceOf(treasury), b0 + 2 * (pre - charge));
        assertEq(pm.refundOwed(treasury), 0);
    }

    // ------------------------------------------------------------------ owner

    function test_ownerOnly() public {
        vm.startPrank(stranger);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setAllowed(stranger, true);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setPrice(1);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setMaxCostCap(1);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setPostOpOverhead(1);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setPaused(true);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.withdrawToken(stranger, 1);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.withdrawDeposit(payable(stranger), 1);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.unlockStake();
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.withdrawStake(payable(stranger));
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.proposeOwner(stranger);
        vm.stopPrank();
    }

    function test_badValues() public {
        vm.startPrank(owner);
        vm.expectRevert(Tusd8Paymaster.BadValue.selector);
        pm.setPrice(0);
        vm.expectRevert(Tusd8Paymaster.BadValue.selector);
        pm.setPrice(1e30 + 1);
        vm.expectRevert(Tusd8Paymaster.BadValue.selector);
        pm.setMaxCostCap(0);
        vm.expectRevert(Tusd8Paymaster.BadValue.selector);
        pm.setPostOpOverhead(200_001);
        vm.expectRevert(Tusd8Paymaster.ZeroAddress.selector);
        pm.setAllowed(address(0), true);
        vm.stopPrank();
    }

    function test_depositStakeWithdraw() public {
        vm.deal(owner, 2 ether);
        vm.startPrank(owner);
        pm.deposit{value: 1 ether}();
        assertEq(pm.getDeposit(), 1 ether);
        pm.addStake{value: 0.1 ether}(86400);
        assertEq(ep.stakes(address(pm)), 0.1 ether);
        pm.withdrawDeposit(payable(owner), 0.4 ether);
        assertEq(pm.getDeposit(), 0.6 ether);
        pm.withdrawStake(payable(owner));
        vm.stopPrank();
        assertEq(owner.balance, 2 ether - 1 ether - 0.1 ether + 0.4 ether + 0.1 ether);
    }

    function test_withdrawTokenAndOwnership() public {
        _validate(treasury, 0.002 ether);
        uint256 held = tok.balanceOf(address(pm));
        vm.prank(owner);
        pm.withdrawToken(owner, held);
        assertEq(tok.balanceOf(owner), held);
        address next = makeAddr("next");
        vm.prank(owner);
        pm.proposeOwner(next);
        vm.prank(stranger);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.acceptOwner();
        vm.prank(next);
        pm.acceptOwner();
        assertEq(pm.owner(), next);
        vm.prank(owner);
        vm.expectRevert(Tusd8Paymaster.NotOwner.selector);
        pm.setPaused(true);
    }

    // ------------------------------------------------------------------ fuzz

    function testFuzz_chargeBounds(uint64 maxCostRaw, uint64 actualRaw, uint32 feeRaw) public {
        uint256 maxCost = bound(uint256(maxCostRaw), 1, CAP);
        uint256 actual = bound(uint256(actualRaw), 0, maxCost);
        uint256 fee = bound(uint256(feeRaw), 1, 100 gwei);
        uint256 t0 = tok.balanceOf(treasury);
        (bytes memory ctx,) = _validate(treasury, maxCost);
        uint256 pre = t0 - tok.balanceOf(treasury);
        assertEq(pre, (maxCost * PRICE + 1e18 - 1) / 1e18);
        vm.prank(address(ep));
        pm.postOp(0, ctx, actual, fee);
        uint256 charged = t0 - tok.balanceOf(treasury);
        assertLe(charged, pre);
        uint256 exact = (actual + OVERHEAD * fee) * PRICE;
        if (exact <= pre * 1e18) assertEq(charged, (exact + 1e18 - 1) / 1e18); // never under-charged unless capped
        assertEq(tok.balanceOf(address(pm)), charged);
    }
}
