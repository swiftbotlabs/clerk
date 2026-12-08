// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// The v0.7 PackedUserOperation (ERC-4337). Field order and types must match the EntryPoint's.
struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;   // verificationGasLimit (high 128) | callGasLimit (low 128)
    uint256 preVerificationGas;
    bytes32 gasFees;            // maxPriorityFeePerGas (high 128) | maxFeePerGas (low 128)
    bytes paymasterAndData;     // paymaster (20) | paymasterVerificationGasLimit (16) | paymasterPostOpGasLimit (16) | data
    bytes signature;
}

interface IEntryPointStake {
    function depositTo(address account) external payable;
    function withdrawTo(address payable withdrawAddress, uint256 amount) external;
    function addStake(uint32 unstakeDelaySec) external payable;
    function unlockStake() external;
    function withdrawStake(address payable withdrawAddress) external;
    function balanceOf(address account) external view returns (uint256);
}

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title Tusd8Paymaster
/// @notice An ERC-4337 (EntryPoint v0.7) paymaster that lets allow-listed smart accounts (Clerk's treasury) pay their
/// UserOperation gas in tUSD8 instead of the chain's native coin. The paymaster's EntryPoint deposit pays the native gas;
/// the account pays the paymaster in tUSD8 at a fixed, owner-set price.
///
/// Charging (pre-charge with refund, as eth-infinitism's TokenPaymaster):
///   - validatePaymasterUserOp takes the WORST-CASE amount (the EntryPoint's maxCost, times the price, rounded up)
///     from the sender with transferFrom. So the account can't dodge payment by spending or un-approving its tUSD8 during
///     execution, and postOp never has to pull tokens (a v0.7 postOp revert would revert the op's execution too).
///   - postOp computes the real charge (actualGasCost + postOpOverheadGas * actualUserOpFeePerGas, at the price recorded in
///     validation, rounded up, never above the pre-charge) and refunds the rest. If that refund transfer fails, the refund is
///     credited to `refundOwed[sender]` (claimable later with claimRefund) instead of reverting.
///
/// ERC-7562 (bundler validation rules): validation reads this contract's own storage (paused, price, cap) and the token's
/// storage (the sender's balance and allowance, the paymaster's balance, and the token proxy's implementation slot), and
/// returns a context for postOp. All of that is only allowed for a STAKED paymaster: stake it in the EntryPoint (addStake).
/// No banned opcodes (no TIMESTAMP, NUMBER, BALANCE, GASPRICE...) are used in validation.
///
/// No upgradability, no delegatecall. The owner can pause, set the price, cap and overhead, allow-list senders, and withdraw
/// the deposit, the stake and the collected tokens.
contract Tusd8Paymaster {
    IEntryPointStake public immutable entryPoint;
    IERC20Min public immutable token;

    address public owner;
    address public pendingOwner;
    bool public paused;
    /// token units charged per 1e18 wei of native gas cost (tUSD8 has 6 decimals: 1e6 = 1 tUSD8 per 1 native coin)
    uint256 public priceE18;
    /// largest maxCost (native wei) a single UserOperation may ask this paymaster to cover
    uint256 public maxCostCap;
    /// gas added to the charge for postOp itself (actualGasCost passed to postOp does not include it)
    uint256 public postOpOverheadGas;
    mapping(address => bool) public allowed;
    mapping(address => uint256) public refundOwed;

    uint256 public constant MAX_PRICE_E18 = 1e30;          // sanity bound on the price
    uint256 public constant MAX_POSTOP_OVERHEAD = 200_000;
    uint256 private constant PM_POSTOP_GAS_OFFSET = 36;    // paymasterAndData[36:52] = paymasterPostOpGasLimit

    event OwnerProposed(address indexed next);
    event OwnerChanged(address indexed owner);
    event Allowed(address indexed account, bool on);
    event PriceSet(uint256 priceE18);
    event MaxCostCapSet(uint256 cap);
    event PostOpOverheadSet(uint256 gas);
    event Paused(bool on);
    event PreCharged(address indexed sender, bytes32 indexed userOpHash, uint256 tokenAmount, uint256 maxCost);
    event Charged(address indexed sender, uint256 tokenCharged, uint256 tokenRefunded, uint256 actualGasCost, uint256 priceE18);
    event RefundCredited(address indexed sender, uint256 amount);
    event RefundClaimed(address indexed sender, address to, uint256 amount);

    error NotEntryPoint();
    error NotOwner();
    error ZeroAddress();
    error PausedErr();
    error SenderNotAllowed(address sender);
    error MaxCostTooHigh(uint256 maxCost, uint256 cap);
    error PostOpGasTooLow(uint256 given, uint256 needed);
    error InsufficientBalance(uint256 have, uint256 need);
    error InsufficientAllowance(uint256 have, uint256 need);
    error TokenTransferFailed();
    error BadValue();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyEntryPoint() {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _;
    }

    constructor(IEntryPointStake ep, IERC20Min tok, address owner_, uint256 priceE18_, uint256 maxCostCap_, uint256 postOpOverheadGas_) {
        if (address(ep) == address(0) || address(tok) == address(0) || owner_ == address(0)) revert ZeroAddress();
        if (priceE18_ == 0 || priceE18_ > MAX_PRICE_E18 || maxCostCap_ == 0 || postOpOverheadGas_ > MAX_POSTOP_OVERHEAD) revert BadValue();
        entryPoint = ep;
        token = tok;
        owner = owner_;
        priceE18 = priceE18_;
        maxCostCap = maxCostCap_;
        postOpOverheadGas = postOpOverheadGas_;
        emit OwnerChanged(owner_);
        emit PriceSet(priceE18_);
        emit MaxCostCapSet(maxCostCap_);
        emit PostOpOverheadSet(postOpOverheadGas_);
    }

    // ------------------------------------------------------------------ ERC-4337

    /// @notice Called by the EntryPoint during validation. Reverts (AA33) unless every check passes; returns
    /// validationData 0 (no signature aggregator, no time range).
    function validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, uint256 maxCost)
        external
        onlyEntryPoint
        returns (bytes memory context, uint256 validationData)
    {
        if (paused) revert PausedErr();
        address sender = userOp.sender;
        if (!allowed[sender]) revert SenderNotAllowed(sender);
        if (maxCost > maxCostCap) revert MaxCostTooHigh(maxCost, maxCostCap);
        uint256 overhead = postOpOverheadGas;
        // the EntryPoint guarantees paymasterAndData.length >= 52 when it calls us
        uint256 postOpGas = uint128(bytes16(userOp.paymasterAndData[PM_POSTOP_GAS_OFFSET:PM_POSTOP_GAS_OFFSET + 16]));
        if (postOpGas < overhead) revert PostOpGasTooLow(postOpGas, overhead);
        uint256 price = priceE18;
        // maxCost already covers paymasterPostOpGasLimit (>= overhead) at maxFeePerGas, so it bounds the final charge
        uint256 preCharge = _toToken(maxCost, price);
        uint256 bal = token.balanceOf(sender);
        if (bal < preCharge) revert InsufficientBalance(bal, preCharge);
        uint256 alw = token.allowance(sender, address(this));
        if (alw < preCharge) revert InsufficientAllowance(alw, preCharge);
        _safeTransferFrom(sender, address(this), preCharge);
        emit PreCharged(sender, userOpHash, preCharge, maxCost);
        return (abi.encode(sender, preCharge, price), 0);
    }

    /// @notice Called by the EntryPoint after execution (mode opSucceeded or opReverted: gas is charged either way).
    /// Never reverts on a token failure: an unpaid refund is credited to refundOwed.
    function postOp(uint8, /* mode */ bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas)
        external
        onlyEntryPoint
    {
        (address sender, uint256 preCharge, uint256 price) = abi.decode(context, (address, uint256, uint256));
        uint256 charge = _toToken(actualGasCost + postOpOverheadGas * actualUserOpFeePerGas, price);
        if (charge > preCharge) charge = preCharge;
        uint256 refund = preCharge - charge;
        if (refund != 0 && !_tryTransfer(sender, refund)) {
            refundOwed[sender] += refund;
            emit RefundCredited(sender, refund);
            refund = 0;
        }
        emit Charged(sender, charge, refund, actualGasCost, price);
    }

    // ------------------------------------------------------------------ views

    /// @notice tUSD8 the sender must hold AND have approved to this paymaster for a UserOperation with this maxCost.
    function preChargeFor(uint256 maxCost) external view returns (uint256) {
        return _toToken(maxCost, priceE18);
    }

    function getDeposit() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }

    // ------------------------------------------------------------------ anyone

    function deposit() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    /// @notice A sender takes back a refund that could not be transferred in postOp.
    function claimRefund(address to) external {
        if (to == address(0)) revert ZeroAddress();
        uint256 amt = refundOwed[msg.sender];
        refundOwed[msg.sender] = 0;
        _safeTransfer(to, amt);
        emit RefundClaimed(msg.sender, to, amt);
    }

    // ------------------------------------------------------------------ owner

    function setAllowed(address account, bool on) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        allowed[account] = on;
        emit Allowed(account, on);
    }

    function setPrice(uint256 priceE18_) external onlyOwner {
        if (priceE18_ == 0 || priceE18_ > MAX_PRICE_E18) revert BadValue();
        priceE18 = priceE18_;
        emit PriceSet(priceE18_);
    }

    function setMaxCostCap(uint256 cap) external onlyOwner {
        if (cap == 0) revert BadValue();
        maxCostCap = cap;
        emit MaxCostCapSet(cap);
    }

    function setPostOpOverhead(uint256 gas) external onlyOwner {
        if (gas > MAX_POSTOP_OVERHEAD) revert BadValue();
        postOpOverheadGas = gas;
        emit PostOpOverheadSet(gas);
    }

    function setPaused(bool on) external onlyOwner {
        paused = on;
        emit Paused(on);
    }

    function proposeOwner(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnerProposed(next);
    }

    function acceptOwner() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerChanged(msg.sender);
    }

    /// @notice Withdraw collected tokens. Refunds still owed to senders stay reserved only by convention: the owner should
    /// leave sum(refundOwed) in place (they are credited only when a refund transfer failed).
    function withdrawToken(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _safeTransfer(to, amount);
    }

    function withdrawDeposit(address payable to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        entryPoint.withdrawTo(to, amount);
    }

    function addStake(uint32 unstakeDelaySec) external payable onlyOwner {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    function unlockStake() external onlyOwner {
        entryPoint.unlockStake();
    }

    function withdrawStake(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        entryPoint.withdrawStake(to);
    }

    // ------------------------------------------------------------------ internal

    function _toToken(uint256 weiCost, uint256 price) internal pure returns (uint256) {
        // ceil(weiCost * price / 1e18); weiCost <= cap-bounded, price <= 1e30: no overflow for any realistic cap
        uint256 p = weiCost * price;
        return p / 1e18 + (p % 1e18 == 0 ? 0 : 1);
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20Min.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TokenTransferFailed();
    }

    function _safeTransfer(address to, uint256 amount) internal {
        if (!_tryTransfer(to, amount)) revert TokenTransferFailed();
    }

    function _tryTransfer(address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20Min.transfer, (to, amount)));
        if (!ok) return false;
        if (ret.length == 0) return address(token).code.length != 0;
        if (ret.length < 32) return false;
        return abi.decode(ret, (bool));
    }
}
