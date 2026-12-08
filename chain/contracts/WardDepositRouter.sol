// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ETH, IWardFactory} from "./interfaces/IWard.sol";

/// @title WardDepositRouter
/// @notice The front door for deposits made through the app. Takes a small fee in the deposited asset
///         (0.1% at launch, never above 0.5%) and sends it to the fee splitter. While the product is
///         unaudited each vault has a deposit cap per asset. Direct transfers to a vault skip this router.
/// @dev    The owner can only: lower the fee at once, raise it after a 7-day notice (still <= 0.5%), and
///         set the per-asset caps. The fee recipient is fixed at deployment.
contract WardDepositRouter is Ownable2Step {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_FEE_BPS = 50;
    uint64 public constant FEE_RAISE_DELAY = 7 days;
    uint64 public constant FEE_APPLY_WINDOW = 7 days;

    IWardFactory public immutable factory;
    address public immutable feeRecipient;

    uint16 public feeBps;
    uint16 public pendingFeeBps;
    uint64 public pendingFeeAt;

    mapping(address token => uint256) public capPerVault; // 0 = asset not accepted
    mapping(address vault => mapping(address token => uint256)) public deposited; // never decreases

    event Deposited(address indexed vault, address indexed from, address indexed token, uint256 amount, uint256 fee);
    event FeeScheduled(uint16 bps, uint64 at);
    event FeeSet(uint16 bps);
    event CapSet(address indexed token, uint256 cap);

    error NotVault();
    error NotAccepted(address token);
    error CapReached(address token, uint256 total, uint256 cap);
    error FeeTooHigh();
    error NotYet();
    error NothingPending();

    constructor(address factory_, address feeRecipient_, uint16 feeBps_, address owner_) Ownable(owner_) {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        require(factory_ != address(0) && feeRecipient_ != address(0), "zero");
        factory = IWardFactory(factory_);
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function depositETH(address vault) external payable {
        uint256 fee = _book(vault, ETH, msg.value);
        _sendEth(feeRecipient, fee);
        _sendEth(vault, msg.value - fee);
        emit Deposited(vault, msg.sender, ETH, msg.value, fee);
    }

    function deposit(address vault, address token, uint256 amount) external {
        require(token != ETH, "eth");
        uint256 b0 = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = IERC20(token).balanceOf(address(this)) - b0; // fee-on-transfer safe
        uint256 fee = _book(vault, token, got);
        if (fee != 0) IERC20(token).safeTransfer(feeRecipient, fee);
        IERC20(token).safeTransfer(vault, got - fee);
        emit Deposited(vault, msg.sender, token, got, fee);
    }

    function quoteFee(uint256 amount) public view returns (uint256) {
        return amount * feeBps / 10_000;
    }

    // ---------------------------------------------------------------- owner
    function setCap(address token, uint256 cap) external onlyOwner {
        capPerVault[token] = cap;
        emit CapSet(token, cap);
    }

    /// @notice Lowering applies at once; raising is announced and applies after FEE_RAISE_DELAY.
    function setFee(uint16 bps) external onlyOwner {
        if (bps > MAX_FEE_BPS) revert FeeTooHigh();
        if (bps <= feeBps) {
            feeBps = bps;
            pendingFeeAt = 0;
            emit FeeSet(bps);
        } else {
            pendingFeeBps = bps;
            pendingFeeAt = uint64(block.timestamp) + FEE_RAISE_DELAY;
            emit FeeScheduled(bps, pendingFeeAt);
        }
    }

    /// @notice Anyone may apply an announced raise once it is due (and before it lapses).
    function applyFee() external {
        uint64 at = pendingFeeAt;
        if (at == 0) revert NothingPending();
        if (block.timestamp < at) revert NotYet();
        pendingFeeAt = 0;
        if (block.timestamp > uint256(at) + FEE_APPLY_WINDOW) return; // lapsed
        feeBps = pendingFeeBps;
        emit FeeSet(feeBps);
    }

    // ---------------------------------------------------------------- internals
    function _book(address vault, address token, uint256 amount) private returns (uint256 fee) {
        if (!factory.isVault(vault)) revert NotVault();
        uint256 cap = capPerVault[token];
        if (cap == 0) revert NotAccepted(token);
        uint256 total = deposited[vault][token] + amount;
        if (total > cap) revert CapReached(token, total, cap);
        deposited[vault][token] = total;
        fee = quoteFee(amount);
    }

    function _sendEth(address to, uint256 v) private {
        if (v == 0) return;
        (bool ok,) = to.call{value: v}("");
        require(ok, "eth send");
    }
}
