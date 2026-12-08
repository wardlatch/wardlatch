// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title LmsVerifier
/// @notice Verifies HSS / LMS hash-based signatures (RFC 8554, NIST SP 800-208), SHA-256 with n = m = 32.
///         Every hash goes through the SHA-256 precompile (0x02).
/// @dev    Supported: LMS types 5..9 (H5..H25) and LM-OTS types 1..4 (W1, W2, W4, W8).
library LmsVerifier {
    uint256 private constant D_PBLC = 0x8080;
    uint256 private constant D_MESG = 0x8181;
    uint256 private constant D_LEAF = 0x8282;
    uint256 private constant D_INTR = 0x8383;
    uint256 private constant LMS_PUB_LEN = 56; // type(4) otstype(4) I(16) T1(32)

    function otsParams(uint256 otsType) internal pure returns (uint256 w, uint256 p, uint256 ls) {
        if (otsType == 1) return (1, 265, 7);
        if (otsType == 2) return (2, 133, 6);
        if (otsType == 3) return (4, 67, 4);
        if (otsType == 4) return (8, 34, 0);
        return (0, 0, 0);
    }

    function lmsHeight(uint256 lmsType) internal pure returns (uint256) {
        if (lmsType >= 5 && lmsType <= 9) return 5 * (lmsType - 4);
        return 0;
    }

    function lmsSigLen(uint256 lmsType, uint256 otsType) internal pure returns (uint256) {
        (, uint256 p,) = otsParams(otsType);
        return 4 + (4 + 32 + 32 * p) + 4 + 32 * lmsHeight(lmsType);
    }

    function _u32(bytes calldata b, uint256 off) private pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := shr(224, calldataload(add(b.offset, off)))
        }
    }

    /// @notice Verify an HSS signature.
    /// @param levels     number of levels L in the public key
    /// @param I          top-level LMS identifier
    /// @param root       top-level LMS root T[1]
    /// @param lmsType    top-level LMS type
    /// @param otsType    top-level LM-OTS type
    /// @param childLms   required LMS type for every lower level (0 = any supported)
    /// @param childOts   required LM-OTS type for every lower level (0 = any supported)
    /// @return ok    true if the signature is valid
    /// @return index the global leaf index (q_0 || q_1 || ... ), increasing with every signature
    function verifyHss(
        uint256 levels,
        bytes16 I,
        bytes32 root,
        uint256 lmsType,
        uint256 otsType,
        uint256 childLms,
        uint256 childOts,
        bytes memory message,
        bytes calldata sig
    ) internal view returns (bool ok, uint256 index) {
        if (levels == 0 || levels > 8 || sig.length < 4) return (false, 0);
        uint256 nspk = _u32(sig, 0);
        if (nspk + 1 != levels) return (false, 0);
        uint256 off = 4;
        for (uint256 i = 0; i < nspk; i++) {
            uint256 len = lmsSigLen(lmsType, otsType);
            if (lmsHeight(lmsType) == 0 || off + len + LMS_PUB_LEN > sig.length) return (false, 0);
            bytes calldata s = sig[off:off + len];
            off += len;
            bytes calldata pub = sig[off:off + LMS_PUB_LEN];
            off += LMS_PUB_LEN;
            (bool good, uint256 q) = verifyLms(I, root, lmsType, otsType, bytes(pub), s);
            if (!good) return (false, 0);
            index = (index << lmsHeight(lmsType)) | q;
            // next level key
            lmsType = _u32(pub, 0);
            otsType = _u32(pub, 4);
            if (childLms != 0 && lmsType != childLms) return (false, 0);
            if (childOts != 0 && otsType != childOts) return (false, 0);
            I = bytes16(pub[8:24]);
            root = bytes32(pub[24:56]);
        }
        uint256 last = lmsSigLen(lmsType, otsType);
        if (lmsHeight(lmsType) == 0 || off + last != sig.length) return (false, 0);
        (bool fin, uint256 qq) = verifyLms(I, root, lmsType, otsType, message, sig[off:]);
        if (!fin) return (false, 0);
        index = (index << lmsHeight(lmsType)) | qq;
        return (true, index);
    }

    /// @notice Verify one LMS signature against (I, root).
    function verifyLms(
        bytes16 I,
        bytes32 root,
        uint256 lmsType,
        uint256 otsType,
        bytes memory message,
        bytes calldata sig
    ) internal view returns (bool, uint256) {
        uint256 h = lmsHeight(lmsType);
        (uint256 w, uint256 p,) = otsParams(otsType);
        if (h == 0 || w == 0) return (false, 0);
        uint256 otsLen = 4 + 32 + 32 * p;
        if (sig.length != 4 + otsLen + 4 + 32 * h) return (false, 0);
        uint256 q = _u32(sig, 0);
        if (q >= (1 << h)) return (false, 0);
        if (_u32(sig, 4) != otsType) return (false, 0);
        if (_u32(sig, 4 + otsLen) != lmsType) return (false, 0);

        bytes32 kc = _otsCandidate(I, q, otsType, message, sig[4:4 + otsLen]);

        uint256 node = (1 << h) + q;
        bytes32 tmp = sha256(abi.encodePacked(I, uint32(node), uint16(D_LEAF), kc));
        uint256 pathOff = 4 + otsLen + 4;
        for (uint256 i = 0; i < h; i++) {
            bytes32 sib = bytes32(sig[pathOff + 32 * i:pathOff + 32 * i + 32]);
            if (node & 1 == 1) {
                tmp = sha256(abi.encodePacked(I, uint32(node >> 1), uint16(D_INTR), sib, tmp));
            } else {
                tmp = sha256(abi.encodePacked(I, uint32(node >> 1), uint16(D_INTR), tmp, sib));
            }
            node >>= 1;
        }
        return (tmp == root, q);
    }

    /// @dev Algorithm 4b of RFC 8554: compute the candidate LM-OTS public key Kc.
    function _otsCandidate(bytes16 I, uint256 q, uint256 otsType, bytes memory message, bytes calldata ots)
        private
        view
        returns (bytes32 kc)
    {
        (uint256 w, uint256 p, uint256 ls) = otsParams(otsType);
        bytes32 Q = sha256(abi.encodePacked(I, uint32(q), uint16(D_MESG), ots[4:36], message));
        uint256 mask = (1 << w) - 1;
        uint256 n8w = 256 / w;
        // checksum over the coefficients of Q
        uint256 sum;
        for (uint256 i = 0; i < n8w; i++) {
            sum += mask - _coef(Q, 0, i, w);
        }
        uint256 cks = (sum << ls) & 0xffff;

        // buf: I(16) q(4) i(2) j(1) tmp(32) = 55 bytes; kbuf: I(16) q(4) D_PBLC(2) z[0..p-1]
        bytes memory buf = new bytes(55);
        bytes memory kbuf = new bytes(22 + 32 * p);
        assembly ("memory-safe") {
            let head := or(I, shl(96, and(q, 0xffffffff)))
            mstore(add(buf, 32), head)
            mstore(add(kbuf, 32), or(head, shl(80, D_PBLC)))
        }
        uint256 yOff;
        assembly ("memory-safe") {
            yOff := add(ots.offset, 36)
        }
        for (uint256 i = 0; i < p; i++) {
            uint256 a = i < n8w ? _coef(Q, 0, i, w) : _coef(bytes32(cks << 240), 0, i - n8w, w);
            bool okCall = true;
            assembly ("memory-safe") {
                let b := add(buf, 32)
                // u16 i at bytes 20..21 (keep bytes 0..19 and 22..)
                mstore8(add(b, 20), shr(8, i))
                mstore8(add(b, 21), and(i, 0xff))
                calldatacopy(add(b, 23), add(yOff, mul(i, 32)), 32)
                for { let j := a } lt(j, mask) { j := add(j, 1) } {
                    mstore8(add(b, 22), j)
                    if iszero(staticcall(gas(), 0x02, b, 55, add(b, 23), 32)) { okCall := 0 }
                }
                mstore(add(add(kbuf, 32), add(22, mul(i, 32))), mload(add(b, 23)))
            }
            require(okCall, "sha256");
        }
        kc = sha256(kbuf);
    }

    /// @dev coef(S, i, w) from RFC 8554 section 3.1.3, S given as a 32-byte word.
    function _coef(bytes32 s, uint256, uint256 i, uint256 w) private pure returns (uint256) {
        uint256 bitPos = i * w; // from the most significant bit
        return (uint256(s) >> (256 - bitPos - w)) & ((1 << w) - 1);
    }
}
