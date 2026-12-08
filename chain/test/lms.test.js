const { expect } = require("chai");
const { ethers } = require("hardhat");
const hss = require("../lib/hss");
const V = require("./rfc8554-vectors.json");

const H = hss.fromHex;
const parsePub = (pubHex) => {
  const p = H(pubHex);
  const r = (o) => (p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3];
  return { levels: r(0), lms: r(4), ots: r(8), I: hss.hex(p.slice(12, 28)), root: hss.hex(p.slice(28, 60)) };
};

describe("LmsVerifier (RFC 8554)", function () {
  let h;
  before(async () => {
    h = await (await ethers.getContractFactory("LmsHarness")).deploy();
  });

  for (const [tc, expected] of [["tc1", 170], ["tc2", 100]]) {
    it(`accepts RFC 8554 ${tc} and returns its index`, async () => {
      const k = parsePub(V[tc].pub);
      const [ok, idx] = await h.verifyHss(k.levels, k.I, k.root, k.lms, k.ots, "0x" + V[tc].msg, "0x" + V[tc].sig);
      expect(ok).to.equal(true);
      expect(idx).to.equal(expected);
    });
  }

  it("rejects a changed message, a changed signature and a wrong key", async () => {
    const k = parsePub(V.tc2.pub);
    const msg = H(V.tc2.msg); msg[3] ^= 1;
    expect((await h.verifyHss(k.levels, k.I, k.root, k.lms, k.ots, hss.hex(msg), "0x" + V.tc2.sig))[0]).to.equal(false);
    const sig = H(V.tc2.sig); sig[200] ^= 0x10;
    expect((await h.verifyHss(k.levels, k.I, k.root, k.lms, k.ots, "0x" + V.tc2.msg, hss.hex(sig)))[0]).to.equal(false);
    expect((await h.verifyHss(k.levels, k.I, ethers.ZeroHash, k.lms, k.ots, "0x" + V.tc2.msg, "0x" + V.tc2.sig))[0]).to.equal(false);
    expect((await h.verifyHss(1, k.I, k.root, k.lms, k.ots, "0x" + V.tc2.msg, "0x" + V.tc2.sig))[0]).to.equal(false);
    const short = H(V.tc2.sig).slice(0, 3000);
    expect((await h.verifyHss(k.levels, k.I, k.root, k.lms, k.ots, "0x" + V.tc2.msg, hss.hex(short)))[0]).to.equal(false);
  });

  it("verifies Wardlatch keys (H10/H10, W4) at several indices and reports the gas", async function () {
    this.timeout(120000);
    const key = hss.fromSeed(new Uint8Array(32).fill(7), new Uint8Array(16).fill(3));
    const msg = H(ethers.keccak256("0x1234").slice(2));
    for (const index of [0, 1, 1023, 1024, 2047]) {
      const sig = key.sign(index, msg);
      expect(sig.length).to.equal(5076);
      const [ok, idx] = await h.verifyHss(2, hss.hex(key.id), hss.hex(key.root), 6, 3, hss.hex(msg), hss.hex(sig));
      expect(ok).to.equal(true);
      expect(idx).to.equal(index);
    }
    const sig = key.sign(5, msg);
    const gas = await h.verifyHssGas.estimateGas(2, hss.hex(key.id), hss.hex(key.root), 6, 3, hss.hex(msg), hss.hex(sig));
    console.log(`      HSS verify (incl. 5,076 B calldata): ${gas} gas`);
  });
});
