// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {
    Action,
    Call,
    CallRule,
    Plan,
    ETH,
    ANY_TOKEN,
    IWardAdapter,
    IWardModule,
    IWardVault,
    IWardFactory,
    IPermit2
} from "./interfaces/IWard.sol";

/// @title WardGate
/// @notice The only way an agent (or an automation module) can move a vault's funds. No admin, no upgrade.
///         Each vault writes its own rules here (msg.sender = the vault): which agents, until when, which
///         adapters and markets, how much of each token per period, and the worst price it accepts.
///         The Gate runs the adapter's exact calls through the vault, then measures what actually moved.
///         Any failed check reverts the whole batch.
contract WardGate {
    struct Cap {
        uint128 limit;
        uint128 used;
        uint64 period;
        uint64 windowStart;
    }

    bytes4 private constant APPROVE = 0x095ea7b3; // approve(address,uint256)
    bytes4 private constant PERMIT2_APPROVE = 0x87517c45; // approve(address,address,uint160,uint48)

    IWardFactory public immutable factory;
    address public immutable permit2;

    mapping(address vault => bool) public paused;
    mapping(address vault => address) public pauser;
    mapping(address vault => mapping(address agent => uint64)) public agentUntil;
    mapping(address vault => mapping(address module => bool)) public isModule;
    mapping(address vault => mapping(address module => bytes)) public moduleState;
    mapping(address vault => mapping(address actor => mapping(address adapter => bool))) public canUse;
    mapping(address vault => mapping(address adapter => mapping(bytes32 market => bool))) public isMarket;
    mapping(address vault => mapping(address actor => mapping(address token => Cap))) internal _caps;
    mapping(address vault => mapping(address tokenIn => mapping(address tokenOut => uint256))) public minRate;

    event AgentSet(address indexed vault, address indexed agent, uint64 until);
    event ModuleSet(address indexed vault, address indexed module, bool enabled);
    event AdapterSet(address indexed vault, address indexed actor, address indexed adapter, bool allowed);
    event MarketSet(address indexed vault, address indexed adapter, bytes32 market, bool allowed);
    event CapSet(address indexed vault, address indexed actor, address indexed token, uint128 limit, uint64 period);
    event MinRateSet(address indexed vault, address tokenIn, address tokenOut, uint256 rate);
    event PauserSet(address indexed vault, address pauser);
    event Paused(address indexed vault, address by);
    event Unpaused(address indexed vault);
    event ActionRun(
        address indexed vault,
        address indexed actor,
        address indexed adapter,
        bytes32 market,
        address tokenIn,
        address tokenOut,
        uint256 spentIn,
        uint256 gotOut
    );

    error NotVault();
    error VaultPaused();
    error NotAgent();
    error NotModule();
    error NotPauser();
    error AdapterNotAllowed(address adapter);
    error MarketNotAllowed(bytes32 market);
    error EmptyPlan();
    error DuplicateToken(address token);
    error ForbiddenTarget(address target);
    error CallNotAllowed(address target, bytes4 selector);
    error MalformedCall();
    error UndeclaredEth();
    error UndeclaredToken(address token);
    error NoCap(address token);
    error CapExceeded(address token, uint256 used, uint256 limit);
    error InvalidPeriod();
    error SwapNotSettled();
    error NoMinRate(address tokenIn, address tokenOut);
    error BelowMinRate(uint256 spent, uint256 received, uint256 required);
    error AllowanceLeft(address token, address spender);
    error BadUntil();
    error Reentrant();

    constructor(address permit2_) {
        factory = IWardFactory(msg.sender);
        permit2 = permit2_;
    }

    // ---------------------------------------------------------------- guards
    modifier onlyVault() {
        if (!factory.isVault(msg.sender)) revert NotVault();
        _;
    }

    modifier nonReentrant() {
        assembly ("memory-safe") {
            if tload(0) {
                mstore(0, 0xab143c06) // Reentrant()
                revert(0x1c, 4)
            }
            tstore(0, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(0, 0)
        }
    }

    // ================================================================ settings (called by the vault)

    /// @notice Give `agent` access until `until` (a lease). type(uint64).max = no expiry.
    function setAgent(address agent, uint64 until) external onlyVault {
        if (until <= block.timestamp) revert BadUntil();
        agentUntil[msg.sender][agent] = until;
        emit AgentSet(msg.sender, agent, until);
    }

    function revokeAgent(address agent) external onlyVault {
        agentUntil[msg.sender][agent] = 0;
        emit AgentSet(msg.sender, agent, 0);
    }

    function setModule(address module, bool enabled, bytes calldata state) external onlyVault {
        isModule[msg.sender][module] = enabled;
        moduleState[msg.sender][module] = state;
        emit ModuleSet(msg.sender, module, enabled);
    }

    function setAdapter(address actor, address adapter, bool allowed) external onlyVault {
        canUse[msg.sender][actor][adapter] = allowed;
        emit AdapterSet(msg.sender, actor, adapter, allowed);
    }

    function setMarket(address adapter, bytes32 market, bool allowed) external onlyVault {
        isMarket[msg.sender][adapter][market] = allowed;
        emit MarketSet(msg.sender, adapter, market, allowed);
    }

    /// @notice Most `actor` may spend of `token` per `period` seconds. Resets the current window.
    function setCap(address actor, address token, uint128 limit, uint64 period) external onlyVault {
        if (period == 0) revert InvalidPeriod();
        _caps[msg.sender][actor][token] = Cap(limit, 0, period, uint64(block.timestamp));
        emit CapSet(msg.sender, actor, token, limit, period);
    }

    /// @notice Worst accepted price: raw tokenOut received per 1e36 raw tokenIn spent. 0 removes it.
    function setMinRate(address tokenIn, address tokenOut, uint256 rate) external onlyVault {
        minRate[msg.sender][tokenIn][tokenOut] = rate;
        emit MinRateSet(msg.sender, tokenIn, tokenOut, rate);
    }

    function setPauser(address p) external onlyVault {
        pauser[msg.sender] = p;
        emit PauserSet(msg.sender, p);
    }

    function pause() external onlyVault {
        paused[msg.sender] = true;
        emit Paused(msg.sender, msg.sender);
    }

    /// @notice The vault's pauser (e.g. a watcher bot or a second wallet) can only stop, never start.
    function pauseFor(address vault) external {
        if (msg.sender != pauser[vault] || msg.sender == address(0)) revert NotPauser();
        paused[vault] = true;
        emit Paused(vault, msg.sender);
    }

    function unpause() external onlyVault {
        paused[msg.sender] = false;
        emit Unpaused(msg.sender);
    }

    // ================================================================ agent / module entry points

    /// @notice An agent runs one or more actions on a vault. All or nothing.
    function execute(address vault, Action[] calldata actions) external nonReentrant {
        if (paused[vault]) revert VaultPaused();
        if (agentUntil[vault][msg.sender] <= block.timestamp) revert NotAgent();
        for (uint256 i = 0; i < actions.length; i++) {
            _run(vault, msg.sender, actions[i].adapter, actions[i].data);
        }
    }

    /// @notice Anyone may trigger an enabled module (e.g. a due DCA step). The module is the actor, so its
    ///         own adapters, caps and price floors apply.
    function trigger(address vault, address module) external nonReentrant {
        if (paused[vault]) revert VaultPaused();
        if (!isModule[vault][module]) revert NotModule();
        (Action[] memory acts, bytes memory next) =
            IWardModule(module).propose(vault, msg.sender, moduleState[vault][module]);
        moduleState[vault][module] = next;
        for (uint256 i = 0; i < acts.length; i++) {
            _run(vault, module, acts[i].adapter, acts[i].data);
        }
    }

    // ================================================================ views

    function capOf(address vault, address actor, address token)
        external
        view
        returns (uint128 limit, uint128 used, uint64 period, uint64 windowStart, uint256 left)
    {
        Cap memory c = _caps[vault][actor][token];
        if (c.period != 0 && block.timestamp >= uint256(c.windowStart) + c.period) c.used = 0;
        left = c.limit > c.used ? c.limit - c.used : 0;
        return (c.limit, c.used, c.period, c.windowStart, left);
    }

    // ================================================================ core

    function _run(address vault, address actor, address adapter, bytes memory data) private {
        if (!canUse[vault][actor][adapter]) revert AdapterNotAllowed(adapter);
        Plan memory p = IWardAdapter(adapter).plan(vault, data);
        if (!isMarket[vault][adapter][p.market]) revert MarketNotAllowed(p.market);
        if (p.calls.length == 0) revert EmptyPlan();
        _checkTokens(p.tokens);
        _checkCalls(vault, adapter, p);

        uint256 n = p.tokens.length;
        uint256[] memory before = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            before[i] = _balance(p.tokens[i], vault);
        }

        IWardVault(vault).gateExec(p.calls);

        uint256 spentIn;
        uint256 gotOut;
        for (uint256 i = 0; i < n; i++) {
            address t = p.tokens[i];
            uint256 a = _balance(t, vault);
            if (a < before[i]) _charge(vault, actor, t, before[i] - a);
            if (p.isSwap) {
                if (t == p.swapIn) spentIn = before[i] > a ? before[i] - a : 0;
                if (t == p.swapOut) gotOut = a > before[i] ? a - before[i] : 0;
            }
        }
        if (p.isSwap) _checkSwap(vault, p, spentIn, gotOut);
        _checkApprovals(vault, p);
        emit ActionRun(vault, actor, adapter, p.market, p.swapIn, p.swapOut, spentIn, gotOut);
    }

    function _checkTokens(address[] memory tokens) private pure {
        for (uint256 i = 0; i < tokens.length; i++) {
            for (uint256 j = i + 1; j < tokens.length; j++) {
                if (tokens[i] == tokens[j]) revert DuplicateToken(tokens[i]);
            }
        }
    }

    function _declared(address[] memory tokens, address t) private pure returns (bool) {
        for (uint256 i = 0; i < tokens.length; i++) {
            if (tokens[i] == t) return true;
        }
        return false;
    }

    function _checkCalls(address vault, address adapter, Plan memory p) private view {
        CallRule[] memory rules = IWardAdapter(adapter).rules();
        for (uint256 i = 0; i < p.calls.length; i++) {
            Call memory c = p.calls[i];
            if (
                c.target == vault || c.target == address(this) || c.target == address(factory) || c.target == address(0)
                    || c.target == ETH || factory.isVault(c.target)
            ) revert ForbiddenTarget(c.target);
            if (c.data.length < 4) revert MalformedCall();
            bytes4 sel = bytes4(c.data);
            if (sel == bytes4(0)) revert MalformedCall();
            if (c.value != 0 && !_declared(p.tokens, ETH)) revert UndeclaredEth();
            bool ok;
            for (uint256 r = 0; r < rules.length; r++) {
                if (rules[r].selector != sel) continue;
                if (rules[r].target == c.target) {
                    ok = true;
                    break;
                }
                if (rules[r].target == ANY_TOKEN && _declared(p.tokens, c.target)) {
                    ok = true;
                    break;
                }
            }
            if (!ok) revert CallNotAllowed(c.target, sel);
            if (sel == APPROVE && !_declared(p.tokens, c.target)) revert UndeclaredToken(c.target);
            if (sel == PERMIT2_APPROVE && c.target == permit2) {
                address token = _word(c.data, 0);
                if (!_declared(p.tokens, token)) revert UndeclaredToken(token);
            }
        }
    }

    /// @dev Every approval made in the batch must be fully used or reset by the end of it.
    function _checkApprovals(address vault, Plan memory p) private view {
        for (uint256 i = 0; i < p.calls.length; i++) {
            Call memory c = p.calls[i];
            bytes4 sel = bytes4(c.data);
            if (sel == APPROVE) {
                address spender = _word(c.data, 0);
                if (IERC20(c.target).allowance(vault, spender) != 0) revert AllowanceLeft(c.target, spender);
            } else if (sel == PERMIT2_APPROVE && c.target == permit2) {
                address token = _word(c.data, 0);
                address spender = _word(c.data, 1);
                (uint160 amount,,) = IPermit2(permit2).allowance(vault, token, spender);
                if (amount != 0) revert AllowanceLeft(token, spender);
            }
        }
    }

    function _checkSwap(address vault, Plan memory p, uint256 spent, uint256 received) private view {
        if (spent == 0 || received == 0) revert SwapNotSettled();
        uint256 rate = minRate[vault][p.swapIn][p.swapOut];
        if (rate == 0) revert NoMinRate(p.swapIn, p.swapOut);
        uint256 required = Math.mulDiv(spent, rate, 1e36, Math.Rounding.Ceil);
        if (received < required) revert BelowMinRate(spent, received, required);
    }

    function _charge(address vault, address actor, address token, uint256 amount) private {
        Cap storage c = _caps[vault][actor][token];
        if (c.period == 0) revert NoCap(token);
        if (block.timestamp >= uint256(c.windowStart) + c.period) {
            c.windowStart = uint64(block.timestamp);
            c.used = 0;
        }
        uint256 used = uint256(c.used) + amount;
        if (used > c.limit) revert CapExceeded(token, used, c.limit);
        c.used = uint128(used);
    }

    function _balance(address token, address who) private view returns (uint256) {
        if (token == ETH) return who.balance;
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(IERC20.balanceOf.selector, who));
        require(ok && r.length >= 32, "balance");
        return abi.decode(r, (uint256));
    }

    /// @dev The k-th 32-byte argument of a call, as an address.
    function _word(bytes memory data, uint256 k) private pure returns (address a) {
        if (data.length < 4 + 32 * (k + 1)) revert MalformedCall();
        assembly ("memory-safe") {
            a := and(mload(add(add(data, 36), mul(k, 32))), 0xffffffffffffffffffffffffffffffffffffffff)
        }
    }
}
