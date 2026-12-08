// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Call, CallRule, Plan, ETH, ANY_TOKEN, IWardAdapter} from "../interfaces/IWard.sol";
import {LmsVerifier} from "../lib/LmsVerifier.sol";

contract MockERC20 is ERC20 {
    constructor(string memory n, string memory s) ERC20(n, s) {}
    function mint(address to, uint256 a) external { _mint(to, a); }
}

/// @dev Swaps at a fixed rate: out = in * num / den. Pulls tokenIn with transferFrom.
contract MockDex {
    uint256 public num = 1;
    uint256 public den = 1;
    bool public stingy; // gives nothing back
    function setRate(uint256 n, uint256 d) external { num = n; den = d; }
    function setStingy(bool s) external { stingy = s; }
    receive() external payable {}
    function swap(address tin, address tout, uint256 amt, uint256 minOut) external payable returns (uint256 out) {
        if (tin == ETH) require(msg.value == amt, "value");
        else IERC20(tin).transferFrom(msg.sender, address(this), amt);
        out = stingy ? 0 : amt * num / den;
        require(out >= minOut, "min");
        if (out != 0) {
            if (tout == ETH) { (bool ok,) = msg.sender.call{value: out}(""); require(ok); }
            else IERC20(tout).transfer(msg.sender, out);
        }
    }
}

/// @dev Test adapter. mode 0 = honest swap, 1 = leave an allowance, 2 = try token.transfer to `to`,
///      3 = call a target outside its rules, 4 = target the vault itself.
contract MockDexAdapter is IWardAdapter {
    address public immutable dex;
    constructor(address d) { dex = d; }
    function market(address a, address b) public pure returns (bytes32) { return keccak256(abi.encode(a, b)); }
    function rules() external view returns (CallRule[] memory r) {
        r = new CallRule[](2);
        r[0] = CallRule(ANY_TOKEN, IERC20.approve.selector);
        r[1] = CallRule(dex, MockDex.swap.selector);
    }
    function plan(address vault, bytes calldata data) external view returns (Plan memory p) {
        (uint8 mode, address tin, address tout, uint256 amt, uint256 minOut, address to) =
            abi.decode(data, (uint8, address, address, uint256, uint256, address));
        p.market = market(tin, tout);
        p.tokens = new address[](2);
        p.tokens[0] = tin; p.tokens[1] = tout;
        p.isSwap = true; p.swapIn = tin; p.swapOut = tout;
        bytes memory sw = abi.encodeCall(MockDex.swap, (tin, tout, amt, minOut));
        if (mode == 2) {
            p.calls = new Call[](1);
            p.calls[0] = Call(tin, 0, abi.encodeCall(IERC20.transfer, (to, amt)));
            return p;
        }
        if (mode == 3) {
            p.calls = new Call[](1);
            p.calls[0] = Call(to, 0, sw);
            return p;
        }
        if (mode == 4) {
            p.calls = new Call[](1);
            p.calls[0] = Call(vault, 0, sw);
            return p;
        }
        if (tin == ETH) {
            p.calls = new Call[](1);
            p.calls[0] = Call(dex, amt, sw);
            return p;
        }
        p.calls = new Call[](2);
        p.calls[0] = Call(tin, 0, abi.encodeCall(IERC20.approve, (dex, mode == 1 ? amt + 1 : amt)));
        p.calls[1] = Call(dex, 0, sw);
    }
}

/// @dev Exposes the LMS/HSS verifier for tests and gas measurement.
contract LmsHarness {
    function verifyHss(uint256 levels, bytes16 I, bytes32 root, uint256 lmsType, uint256 otsType, bytes calldata message, bytes calldata sig)
        external view returns (bool ok, uint256 index)
    {
        return LmsVerifier.verifyHss(levels, I, root, lmsType, otsType, 0, 0, message, sig);
    }
    function verifyHssGas(uint256 levels, bytes16 I, bytes32 root, uint256 lmsType, uint256 otsType, bytes calldata message, bytes calldata sig)
        external returns (bool ok, uint256 index)
    {
        return LmsVerifier.verifyHss(levels, I, root, lmsType, otsType, 0, 0, message, sig);
    }
}

contract Receiver { receive() external payable {} }
