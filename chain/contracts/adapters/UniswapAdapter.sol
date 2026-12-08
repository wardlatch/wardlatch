// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Call, CallRule, Plan, PoolKey, ETH, ANY_TOKEN, IWardAdapter, IUniversalRouter} from "../interfaces/IWard.sol";
import {UniCodec} from "../lib/UniCodec.sol";

/// @title UniswapAdapter
/// @notice Single-pool exact-input swaps on Uniswap v3 and v4 (Pons pools are v4) through the Universal
///         Router. Output always goes back to the vault. Holds nothing, has no owner.
contract UniswapAdapter is IWardAdapter {
    uint8 public constant KIND_V3 = 0;
    uint8 public constant KIND_V4 = 1;

    bytes4 private constant APPROVE = 0x095ea7b3;
    bytes4 private constant PERMIT2_APPROVE = 0x87517c45;

    address public immutable router;
    address public immutable permit2;
    address public immutable weth;

    struct V3Params {
        address tokenIn; // ETH sentinel for native ETH
        address tokenOut; // ETH sentinel for native ETH
        uint24 fee;
        uint256 amountIn;
        uint256 minOut;
    }

    struct V4Params {
        PoolKey key; // currency address(0) = native ETH
        bool zeroForOne;
        uint128 amountIn;
        uint128 minOut;
    }

    constructor(address router_, address permit2_, address weth_) {
        router = router_;
        permit2 = permit2_;
        weth = weth_;
    }

    // ---------------------------------------------------------------- helpers for clients
    function encodeV3(V3Params calldata p) external pure returns (bytes memory) {
        return abi.encode(KIND_V3, abi.encode(p));
    }

    function encodeV4(V4Params calldata p) external pure returns (bytes memory) {
        return abi.encode(KIND_V4, abi.encode(p));
    }

    /// @notice Market id for a v3 pool (ETH counts as WETH, token order does not matter).
    function marketV3(address a, address b, uint24 fee) public view returns (bytes32) {
        if (a == ETH) a = weth;
        if (b == ETH) b = weth;
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return keccak256(abi.encode("uni-v3", t0, t1, fee));
    }

    /// @notice Market id for a v4 pool: the whole key, hook included.
    function marketV4(PoolKey memory key) public pure returns (bytes32) {
        return keccak256(abi.encode("uni-v4", key));
    }

    // ---------------------------------------------------------------- IWardAdapter
    function rules() external view returns (CallRule[] memory r) {
        r = new CallRule[](3);
        r[0] = CallRule(ANY_TOKEN, APPROVE);
        r[1] = CallRule(permit2, PERMIT2_APPROVE);
        r[2] = CallRule(router, IUniversalRouter.execute.selector);
    }

    function plan(address, bytes calldata data) external view returns (Plan memory p) {
        (uint8 kind, bytes memory params) = abi.decode(data, (uint8, bytes));
        if (kind == KIND_V3) return _planV3(abi.decode(params, (V3Params)));
        if (kind == KIND_V4) return _planV4(abi.decode(params, (V4Params)));
        revert("kind");
    }

    function _planV3(V3Params memory s) private view returns (Plan memory p) {
        require(s.amountIn != 0 && s.tokenIn != s.tokenOut, "params");
        bool ethIn = s.tokenIn == ETH;
        bool ethOut = s.tokenOut == ETH;
        (bytes memory cmds, bytes[] memory inputs) =
            UniCodec.v3Single(weth, s.tokenIn, s.tokenOut, s.fee, s.amountIn, s.minOut, ethIn, ethOut);
        p.market = marketV3(s.tokenIn, s.tokenOut, s.fee);
        p.tokens = new address[](2);
        p.tokens[0] = s.tokenIn;
        p.tokens[1] = s.tokenOut;
        p.calls = _calls(s.tokenIn, s.amountIn, ethIn, abi.encodeCall(IUniversalRouter.execute, (cmds, inputs, block.timestamp)));
        p.isSwap = true;
        p.swapIn = s.tokenIn;
        p.swapOut = s.tokenOut;
    }

    function _planV4(V4Params memory s) private view returns (Plan memory p) {
        require(s.amountIn != 0, "params");
        address cin = s.zeroForOne ? s.key.currency0 : s.key.currency1;
        address cout = s.zeroForOne ? s.key.currency1 : s.key.currency0;
        address tin = cin == address(0) ? ETH : cin;
        address tout = cout == address(0) ? ETH : cout;
        (bytes memory cmds, bytes[] memory inputs) = UniCodec.v4Single(s.key, s.zeroForOne, s.amountIn, s.minOut);
        p.market = marketV4(s.key);
        p.tokens = new address[](2);
        p.tokens[0] = tin;
        p.tokens[1] = tout;
        p.calls = _calls(tin, s.amountIn, tin == ETH, abi.encodeCall(IUniversalRouter.execute, (cmds, inputs, block.timestamp)));
        p.isSwap = true;
        p.swapIn = tin;
        p.swapOut = tout;
    }

    /// @dev ERC-20 in: approve Permit2, Permit2-approve the router for exactly amountIn (expires this
    ///      block), swap, then reset both approvals. ETH in: one payable call.
    function _calls(address tokenIn, uint256 amountIn, bool ethIn, bytes memory exec)
        private
        view
        returns (Call[] memory c)
    {
        if (ethIn) {
            c = new Call[](1);
            c[0] = Call(router, amountIn, exec);
            return c;
        }
        require(amountIn <= type(uint160).max, "amount");
        uint48 exp = uint48(block.timestamp);
        c = new Call[](5);
        c[0] = Call(tokenIn, 0, abi.encodeWithSelector(APPROVE, permit2, amountIn));
        c[1] = Call(permit2, 0, abi.encodeWithSelector(PERMIT2_APPROVE, tokenIn, router, uint160(amountIn), exp));
        c[2] = Call(router, 0, exec);
        c[3] = Call(tokenIn, 0, abi.encodeWithSelector(APPROVE, permit2, uint256(0)));
        c[4] = Call(permit2, 0, abi.encodeWithSelector(PERMIT2_APPROVE, tokenIn, router, uint160(0), exp));
    }
}
