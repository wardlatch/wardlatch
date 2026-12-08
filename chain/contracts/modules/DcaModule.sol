// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Action, IWardModule} from "../interfaces/IWard.sol";

/// @title DcaModule
/// @notice Buys on a schedule. The owner stores one swap (adapter + adapter data), an interval and a number
///         of runs in the Gate; anyone may trigger a due run. The Gate applies the module's own adapter
///         allow-list, caps and price floor, so a keeper can only make it run on time, never differently.
contract DcaModule is IWardModule {
    struct State {
        address adapter;
        bytes data; // adapter data for one run
        uint64 interval; // seconds between runs
        uint64 nextAt; // earliest time of the next run
        uint32 runsLeft;
    }

    error NotDue(uint64 nextAt);
    error Finished();

    function encodeState(State calldata s) external pure returns (bytes memory) {
        return abi.encode(s);
    }

    function decodeState(bytes calldata state) external pure returns (State memory) {
        return abi.decode(state, (State));
    }

    function propose(address, address, bytes calldata state)
        external
        view
        returns (Action[] memory actions, bytes memory nextState)
    {
        State memory s = abi.decode(state, (State));
        if (s.runsLeft == 0) revert Finished();
        if (block.timestamp < s.nextAt) revert NotDue(s.nextAt);
        actions = new Action[](1);
        actions[0] = Action(s.adapter, s.data);
        s.nextAt = uint64(block.timestamp) + s.interval;
        s.runsLeft -= 1;
        nextState = abi.encode(s);
    }
}
