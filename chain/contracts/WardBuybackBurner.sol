// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PoolKey, IPermit2, IUniversalRouter} from "./interfaces/IWard.sol";
import {UniCodec} from "./lib/UniCodec.sol";

/// @title WardBuybackBurner
/// @notice Buys $WRDL with its ETH in the token's Pons (Uniswap v4) pool and sends every $WRDL it holds to
///         the dead address. The owner (a keeper) chooses when and the minimum it accepts; it cannot send
///         ETH or tokens anywhere else. Fees paid in other tokens can be swapped to ETH first.
interface IWETH {
    function withdraw(uint256) external;
}

contract WardBuybackBurner is Ownable2Step {
    using SafeERC20 for IERC20;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable ward;
    address public immutable router;
    address public immutable permit2;
    address public immutable weth;
    PoolKey public poolKey; // native ETH / WRDL pool
    bool public immutable wardIsCurrency1;

    uint256 public totalEthSpent;
    uint256 public totalBurned;

    event BoughtAndBurned(uint256 ethIn, uint256 wardBurned);
    event Burned(uint256 amount);
    event SwappedToEth(address indexed token, uint256 amountIn, uint256 ethOut);

    constructor(address ward_, PoolKey memory key, address router_, address permit2_, address weth_, address owner_)
        Ownable(owner_)
    {
        require(key.currency0 == address(0), "pool must be native ETH");
        require(key.currency1 == ward_, "pool token");
        ward = ward_;
        poolKey = key;
        wardIsCurrency1 = true;
        router = router_;
        permit2 = permit2_;
        weth = weth_;
    }

    receive() external payable {}

    /// @notice Spend `ethIn` on $WRDL (at least `minOut`) and burn everything bought plus anything held.
    function buyAndBurn(uint128 ethIn, uint128 minOut) external onlyOwner {
        require(ethIn != 0 && ethIn <= address(this).balance, "eth");
        uint256 b0 = IERC20(ward).balanceOf(address(this));
        (bytes memory cmds, bytes[] memory inputs) = UniCodec.v4Single(poolKey, true, ethIn, minOut);
        IUniversalRouter(router).execute{value: ethIn}(cmds, inputs, block.timestamp);
        uint256 got = IERC20(ward).balanceOf(address(this)) - b0;
        require(got >= minOut, "min out");
        totalEthSpent += ethIn;
        emit BoughtAndBurned(ethIn, got);
        burnHeld();
    }

    /// @notice Anyone can push held $WRDL to the dead address.
    function burnHeld() public {
        uint256 bal = IERC20(ward).balanceOf(address(this));
        if (bal == 0) return;
        totalBurned += bal;
        IERC20(ward).safeTransfer(DEAD, bal);
        emit Burned(bal);
    }

    /// @notice Turn a fee token into ETH through a Uniswap v3 pool (token -> WETH, unwrapped).
    function swapTokenToEth(address token, uint24 fee, uint256 amountIn, uint256 minOut) external onlyOwner {
        require(token != ward, "ward");
        require(amountIn <= type(uint160).max, "amount");
        uint256 e0 = address(this).balance;
        if (token == weth) {
            // WETH fees: just unwrap
            IWETH(weth).withdraw(amountIn);
            require(amountIn >= minOut, "min out");
            emit SwappedToEth(token, amountIn, amountIn);
            return;
        }
        IERC20(token).forceApprove(permit2, amountIn);
        IPermit2(permit2).approve(token, router, uint160(amountIn), uint48(block.timestamp));
        (bytes memory cmds, bytes[] memory inputs) =
            UniCodec.v3Single(weth, token, address(0), fee, amountIn, minOut, false, true);
        IUniversalRouter(router).execute(cmds, inputs, block.timestamp);
        IERC20(token).forceApprove(permit2, 0);
        uint256 got = address(this).balance - e0;
        require(got >= minOut, "min out");
        emit SwappedToEth(token, amountIn, got);
    }
}
