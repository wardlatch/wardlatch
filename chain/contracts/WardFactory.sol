// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {WardGate} from "./WardGate.sol";
import {WardVault} from "./WardVault.sol";

/// @title WardFactory
/// @notice Deploys the Gate and the vault implementation once, then creates vaults as minimal clones at
///         predictable addresses. No owner, no upgrade.
contract WardFactory {
    WardGate public immutable gate;
    address public immutable implementation;

    mapping(address => bool) public isVault;

    event VaultCreated(address indexed vault, address indexed owner, bool pqLocked);

    constructor(address permit2) {
        gate = new WardGate(permit2);
        implementation = address(new WardVault(address(gate)));
    }

    /// @param pqRoot 0 for a vault without the post-quantum lock (it can be turned on later)
    function createVault(address owner, bytes16 pqId, bytes32 pqRoot, bytes32 salt) external returns (address vault) {
        require(owner != address(0), "owner");
        vault = Clones.cloneDeterministic(implementation, _salt(owner, pqId, pqRoot, salt));
        isVault[vault] = true;
        WardVault(payable(vault)).initialize(owner, pqId, pqRoot);
        emit VaultCreated(vault, owner, pqRoot != bytes32(0));
    }

    function predictVault(address owner, bytes16 pqId, bytes32 pqRoot, bytes32 salt) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, _salt(owner, pqId, pqRoot, salt));
    }

    function _salt(address owner, bytes16 pqId, bytes32 pqRoot, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, pqId, pqRoot, salt));
    }
}
