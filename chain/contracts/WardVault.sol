// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Call} from "./interfaces/IWard.sol";
import {LmsVerifier} from "./lib/LmsVerifier.sol";

/// @title WardVault
/// @notice A small, non-upgradeable smart account. The owner's wallet (ECDSA) runs it directly; with the
///         post-quantum lock on, every owner command also needs an HSS signature (RFC 8554, two levels of
///         LMS_SHA256_M32_H10 / LMOTS_SHA256_N32_W4, 2^20 commands). AI agents never touch it directly:
///         the Gate is the only other caller, and it checks every action against the owner's limits.
/// @dev    Deployed once as an implementation, then cloned (EIP-1167) by WardFactory.
contract WardVault {
    // ---------------------------------------------------------------- constants
    uint256 public constant HSS_LEVELS = 2;
    uint256 public constant LMS_TYPE = 6; // LMS_SHA256_M32_H10
    uint256 public constant OTS_TYPE = 3; // LMOTS_SHA256_N32_W4
    uint256 public constant PQ_CAPACITY = 1 << 20;
    uint256 public constant PQ_RESERVED = 1024; // last indices: key rotation only
    uint32 public constant MAX_DELAY = 30 days;
    uint256 public constant RELAY_OVERHEAD = 60_000; // gas not seen by gasleft() in relay()

    uint8 public constant KIND_RUN = 1;
    uint8 public constant KIND_SCHEDULE = 2;
    uint8 public constant KIND_CANCEL = 3;
    uint8 public constant KIND_RELAY = 4;

    bytes4 private constant ERC20_TRANSFER = 0xa9059cbb;
    bytes4 private constant GATE_PAUSE = bytes4(keccak256("pause()"));
    bytes4 private constant GATE_REVOKE = bytes4(keccak256("revokeAgent(address)"));

    // ---------------------------------------------------------------- immutables (shared by clones)
    address public immutable gate;
    address public immutable factory;

    // ---------------------------------------------------------------- storage
    struct Tank {
        uint128 perOp; // max refund per relayed command (0 = tank off)
        uint128 perDay; // max refunds per UTC day
        uint128 spent; // spent on `day`
        uint64 day;
    }

    bool private _initialized;
    address public owner;
    bool public pqLocked;
    bytes16 public pqId;
    bytes32 public pqRoot;
    uint64 public pqNext; // next unused HSS index
    uint64 public nonce;
    uint32 public delay; // timelock for everything except exits (0 = off)
    address public exitTo; // registered exit destination
    Tank public gasTank;
    Tank public exitTank;
    mapping(bytes32 => uint64) private _ready; // keccak(batch hash, epoch) => time it may run
    mapping(bytes32 => bool) public usedPqRoot;
    uint64 public epoch; // bumped on owner or PQ-key change: older scheduled batches stop counting

    // ---------------------------------------------------------------- events / errors
    event Ran(uint64 indexed nonce, bytes32 callsHash, bool exit);
    event Scheduled(bytes32 indexed callsHash, uint64 readyAt);
    event Cancelled(bytes32 indexed callsHash);
    event Relayed(address indexed relayer, uint256 refund, bool exitTank);
    event OwnerChanged(address owner);
    event PqKeySet(bytes16 id, bytes32 root);
    event PqUnlocked();
    event DelaySet(uint32 delay);
    event ExitToSet(address exitTo);
    event TankSet(bool exit, uint128 perOp, uint128 perDay);
    event GateRan(uint256 calls);

    error NotOwner();
    error NotSelf();
    error NotGate();
    error AlreadyInitialized();
    error BadPq();
    error PqIndexUsed();
    error PqReserved();
    error UnexpectedPq();
    error Timelocked();
    error NoDelay();
    error NotReady();
    error BadOwnerSig();
    error Expired();
    error TankOff();
    error TankLimit();
    error RootUsed();
    error BadValue();
    error CallFailed(uint256 index, bytes reason);
    error Busy();
    error RefundFailed();
    error BadExit();

    constructor(address gate_) {
        gate = gate_;
        factory = msg.sender;
        _initialized = true; // the implementation itself can never be used
    }

    receive() external payable {}

    function initialize(address owner_, bytes16 pqId_, bytes32 pqRoot_) external {
        if (msg.sender != factory || _initialized) revert AlreadyInitialized();
        _initialized = true;
        owner = owner_;
        if (pqRoot_ != bytes32(0)) {
            pqLocked = true;
            pqId = pqId_;
            pqRoot = pqRoot_;
            usedPqRoot[pqRoot_] = true;
            emit PqKeySet(pqId_, pqRoot_);
        }
        emit OwnerChanged(owner_);
    }

    // ================================================================ owner paths

    /// @notice Owner runs a batch. ECDSA = the owner's own transaction; `pq` is the HSS signature over
    ///         `digest(KIND_RUN, keccak256(abi.encode(calls)))` when the lock is on (empty otherwise).
    function run(Call[] calldata calls, bytes calldata pq) external payable {
        if (msg.sender != owner) revert NotOwner();
        _notBusy();
        bytes32 ch = keccak256(abi.encode(calls));
        uint64 n = nonce;
        uint256 idx = _pq(digest(KIND_RUN, n, ch), pq);
        bool rotation = _checkReserved(idx, calls);
        bool exit = isExit(calls);
        if (delay != 0 && !exit && !rotation) revert Timelocked();
        _exec(calls);
        emit Ran(n, ch, exit);
    }

    /// @notice Queue a batch behind the timelock. It can run with runScheduled once `delay` has passed.
    function schedule(bytes32 callsHash, bytes calldata pq) external {
        if (msg.sender != owner) revert NotOwner();
        _notBusy();
        if (delay == 0) revert NoDelay();
        uint256 idx = _pq(digest(KIND_SCHEDULE, nonce, callsHash), pq);
        if (idx != type(uint256).max && idx >= PQ_CAPACITY - PQ_RESERVED) revert PqReserved();
        uint64 t = uint64(block.timestamp) + delay;
        _ready[_slot(callsHash)] = t;
        emit Scheduled(callsHash, t);
    }

    function runScheduled(Call[] calldata calls) external payable {
        if (msg.sender != owner) revert NotOwner();
        _notBusy();
        bytes32 ch = keccak256(abi.encode(calls));
        bytes32 slot = _slot(ch);
        uint64 t = _ready[slot];
        if (t == 0 || block.timestamp < t) revert NotReady();
        delete _ready[slot];
        _exec(calls);
        emit Ran(nonce, ch, false);
    }

    function cancel(bytes32 callsHash, bytes calldata pq) external {
        if (msg.sender != owner) revert NotOwner();
        _pq(digest(KIND_CANCEL, nonce, callsHash), pq); // cancelling only narrows: allowed at any index
        delete _ready[_slot(callsHash)];
        emit Cancelled(callsHash);
    }

    /// @notice Anyone can submit an owner-signed batch; the vault refunds the gas from its gas tank, or
    ///         from its exit tank when the batch is only an exit (pause, revoke, send to exitTo).
    /// @param ownerSig EIP-191 signature by the owner over the 32-byte digest
    function relay(
        Call[] calldata calls,
        uint64 deadline,
        uint256 maxFee,
        bytes calldata ownerSig,
        bytes calldata pq
    ) external {
        uint256 g0 = gasleft();
        _notBusy();
        if (block.timestamp > deadline) revert Expired();
        bytes32 ch = keccak256(abi.encode(calls));
        uint64 n = nonce;
        bytes32 d = digest(KIND_RELAY, n, keccak256(abi.encode(ch, deadline, maxFee)));
        if (ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(d), ownerSig) != owner) revert BadOwnerSig();
        uint256 idx = _pq(d, pq);
        bool rotation = _checkReserved(idx, calls);
        bool exit = isExit(calls);
        if (delay != 0 && !exit && !rotation) revert Timelocked();
        for (uint256 i = 0; i < calls.length; i++) {
            if (calls[i].value != 0 && calls[i].target != exitTo) {
                // relayed batches may move ETH only to the exit address (the vault pays no one else)
                revert BadValue();
            }
        }
        _exec(calls);
        emit Ran(n, ch, exit);

        uint256 fee = (g0 - gasleft() + RELAY_OVERHEAD) * tx.gasprice;
        if (fee > maxFee) fee = maxFee;
        // a batch that sent all ETH out (e.g. a full sweep to exitTo) still lands; the relayer gets what is left
        if (fee > address(this).balance) fee = address(this).balance;
        _spend(exit ? exitTank : gasTank, fee);
        emit Relayed(msg.sender, fee, exit);
        if (fee != 0) {
            (bool ok,) = msg.sender.call{value: fee}("");
            if (!ok) revert RefundFailed();
        }
    }

    // ================================================================ gate path

    /// @notice Only the Gate can call this, after it has checked the calls against the owner's limits.
    function gateExec(Call[] calldata calls) external {
        if (msg.sender != gate) revert NotGate();
        // owner paths cannot be entered from inside a Gate action (keeps the Gate's balance checks exact)
        assembly ("memory-safe") {
            tstore(0x57617264, 1)
        }
        for (uint256 i = 0; i < calls.length; i++) {
            // the Gate never targets the vault itself; enforce it here as well
            if (calls[i].target == address(this)) revert NotSelf();
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
        assembly ("memory-safe") {
            tstore(0x57617264, 0)
        }
        emit GateRan(calls.length);
    }

    // ================================================================ settings (self-calls only)

    modifier onlySelf() {
        if (msg.sender != address(this)) revert NotSelf();
        _;
    }

    function setOwner(address owner_) external onlySelf {
        require(owner_ != address(0), "zero");
        owner = owner_;
        epoch += 1;
        emit OwnerChanged(owner_);
    }

    /// @notice Turn the post-quantum lock on, or rotate to a new HSS key (index restarts at 0).
    function setPqKey(bytes16 id, bytes32 root) external onlySelf {
        if (root == bytes32(0) || usedPqRoot[root]) revert RootUsed();
        usedPqRoot[root] = true;
        pqLocked = true;
        pqId = id;
        pqRoot = root;
        pqNext = 0;
        epoch += 1;
        emit PqKeySet(id, root);
    }

    function unlockPq() external onlySelf {
        pqLocked = false;
        epoch += 1;
        emit PqUnlocked();
    }

    function setDelay(uint32 delay_) external onlySelf {
        require(delay_ <= MAX_DELAY, "delay");
        delay = delay_;
        emit DelaySet(delay_);
    }

    function setExitTo(address to) external onlySelf {
        if (to == address(this) || to == gate || to == factory) revert BadExit();
        exitTo = to;
        emit ExitToSet(to);
    }

    function setTank(bool exit, uint128 perOp, uint128 perDay) external onlySelf {
        Tank storage t = exit ? exitTank : gasTank;
        t.perOp = perOp;
        t.perDay = perDay;
        emit TankSet(exit, perOp, perDay);
    }

    // ================================================================ views

    /// @notice When a scheduled batch may run (0 = not scheduled, or scheduled before the last owner/key change).
    function readyAt(bytes32 callsHash) public view returns (uint64) {
        return _ready[_slot(callsHash)];
    }

    /// @notice The 32-byte message the owner signs (HSS, and ECDSA for relay) for a command.
    function digest(uint8 kind, uint64 n, bytes32 payload) public view returns (bytes32) {
        return keccak256(abi.encode(keccak256("Wardlatch.v1"), block.chainid, address(this), kind, n, payload));
    }

    /// @notice An exit only narrows what can happen: pause the Gate, revoke an agent, or send funds to the
    ///         registered exit address. Exits skip the timelock and are paid by the exit tank.
    function isExit(Call[] calldata calls) public view returns (bool) {
        if (calls.length == 0) return false;
        address to = exitTo;
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata c = calls[i];
            bytes4 sel = c.data.length >= 4 ? bytes4(c.data[:4]) : bytes4(0);
            if (c.target == gate && c.value == 0 && (sel == GATE_PAUSE || sel == GATE_REVOKE)) continue;
            if (to != address(0) && c.target == to && c.data.length == 0) continue;
            if (
                to != address(0) && c.value == 0 && c.data.length == 68 && sel == ERC20_TRANSFER
                    && address(uint160(uint256(bytes32(c.data[4:36])))) == to
            ) continue;
            return false;
        }
        return true;
    }

    // ================================================================ internals

    function _exec(Call[] calldata calls) private {
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
    }

    /// @dev Bumps the nonce and, if locked, checks the HSS signature and burns its index.
    ///      Returns the index used, or type(uint256).max when the lock is off.
    function _pq(bytes32 d, bytes calldata sig) private returns (uint256) {
        nonce += 1;
        if (!pqLocked) {
            if (sig.length != 0) revert UnexpectedPq();
            return type(uint256).max;
        }
        (bool ok, uint256 idx) = LmsVerifier.verifyHss(
            HSS_LEVELS, pqId, pqRoot, LMS_TYPE, OTS_TYPE, LMS_TYPE, OTS_TYPE, abi.encodePacked(d), sig
        );
        if (!ok) revert BadPq();
        if (idx < pqNext) revert PqIndexUsed();
        pqNext = uint64(idx + 1);
        return idx;
    }

    /// @dev The last PQ_RESERVED indices may only rotate the key (or exit), so a nearly used-up key can always
    ///      move. A rotation at a reserved index skips the timelock, so a vault with a delay can never get stuck.
    ///      Returns true when the batch is such a rotation.
    function _checkReserved(uint256 idx, Call[] calldata calls) private view returns (bool) {
        if (idx == type(uint256).max || idx < PQ_CAPACITY - PQ_RESERVED) return false;
        if (
            calls.length == 1 && calls[0].target == address(this) && calls[0].value == 0 && calls[0].data.length >= 4
                && bytes4(calls[0].data[:4]) == this.setPqKey.selector
        ) return true;
        if (!isExit(calls)) revert PqReserved();
        return false;
    }

    function _slot(bytes32 callsHash) private view returns (bytes32) {
        return keccak256(abi.encode(callsHash, epoch));
    }

    function _notBusy() private view {
        uint256 b;
        assembly ("memory-safe") {
            b := tload(0x57617264)
        }
        if (b != 0) revert Busy();
    }

    function _spend(Tank storage t, uint256 fee) private {
        if (t.perOp == 0) revert TankOff();
        if (fee > t.perOp) revert TankLimit();
        uint64 today = uint64(block.timestamp / 1 days);
        if (t.day != today) {
            t.day = today;
            t.spent = 0;
        }
        uint256 s = uint256(t.spent) + fee;
        if (s > t.perDay) revert TankLimit();
        t.spent = uint128(s);
    }
}
