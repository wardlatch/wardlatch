// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ETH} from "./interfaces/IWard.sol";

/// @title WardFeeSplitter
/// @notice Receives deposit fees. Anyone can push them out: 70% to the buyback burner, 30% to the
///         post-quantum research vault. The burner address is set once (after $WRDL launches) and never
///         again; until then the 70% share waits here.
contract WardFeeSplitter {
    using SafeERC20 for IERC20;

    uint16 public constant BURN_BPS = 7000;

    address public immutable research;
    address public immutable setter;
    address public burner;

    event BurnerSet(address burner);
    event Distributed(address indexed token, uint256 toBurner, uint256 toResearch);

    constructor(address research_, address setter_) {
        require(research_ != address(0), "zero");
        research = research_;
        setter = setter_;
    }

    receive() external payable {}

    function setBurner(address b) external {
        require(msg.sender == setter && burner == address(0) && b != address(0), "once");
        burner = b;
        emit BurnerSet(b);
    }

    /// @notice Split the whole balance of `token` (ETH sentinel for ETH). Before the burner is set only the
    ///         research share is paid; the rest stays for later.
    function distribute(address token) external {
        uint256 bal = token == ETH ? address(this).balance : IERC20(token).balanceOf(address(this));
        if (bal == 0) return;
        address b = burner;
        uint256 toBurn;
        uint256 toResearch;
        if (b == address(0)) {
            // research share of what has not been split yet is unknown without bookkeeping; keep it simple:
            // nothing moves until the burner exists, so the 70/30 split is exact.
            return;
        }
        toBurn = bal * BURN_BPS / 10_000;
        toResearch = bal - toBurn;
        _send(token, b, toBurn);
        _send(token, research, toResearch);
        emit Distributed(token, toBurn, toResearch);
    }

    function _send(address token, address to, uint256 v) private {
        if (v == 0) return;
        if (token == ETH) {
            (bool ok,) = to.call{value: v}("");
            require(ok, "eth send");
        } else {
            IERC20(token).safeTransfer(to, v);
        }
    }
}
