// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev One call made by a vault.
struct Call {
    address target;
    uint256 value;
    bytes data;
}

/// @dev What an agent or module asks the Gate to do: an adapter and its own encoded parameters.
struct Action {
    address adapter;
    bytes data;
}

/// @dev A (target, selector) pair an adapter is allowed to call. target == ANY_TOKEN means
///      "any token the plan declares".
struct CallRule {
    address target;
    bytes4 selector;
}

/// @dev An adapter turns an Action into exact calls. The Gate checks the plan, runs it and then
///      measures what actually moved.
struct Plan {
    bytes32 market; // the pool / venue id the owner must have allowed
    address[] tokens; // every token that may move (ETH = the ETH sentinel)
    Call[] calls; // exact calls the vault will make
    bool isSwap;
    address swapIn;
    address swapOut;
}

address constant ETH = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
address constant ANY_TOKEN = address(uint160(uint256(keccak256("wardlatch.any-token"))));

interface IWardAdapter {
    function plan(address vault, bytes calldata data) external view returns (Plan memory);
    function rules() external view returns (CallRule[] memory);
}

interface IWardModule {
    /// @return actions what to run now
    /// @return nextState the state the Gate stores for the next run
    function propose(address vault, address caller, bytes calldata state)
        external
        view
        returns (Action[] memory actions, bytes memory nextState);
}

interface IWardVault {
    function owner() external view returns (address);
    function gateExec(Call[] calldata calls) external;
}

interface IWardFactory {
    function isVault(address) external view returns (bool);
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
    function allowance(address user, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @dev Uniswap v4 pool key (currency 0 = native ETH).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}
