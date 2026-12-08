const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const hss = require("../lib/hss");

const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const CALLS_T = ["tuple(address target,uint256 value,bytes data)[]"];
const abi = ethers.AbiCoder.defaultAbiCoder();
const callsHash = (calls) => ethers.keccak256(abi.encode(CALLS_T, [calls]));
const E = (x) => ethers.parseEther(String(x));

// one shared HSS key (tree building takes a couple of seconds)
const KEY = hss.fromSeed(new Uint8Array(32).fill(11), new Uint8Array(16).fill(5));

async function deployAll() {
  const [deployer, owner, agent, stranger, relayer, exitAddr, research] = await ethers.getSigners();
  const factory = await (await ethers.getContractFactory("WardFactory")).deploy("0x000000000022D473030F116dDEE9F6B43aC78BA3");
  const gate = await ethers.getContractAt("WardGate", await factory.gate());
  const T = await ethers.getContractFactory("MockERC20");
  const usd = await T.deploy("USD", "USD");
  const tok = await T.deploy("TOK", "TOK");
  const dex = await (await ethers.getContractFactory("MockDex")).deploy();
  const adapter = await (await ethers.getContractFactory("MockDexAdapter")).deploy(await dex.getAddress());
  await usd.mint(await dex.getAddress(), E(1_000_000));
  await tok.mint(await dex.getAddress(), E(1_000_000));
  await deployer.sendTransaction({ to: await dex.getAddress(), value: E(100) });
  return { deployer, owner, agent, stranger, relayer, exitAddr, research, factory, gate, usd, tok, dex, adapter };
}

async function newVault(ctx, { locked = false } = {}) {
  const id = locked ? hss.hex(KEY.id) : "0x" + "00".repeat(16);
  const root = locked ? hss.hex(KEY.root) : ethers.ZeroHash;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const predicted = await ctx.factory.predictVault(ctx.owner.address, id, root, salt);
  await ctx.factory.createVault(ctx.owner.address, id, root, salt);
  const vault = await ethers.getContractAt("WardVault", predicted);
  return vault;
}

async function pqFor(vault, kind, payload, { index } = {}) {
  if (!(await vault.pqLocked())) return "0x";
  const d = await vault.digest(kind, await vault.nonce(), payload);
  const i = index ?? Number(await vault.pqNext());
  return hss.hex(KEY.sign(i, hss.fromHex(d)));
}

async function run(vault, owner, calls, opts = {}) {
  const pq = opts.pq ?? (await pqFor(vault, 1, callsHash(calls), opts));
  return vault.connect(owner).run(calls, pq, { value: opts.value || 0 });
}

const gateCall = (gate, fn, args) => ({ target: gate.target, value: 0, data: gate.interface.encodeFunctionData(fn, args) });
const selfCall = (vault, fn, args) => ({ target: vault.target, value: 0, data: vault.interface.encodeFunctionData(fn, args) });

async function agentSetup(ctx, vault, { capUsd = E(1000), rate = E(1) * 10n ** 18n } = {}) {
  const { gate, adapter, usd, tok, agent } = ctx;
  const market = await adapter.market(usd.target, tok.target);
  const until = (await time.latest()) + 7 * 86400;
  await run(vault, ctx.owner, [
    gateCall(gate, "setAgent", [agent.address, until]),
    gateCall(gate, "setAdapter", [agent.address, adapter.target, true]),
    gateCall(gate, "setMarket", [adapter.target, market, true]),
    gateCall(gate, "setCap", [agent.address, usd.target, capUsd, 86400]),
    gateCall(gate, "setMinRate", [usd.target, tok.target, rate]), // >= 1 TOK per USD
  ]);
}
const swapData = (mode, tin, tout, amt, minOut = 0n, to = ethers.ZeroAddress) =>
  abi.encode(["uint8", "address", "address", "uint256", "uint256", "address"], [mode, tin, tout, amt, minOut, to]);

describe("Wardlatch vault + Gate", function () {
  this.timeout(300000);
  let ctx;
  before(async () => {
    KEY.build();
  });
  beforeEach(async () => {
    ctx = await deployAll();
  });

  describe("factory and owner commands", () => {
    it("creates a vault at the predicted address, runs owner batches, refuses others", async () => {
      const vault = await newVault(ctx);
      expect(await ctx.factory.isVault(vault.target)).to.equal(true);
      expect(await vault.owner()).to.equal(ctx.owner.address);
      await ctx.owner.sendTransaction({ to: vault.target, value: E(2) });
      const to = ctx.stranger.address;
      const before = await ethers.provider.getBalance(to);
      await run(vault, ctx.owner, [{ target: to, value: E(1), data: "0x" }]);
      expect(await ethers.provider.getBalance(to)).to.equal(before + E(1));
      await expect(vault.connect(ctx.stranger).run([], "0x")).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(ctx.stranger).gateExec([])).to.be.revertedWithCustomError(vault, "NotGate");
      await expect(vault.connect(ctx.owner).setOwner(ctx.stranger.address)).to.be.revertedWithCustomError(vault, "NotSelf");
      const impl = await ethers.getContractAt("WardVault", await ctx.factory.implementation());
      await expect(impl.initialize(ctx.owner.address, "0x" + "00".repeat(16), ethers.ZeroHash)).to.be.revertedWithCustomError(impl, "AlreadyInitialized");
      await expect(vault.initialize(ctx.stranger.address, "0x" + "00".repeat(16), ethers.ZeroHash)).to.be.revertedWithCustomError(vault, "AlreadyInitialized");
    });

    it("bubbles a failing call and keeps nothing", async () => {
      const vault = await newVault(ctx);
      await expect(run(vault, ctx.owner, [{ target: ctx.stranger.address, value: E(1), data: "0x" }])).to.be.revertedWithCustomError(vault, "CallFailed");
    });
  });

  describe("post-quantum lock", () => {
    it("needs a valid HSS signature on every owner command; a stolen wallet key alone fails", async () => {
      const vault = await newVault(ctx, { locked: true });
      expect(await vault.pqLocked()).to.equal(true);
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      const calls = [{ target: ctx.stranger.address, value: E(0.5), data: "0x" }];
      // "attacker" holding only the ECDSA key
      await expect(vault.connect(ctx.owner).run(calls, "0x")).to.be.revertedWithCustomError(vault, "BadPq");
      // a signature for different calls does not work
      const other = await pqFor(vault, 1, callsHash([]));
      await expect(vault.connect(ctx.owner).run(calls, other)).to.be.revertedWithCustomError(vault, "BadPq");
      // the real owner
      await run(vault, ctx.owner, calls);
      expect(await vault.pqNext()).to.equal(1);
    });

    it("never accepts an index twice and lets indices skip forward", async () => {
      const vault = await newVault(ctx, { locked: true });
      await run(vault, ctx.owner, [], { index: 5 });
      expect(await vault.pqNext()).to.equal(6);
      await expect(run(vault, ctx.owner, [], { index: 3 })).to.be.revertedWithCustomError(vault, "PqIndexUsed");
      await expect(run(vault, ctx.owner, [], { index: 5 })).to.be.revertedWithCustomError(vault, "PqIndexUsed");
      await run(vault, ctx.owner, [], { index: 6 });
    });

    it("keeps the last 1,024 indices for key rotation only", async () => {
      const vault = await newVault(ctx, { locked: true });
      const reserved = 2 ** 20 - 1024;
      await expect(run(vault, ctx.owner, [], { index: reserved })).to.be.revertedWithCustomError(vault, "PqReserved");
      const k2 = hss.fromSeed(new Uint8Array(32).fill(12), new Uint8Array(16).fill(6));
      const rot = [selfCall(vault, "setPqKey", [hss.hex(k2.id), hss.hex(k2.root)])];
      await run(vault, ctx.owner, rot, { index: reserved });
      expect(await vault.pqRoot()).to.equal(hss.hex(k2.root));
      expect(await vault.pqNext()).to.equal(0);
      // an old key can never be set again
      const back = [selfCall(vault, "setPqKey", [hss.hex(KEY.id), hss.hex(KEY.root)])];
      const d = await vault.digest(1, await vault.nonce(), callsHash(back));
      await expect(vault.connect(ctx.owner).run(back, hss.hex(k2.sign(0, hss.fromHex(d))))).to.be.revertedWithCustomError(vault, "CallFailed");
    });

    it("a vault with a timelock can still rotate (and exit) at the reserved indices", async () => {
      const vault = await newVault(ctx, { locked: true });
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      await run(vault, ctx.owner, [selfCall(vault, "setExitTo", [ctx.exitAddr.address]), selfCall(vault, "setDelay", [86400])]);
      const reserved = 2 ** 20 - 1024;
      // ordinary batch at a reserved index: refused
      const send = [{ target: ctx.stranger.address, value: E(0.1), data: "0x" }];
      await expect(run(vault, ctx.owner, send, { index: reserved })).to.be.revertedWithCustomError(vault, "PqReserved");
      // an exit at a reserved index: allowed, no timelock
      await run(vault, ctx.owner, [{ target: ctx.exitAddr.address, value: E(0.1), data: "0x" }], { index: reserved });
      // cancel at a reserved index: allowed
      const h = callsHash(send);
      await vault.connect(ctx.owner).cancel(h, await pqFor(vault, 3, h, { index: reserved + 1 }));
      // schedule at a reserved index: refused
      await expect(vault.connect(ctx.owner).schedule(h, await pqFor(vault, 2, h, { index: reserved + 2 }))).to.be.revertedWithCustomError(vault, "PqReserved");
      // rotation at a reserved index skips the timelock
      const k2 = hss.fromSeed(new Uint8Array(32).fill(13), new Uint8Array(16).fill(7));
      await run(vault, ctx.owner, [selfCall(vault, "setPqKey", [hss.hex(k2.id), hss.hex(k2.root)])], { index: reserved + 3 });
      expect(await vault.pqRoot()).to.equal(hss.hex(k2.root));
      expect(await vault.pqNext()).to.equal(0);
    });

    it("drops batches scheduled before an owner or key change", async () => {
      const vault = await newVault(ctx);
      await run(vault, ctx.owner, [selfCall(vault, "setDelay", [3600])]);
      const takeover = [selfCall(vault, "setOwner", [ctx.stranger.address])];
      const lock = [selfCall(vault, "setPqKey", [hss.hex(KEY.id), hss.hex(KEY.root)])];
      await vault.connect(ctx.owner).schedule(callsHash(takeover), "0x");
      await vault.connect(ctx.owner).schedule(callsHash(lock), "0x");
      expect(await vault.readyAt(callsHash(takeover))).to.be.gt(0n);
      await time.increase(3600);
      await vault.connect(ctx.owner).runScheduled(lock);
      expect(await vault.pqLocked()).to.equal(true);
      expect(await vault.readyAt(callsHash(takeover))).to.equal(0n);
      await expect(vault.connect(ctx.owner).runScheduled(takeover)).to.be.revertedWithCustomError(vault, "NotReady");
      expect(await vault.owner()).to.equal(ctx.owner.address);
    });

    it("refuses the vault, Gate or factory as the exit address", async () => {
      const vault = await newVault(ctx);
      for (const a of [vault.target, ctx.gate.target, ctx.factory.target]) {
        await expect(run(vault, ctx.owner, [selfCall(vault, "setExitTo", [a])])).to.be.revertedWithCustomError(vault, "CallFailed");
      }
    });

    it("can be turned on later and refuses a stray signature while off", async () => {
      const vault = await newVault(ctx);
      await expect(vault.connect(ctx.owner).run([], "0x01")).to.be.revertedWithCustomError(vault, "UnexpectedPq");
      await run(vault, ctx.owner, [selfCall(vault, "setPqKey", [hss.hex(KEY.id), hss.hex(KEY.root)])]);
      expect(await vault.pqLocked()).to.equal(true);
      await expect(vault.connect(ctx.owner).run([], "0x")).to.be.revertedWithCustomError(vault, "BadPq");
    });
  });

  describe("timelock and exits", () => {
    it("delays everything except exits; scheduled batches run after the delay", async () => {
      const vault = await newVault(ctx, { locked: true });
      await ctx.owner.sendTransaction({ to: vault.target, value: E(3) });
      await run(vault, ctx.owner, [selfCall(vault, "setExitTo", [ctx.exitAddr.address]), selfCall(vault, "setDelay", [86400])]);
      const send = [{ target: ctx.stranger.address, value: E(1), data: "0x" }];
      await expect(run(vault, ctx.owner, send)).to.be.revertedWithCustomError(vault, "Timelocked");
      // exit: ETH to the registered address, pause and revoke on the Gate
      const exit = [
        { target: ctx.exitAddr.address, value: E(1), data: "0x" },
        gateCall(ctx.gate, "pause", []),
        gateCall(ctx.gate, "revokeAgent", [ctx.agent.address]),
      ];
      await run(vault, ctx.owner, exit);
      expect(await ctx.gate.paused(vault.target)).to.equal(true);
      // schedule
      const h = callsHash(send);
      await vault.connect(ctx.owner).schedule(h, await pqFor(vault, 2, h));
      await expect(vault.connect(ctx.owner).runScheduled(send)).to.be.revertedWithCustomError(vault, "NotReady");
      await time.increase(86400);
      await vault.connect(ctx.owner).runScheduled(send);
      await expect(vault.connect(ctx.owner).runScheduled(send)).to.be.revertedWithCustomError(vault, "NotReady");
      // cancel
      await vault.connect(ctx.owner).schedule(h, await pqFor(vault, 2, h));
      await vault.connect(ctx.owner).cancel(h, await pqFor(vault, 3, h));
      await time.increase(86400);
      await expect(vault.connect(ctx.owner).runScheduled(send)).to.be.revertedWithCustomError(vault, "NotReady");
    });

    it("treats an ERC-20 transfer to the exit address as an exit, and to anyone else as not", async () => {
      const vault = await newVault(ctx);
      await ctx.usd.mint(vault.target, E(10));
      await run(vault, ctx.owner, [selfCall(vault, "setExitTo", [ctx.exitAddr.address]), selfCall(vault, "setDelay", [3600])]);
      const ok = [{ target: ctx.usd.target, value: 0, data: ctx.usd.interface.encodeFunctionData("transfer", [ctx.exitAddr.address, E(4)]) }];
      const bad = [{ target: ctx.usd.target, value: 0, data: ctx.usd.interface.encodeFunctionData("transfer", [ctx.stranger.address, E(4)]) }];
      expect(await vault.isExit(ok)).to.equal(true);
      expect(await vault.isExit(bad)).to.equal(false);
      await run(vault, ctx.owner, ok);
      expect(await ctx.usd.balanceOf(ctx.exitAddr.address)).to.equal(E(4));
      await expect(run(vault, ctx.owner, bad)).to.be.revertedWithCustomError(vault, "Timelocked");
    });
  });

  describe("relayed commands and tanks", () => {
    async function signRelay(vault, calls, deadline, maxFee) {
      const payload = ethers.keccak256(abi.encode(["bytes32", "uint64", "uint256"], [callsHash(calls), deadline, maxFee]));
      const d = await vault.digest(4, await vault.nonce(), payload);
      const ownerSig = await ctx.owner.signMessage(ethers.getBytes(d));
      const pq = await pqFor(vault, 4, payload);
      return { ownerSig, pq };
    }

    it("refunds the relayer from the gas tank within its limits", async () => {
      const vault = await newVault(ctx, { locked: true });
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      await run(vault, ctx.owner, [selfCall(vault, "setTank", [false, E(0.01), E(0.02)])]);
      const calls = [gateCall(ctx.gate, "setPauser", [ctx.stranger.address])];
      const deadline = (await time.latest()) + 600;
      const { ownerSig, pq } = await signRelay(vault, calls, deadline, E(0.005));
      const v0 = await ethers.provider.getBalance(vault.target);
      await vault.connect(ctx.relayer).relay(calls, deadline, E(0.005), ownerSig, pq, { gasPrice: 1_000_000_000n });
      const paid = v0 - (await ethers.provider.getBalance(vault.target));
      expect(paid).to.be.gt(0n).and.lte(E(0.005));
      expect(await ctx.gate.pauser(vault.target)).to.equal(ctx.stranger.address);
      // replay fails (nonce moved)
      await expect(vault.connect(ctx.relayer).relay(calls, deadline, E(0.005), ownerSig, pq)).to.be.revertedWithCustomError(vault, "BadOwnerSig");
    });

    it("refuses when the tank is off, a signature is wrong, or the deadline passed", async () => {
      const vault = await newVault(ctx);
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      const calls = [gateCall(ctx.gate, "pause", [])];
      let deadline = (await time.latest()) + 600;
      let s = await signRelay(vault, calls, deadline, E(0.001));
      await expect(vault.connect(ctx.relayer).relay(calls, deadline, E(0.001), s.ownerSig, s.pq, { gasPrice: 1_000_000_000n })).to.be.revertedWithCustomError(vault, "TankOff");
      const bad = await ctx.stranger.signMessage(ethers.getBytes(await vault.digest(4, await vault.nonce(), ethers.ZeroHash)));
      await expect(vault.connect(ctx.relayer).relay(calls, deadline, E(0.001), bad, "0x")).to.be.revertedWithCustomError(vault, "BadOwnerSig");
      deadline = (await time.latest()) - 1;
      s = await signRelay(vault, calls, deadline, E(0.001));
      await expect(vault.connect(ctx.relayer).relay(calls, deadline, E(0.001), s.ownerSig, s.pq)).to.be.revertedWithCustomError(vault, "Expired");
    });

    it("pays exits from the exit tank even under the timelock", async () => {
      const vault = await newVault(ctx);
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      await run(vault, ctx.owner, [
        selfCall(vault, "setTank", [true, E(0.01), E(0.01)]),
        selfCall(vault, "setExitTo", [ctx.exitAddr.address]),
        selfCall(vault, "setDelay", [86400]),
      ]);
      const calls = [{ target: ctx.exitAddr.address, value: E(0.5), data: "0x" }, gateCall(ctx.gate, "pause", [])];
      const deadline = (await time.latest()) + 600;
      const s = await signRelay(vault, calls, deadline, E(0.002));
      const e0 = await ethers.provider.getBalance(ctx.exitAddr.address);
      await vault.connect(ctx.relayer).relay(calls, deadline, E(0.002), s.ownerSig, s.pq, { gasPrice: 1_000_000_000n });
      expect(await ethers.provider.getBalance(ctx.exitAddr.address)).to.equal(e0 + E(0.5));
      expect((await vault.exitTank()).spent).to.be.gt(0n);
      // a relayed batch cannot send ETH anywhere but the exit address
      const steal = [{ target: ctx.relayer.address, value: E(0.1), data: "0x" }];
      const s2 = await signRelay(vault, steal, deadline, E(0.002));
      await expect(vault.connect(ctx.relayer).relay(steal, deadline, E(0.002), s2.ownerSig, s2.pq)).to.be.revertedWithCustomError(vault, "Timelocked");
    });
  });

  describe("relay: full sweep", () => {
    it("a relayed exit that sends all ETH out still lands", async () => {
      const vault = await newVault(ctx);
      await ctx.owner.sendTransaction({ to: vault.target, value: E(1) });
      await run(vault, ctx.owner, [selfCall(vault, "setTank", [true, E(0.01), E(0.01)]), selfCall(vault, "setExitTo", [ctx.exitAddr.address])]);
      const all = await ethers.provider.getBalance(vault.target);
      const calls = [{ target: ctx.exitAddr.address, value: all, data: "0x" }];
      const deadline = (await time.latest()) + 600;
      const payload = ethers.keccak256(abi.encode(["bytes32", "uint64", "uint256"], [callsHash(calls), deadline, E(0.002)]));
      const ownerSig = await ctx.owner.signMessage(ethers.getBytes(await vault.digest(4, await vault.nonce(), payload)));
      const e0 = await ethers.provider.getBalance(ctx.exitAddr.address);
      await vault.connect(ctx.relayer).relay(calls, deadline, E(0.002), ownerSig, "0x", { gasPrice: 1_000_000_000n });
      expect(await ethers.provider.getBalance(ctx.exitAddr.address)).to.equal(e0 + all);
      expect(await ethers.provider.getBalance(vault.target)).to.equal(0n);
    });
  });

  describe("Gate", () => {
    let vault;
    beforeEach(async () => {
      vault = await newVault(ctx);
      await ctx.usd.mint(vault.target, E(5000));
      await ctx.dex.setRate(2, 1); // 2 TOK per USD
      await agentSetup(ctx, vault);
    });

    it("lets the agent swap inside its cap and price floor; output lands in the vault", async () => {
      const { gate, agent, adapter, usd, tok } = ctx;
      await gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: swapData(0, usd.target, tok.target, E(100)) }]);
      expect(await tok.balanceOf(vault.target)).to.equal(E(200));
      const c = await gate.capOf(vault.target, agent.address, usd.target);
      expect(c.used).to.equal(E(100));
      expect(c.left).to.equal(E(900));
    });

    it("refuses over the cap, below the floor, and with no floor; resets after the period", async () => {
      const { gate, agent, adapter, usd, tok, dex } = ctx;
      const act = (amt) => [{ adapter: adapter.target, data: swapData(0, usd.target, tok.target, amt) }];
      await expect(gate.connect(agent).execute(vault.target, act(E(1001)))).to.be.revertedWithCustomError(gate, "CapExceeded");
      await gate.connect(agent).execute(vault.target, act(E(900)));
      await expect(gate.connect(agent).execute(vault.target, act(E(101)))).to.be.revertedWithCustomError(gate, "CapExceeded");
      await time.increase(86400);
      await gate.connect(agent).execute(vault.target, act(E(500)));
      await dex.setRate(1, 2); // 0.5 TOK per USD, floor is 1
      await expect(gate.connect(agent).execute(vault.target, act(E(10)))).to.be.revertedWithCustomError(gate, "BelowMinRate");
      await dex.setRate(2, 1);
      await run(vault, ctx.owner, [gateCall(gate, "setMinRate", [usd.target, tok.target, 0])]);
      await expect(gate.connect(agent).execute(vault.target, act(E(10)))).to.be.revertedWithCustomError(gate, "NoMinRate");
      await dex.setStingy(true);
      await run(vault, ctx.owner, [gateCall(gate, "setMinRate", [usd.target, tok.target, 1])]);
      await expect(gate.connect(agent).execute(vault.target, act(E(10)))).to.be.revertedWithCustomError(gate, "SwapNotSettled");
    });

    it("blocks leftover approvals, calls outside the rules and calls on the vault", async () => {
      const { gate, agent, adapter, usd, tok, stranger } = ctx;
      const go = (mode, to = ethers.ZeroAddress) => gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: swapData(mode, usd.target, tok.target, E(10), 0n, to) }]);
      await expect(go(1)).to.be.revertedWithCustomError(gate, "AllowanceLeft");
      await expect(go(2, stranger.address)).to.be.revertedWithCustomError(gate, "CallNotAllowed");
      await expect(go(3, stranger.address)).to.be.revertedWithCustomError(gate, "CallNotAllowed");
      await expect(go(4)).to.be.revertedWithCustomError(gate, "ForbiddenTarget");
      expect(await usd.balanceOf(vault.target)).to.equal(E(5000));
    });

    it("refuses unknown agents, expired leases, other adapters and markets, and a paused vault", async () => {
      const { gate, agent, adapter, usd, tok, stranger } = ctx;
      const act = [{ adapter: adapter.target, data: swapData(0, usd.target, tok.target, E(10)) }];
      await expect(gate.connect(stranger).execute(vault.target, act)).to.be.revertedWithCustomError(gate, "NotAgent");
      await expect(gate.connect(agent).execute(vault.target, [{ adapter: stranger.address, data: "0x" }])).to.be.revertedWithCustomError(gate, "AdapterNotAllowed");
      await expect(gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: swapData(0, tok.target, usd.target, E(1)) }])).to.be.revertedWithCustomError(gate, "MarketNotAllowed");
      // pauser stops it; only the vault restarts
      await run(vault, ctx.owner, [gateCall(gate, "setPauser", [stranger.address])]);
      await gate.connect(stranger).pauseFor(vault.target);
      await expect(gate.connect(agent).execute(vault.target, act)).to.be.revertedWithCustomError(gate, "VaultPaused");
      await expect(gate.connect(agent).pauseFor(vault.target)).to.be.revertedWithCustomError(gate, "NotPauser");
      await run(vault, ctx.owner, [gateCall(gate, "unpause", [])]);
      await gate.connect(agent).execute(vault.target, act);
      await time.increase(7 * 86400 + 1);
      await expect(gate.connect(agent).execute(vault.target, act)).to.be.revertedWithCustomError(gate, "NotAgent");
      // only vaults can write settings
      await expect(gate.connect(stranger).setAgent(stranger.address, 9999999999)).to.be.revertedWithCustomError(gate, "NotVault");
    });

    it("requires a cap for every token that leaves (ETH too)", async () => {
      const { gate, agent, adapter, tok, owner } = ctx;
      await owner.sendTransaction({ to: vault.target, value: E(2) });
      const m = await adapter.market(ETH, tok.target);
      await run(vault, owner, [gateCall(gate, "setMarket", [adapter.target, m, true]), gateCall(gate, "setMinRate", [ETH, tok.target, 1])]);
      const act = [{ adapter: adapter.target, data: swapData(0, ETH, tok.target, E(1)) }];
      await expect(gate.connect(agent).execute(vault.target, act)).to.be.revertedWithCustomError(gate, "NoCap");
      await run(vault, owner, [gateCall(gate, "setCap", [agent.address, ETH, E(1), 86400])]);
      await gate.connect(agent).execute(vault.target, act);
      expect(await tok.balanceOf(vault.target)).to.equal(E(2));
    });

    it("runs a DCA module on schedule for any keeper, with the module's own limits", async () => {
      const { gate, adapter, usd, tok, stranger, owner } = ctx;
      const dca = await (await ethers.getContractFactory("DcaModule")).deploy();
      const now = await time.latest();
      const state = abi.encode(["tuple(address adapter,bytes data,uint64 interval,uint64 nextAt,uint32 runsLeft)"], [[adapter.target, swapData(0, usd.target, tok.target, E(50)), 3600, now, 2]]);
      await run(vault, owner, [
        gateCall(gate, "setModule", [dca.target, true, state]),
        gateCall(gate, "setAdapter", [dca.target, adapter.target, true]),
        gateCall(gate, "setCap", [dca.target, usd.target, E(100), 86400]),
      ]);
      await gate.connect(stranger).trigger(vault.target, dca.target);
      expect(await tok.balanceOf(vault.target)).to.equal(E(100));
      await expect(gate.connect(stranger).trigger(vault.target, dca.target)).to.be.revertedWithCustomError(dca, "NotDue");
      await time.increase(3600);
      await gate.connect(stranger).trigger(vault.target, dca.target);
      await time.increase(3600);
      await expect(gate.connect(stranger).trigger(vault.target, dca.target)).to.be.revertedWithCustomError(dca, "Finished");
      await expect(gate.connect(stranger).trigger(vault.target, stranger.address)).to.be.revertedWithCustomError(gate, "NotModule");
    });
  });

  describe("deposit router and fee splitter", () => {
    it("takes 0.1%, respects caps, only feeds real vaults, and raises fees only after notice", async () => {
      const { factory, owner, stranger, deployer, research, usd } = ctx;
      const splitter = await (await ethers.getContractFactory("WardFeeSplitter")).deploy(research.address, deployer.address);
      const router = await (await ethers.getContractFactory("WardDepositRouter")).deploy(factory.target, splitter.target, 10, deployer.address);
      const vault = await newVault(ctx);
      await expect(router.connect(owner).depositETH(vault.target, { value: E(1) })).to.be.revertedWithCustomError(router, "NotAccepted");
      await router.setCap(ETH, E(5));
      await router.connect(owner).depositETH(vault.target, { value: E(1) });
      expect(await ethers.provider.getBalance(vault.target)).to.equal(E(0.999));
      expect(await ethers.provider.getBalance(splitter.target)).to.equal(E(0.001));
      await expect(router.connect(owner).depositETH(vault.target, { value: E(4.5) })).to.be.revertedWithCustomError(router, "CapReached");
      await expect(router.connect(owner).depositETH(stranger.address, { value: E(1) })).to.be.revertedWithCustomError(router, "NotVault");
      // token deposit
      await router.setCap(usd.target, E(1000));
      await usd.mint(owner.address, E(100));
      await usd.connect(owner).approve(router.target, E(100));
      await router.connect(owner).deposit(vault.target, usd.target, E(100));
      expect(await usd.balanceOf(vault.target)).to.equal(E(99.9));
      // fee changes
      await expect(router.setFee(51)).to.be.revertedWithCustomError(router, "FeeTooHigh");
      await router.setFee(50);
      expect(await router.feeBps()).to.equal(10);
      await expect(router.applyFee()).to.be.revertedWithCustomError(router, "NotYet");
      await time.increase(7 * 86400);
      await router.connect(stranger).applyFee();
      expect(await router.feeBps()).to.equal(50);
      await router.setFee(5);
      expect(await router.feeBps()).to.equal(5);
      await expect(router.connect(stranger).setCap(ETH, 1)).to.be.revertedWithCustomError(router, "OwnableUnauthorizedAccount");
      // splitter: nothing moves before the burner exists, then 70/30
      await splitter.distribute(ETH);
      expect(await ethers.provider.getBalance(splitter.target)).to.equal(E(0.001));
      const burner = await (await ethers.getContractFactory("Receiver")).deploy();
      await expect(splitter.connect(stranger).setBurner(burner.target)).to.be.revertedWith("once");
      await splitter.setBurner(burner.target);
      await expect(splitter.setBurner(stranger.address)).to.be.revertedWith("once");
      const r0 = await ethers.provider.getBalance(research.address);
      await splitter.connect(stranger).distribute(ETH);
      expect(await ethers.provider.getBalance(burner.target)).to.equal(E(0.0007));
      expect(await ethers.provider.getBalance(research.address)).to.equal(r0 + E(0.0003));
    });
  });
});
