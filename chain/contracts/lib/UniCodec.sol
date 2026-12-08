// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolKey} from "../interfaces/IWard.sol";

/// @notice Builds Uniswap Universal Router commands for single-pool exact-input swaps.
/// @dev    The Robinhood Chain router (0x8876...0904) takes a trailing uint256[] (per-hop price limits) on
///         V3_SWAP_EXACT_IN; an empty array means no per-hop limit. Checked on a mainnet fork.
library UniCodec {
    address internal constant MSG_SENDER = address(1);
    address internal constant ADDRESS_THIS = address(2);

    bytes1 internal constant V3_SWAP_EXACT_IN = 0x00;
    bytes1 internal constant WRAP_ETH = 0x0b;
    bytes1 internal constant UNWRAP_WETH = 0x0c;
    bytes1 internal constant V4_SWAP = 0x10;

    uint8 internal constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 internal constant SETTLE_ALL = 0x0c;
    uint8 internal constant TAKE_ALL = 0x0f;

    /// @dev v4-periphery ExactInputSingleParams
    struct ExactInputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        bytes hookData;
    }

    /// @param ethIn  pay with native ETH (wrapped by the router)
    /// @param ethOut receive native ETH (unwrapped by the router)
    function v3Single(
        address weth,
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 minOut,
        bool ethIn,
        bool ethOut
    ) internal pure returns (bytes memory commands, bytes[] memory inputs) {
        bytes memory path = abi.encodePacked(ethIn ? weth : tokenIn, fee, ethOut ? weth : tokenOut);
        if (ethIn) {
            commands = abi.encodePacked(WRAP_ETH, V3_SWAP_EXACT_IN);
            inputs = new bytes[](2);
            inputs[0] = abi.encode(ADDRESS_THIS, amountIn);
            inputs[1] = abi.encode(MSG_SENDER, amountIn, minOut, path, false, new uint256[](0));
        } else if (ethOut) {
            commands = abi.encodePacked(V3_SWAP_EXACT_IN, UNWRAP_WETH);
            inputs = new bytes[](2);
            inputs[0] = abi.encode(ADDRESS_THIS, amountIn, minOut, path, true, new uint256[](0));
            inputs[1] = abi.encode(MSG_SENDER, minOut);
        } else {
            commands = abi.encodePacked(V3_SWAP_EXACT_IN);
            inputs = new bytes[](1);
            inputs[0] = abi.encode(MSG_SENDER, amountIn, minOut, path, true, new uint256[](0));
        }
    }

    function v4Single(PoolKey memory key, bool zeroForOne, uint128 amountIn, uint128 minOut)
        internal
        pure
        returns (bytes memory commands, bytes[] memory inputs)
    {
        address cin = zeroForOne ? key.currency0 : key.currency1;
        address cout = zeroForOne ? key.currency1 : key.currency0;
        bytes memory actions = abi.encodePacked(SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL);
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInputSingleParams(key, zeroForOne, amountIn, minOut, ""));
        params[1] = abi.encode(cin, uint256(amountIn));
        params[2] = abi.encode(cout, uint256(minOut));
        commands = abi.encodePacked(V4_SWAP);
        inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
    }
}
