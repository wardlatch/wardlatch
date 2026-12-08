// Runs only on a fork of Robinhood Chain mainnet:  FORK_URL=https://rpc.mainnet.chain.robinhood.com npx hardhat test test/fork/uniswap.fork.js
// Real Universal Router, Permit2, WETH, a real Uniswap v3 WETH/USDG pool and a real Pons (Uniswap v4) pool.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const M = {
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  weth: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  // a live Pons token (ETH pair, Uniswap v4 with the Pons hook) used as a stand-in for $WRDL
  ponsToken: "0x616a037Cc0fC9B32DC039112D9c8876045abbCd0",
  ponsHook: "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc",
};
const CALLS_T = ["tuple(address target,uint256 value,bytes data)[]"];
const abi = ethers.AbiCoder.defaultAbiCoder();
const E = (x) => ethers.parseEther(String(x));
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"];

const forked = !!(network.config.forking && network.config.forking.url);
(forked ? describe : describe.skip)("Mainnet fork: Uniswap v3 + Pons v4 through the Gate", function () {
  this.timeout(600000);
  let owner, agent, factory, gate, adapter, vault, usdg, pons, key;

  const run = async (calls) => vault.connect(owner).run(calls, "0x");
  const g = (fn, args) => ({ target: gate.target, value: 0, data: gate.interface.encodeFunctionData(fn, args) });
  const v3 = (tin, tout, fee, amountIn, minOut = 0n) =>
    adapter.encodeV3({ tokenIn: tin, tokenOut: tout, fee, amountIn, minOut });
  const v4 = (zeroForOne, amountIn, minOut = 0n) => adapter.encodeV4({ key, zeroForOne, amountIn, minOut });

  before(async () => {
    [owner, agent] = await ethers.getSigners();
    await network.provider.send("evm_mine");
    factory = await (await ethers.getContractFactory("WardFactory")).deploy(M.permit2);
    gate = await ethers.getContractAt("WardGate", await factory.gate());
    adapter = await (await ethers.getContractFactory("UniswapAdapter")).deploy(M.router, M.permit2, M.weth);
    usdg = new ethers.Contract(M.usdg, ERC20, owner);
    pons = new ethers.Contract(M.ponsToken, ERC20, owner);
    key = { currency0: ethers.ZeroAddress, currency1: M.ponsToken, fee: 0, tickSpacing: 200, hooks: M.ponsHook };
    console.log(`      fork block ${await ethers.provider.getBlockNumber()}, USDG ${await usdg.symbol()} (${await usdg.decimals()} dec), pons token ${await pons.symbol()}`);

    const salt = ethers.ZeroHash;
    const addr = await factory.predictVault(owner.address, "0x" + "00".repeat(16), ethers.ZeroHash, salt);
    await factory.createVault(owner.address, "0x" + "00".repeat(16), ethers.ZeroHash, salt);
    vault = await ethers.getContractAt("WardVault", addr);
    await owner.sendTransaction({ to: vault.target, value: E(2) });

    const until = (await time.latest()) + 86400;
    await run([
      g("setAgent", [agent.address, until]),
      g("setAdapter", [agent.address, adapter.target, true]),
      g("setMarket", [adapter.target, await adapter.marketV3(ETH, M.usdg, 500), true]),
      g("setMarket", [adapter.target, await adapter.marketV4(key), true]),
      g("setCap", [agent.address, ETH, E(1), 86400]),
      g("setCap", [agent.address, M.usdg, 10n ** 30n, 86400]),
      g("setCap", [agent.address, M.ponsToken, 10n ** 36n, 86400]),
      g("setMinRate", [ETH, M.usdg, 1]),
      g("setMinRate", [M.usdg, ETH, 1]),
      g("setMinRate", [ETH, M.ponsToken, 1]),
      g("setMinRate", [M.ponsToken, ETH, 1]),
    ]);
  });

  it("v3: ETH -> USDG and back; nothing left approved", async () => {
    const u0 = await usdg.balanceOf(vault.target);
    await gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v3(ETH, M.usdg, 500, E(0.1)) }]);
    const got = (await usdg.balanceOf(vault.target)) - u0;
    console.log(`      0.1 ETH -> ${ethers.formatUnits(got, await usdg.decimals())} USDG`);
    expect(got).to.be.gt(0n);
    const e0 = await ethers.provider.getBalance(vault.target);
    await gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v3(M.usdg, ETH, 500, got / 2n) }]);
    const back = (await ethers.provider.getBalance(vault.target)) - e0;
    console.log(`      half back -> ${ethers.formatEther(back)} ETH`);
    expect(back).to.be.gt(0n);
    expect(await usdg.allowance(vault.target, M.permit2)).to.equal(0n);
  });

  it("v3: a price floor above the market reverts the whole batch", async () => {
    // demand 1e12 USDG units per ETH wei-equivalent: impossible
    await run([g("setMinRate", [ETH, M.usdg, 10n ** 60n])]);
    await expect(gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v3(ETH, M.usdg, 500, E(0.01)) }]))
      .to.be.revertedWithCustomError(gate, "BelowMinRate");
    await run([g("setMinRate", [ETH, M.usdg, 1])]);
  });

  it("v4 (Pons pool): ETH -> token and token -> ETH", async () => {
    const t0 = await pons.balanceOf(vault.target);
    await gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v4(true, E(0.01)) }]);
    const got = (await pons.balanceOf(vault.target)) - t0;
    console.log(`      0.01 ETH -> ${ethers.formatEther(got)} ${await pons.symbol()}`);
    expect(got).to.be.gt(0n);
    const e0 = await ethers.provider.getBalance(vault.target);
    await gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v4(false, got / 2n) }]);
    const back = (await ethers.provider.getBalance(vault.target)) - e0;
    console.log(`      half back -> ${ethers.formatEther(back)} ETH`);
    expect(back).to.be.gt(0n);
    expect(await pons.allowance(vault.target, M.permit2)).to.equal(0n);
  });

  it("the ETH cap stops the agent", async () => {
    await expect(gate.connect(agent).execute(vault.target, [{ adapter: adapter.target, data: await v3(ETH, M.usdg, 500, E(1)) }]))
      .to.be.revertedWithCustomError(gate, "CapExceeded");
  });

  it("buyback burner turns a fee token into ETH through v3", async () => {
    const b = await (await ethers.getContractFactory("WardBuybackBurner")).deploy(M.ponsToken, key, M.router, M.permit2, M.weth, owner.address);
    // give the burner some USDG from the vault (owner command)
    const amt = (await usdg.balanceOf(vault.target)) / 2n;
    const iface = new ethers.Interface(["function transfer(address,uint256)"]);
    await run([{ target: M.usdg, value: 0, data: iface.encodeFunctionData("transfer", [b.target, amt]) }]);
    const e0 = await ethers.provider.getBalance(b.target);
    await b.swapTokenToEth(M.usdg, 500, amt, 1);
    expect((await ethers.provider.getBalance(b.target)) - e0).to.be.gt(0n);
  });

  it("buyback burner unwraps WETH fees (no swap needed)", async () => {
    const b = await (await ethers.getContractFactory("WardBuybackBurner")).deploy(M.ponsToken, key, M.router, M.permit2, M.weth, owner.address);
    const weth = new ethers.Contract(M.weth, ["function deposit() payable", "function transfer(address,uint256) returns (bool)"], owner);
    await weth.deposit({ value: E(0.01) });
    await weth.transfer(b.target, E(0.01));
    const e0 = await ethers.provider.getBalance(b.target);
    await b.swapTokenToEth(M.weth, 0, E(0.01), E(0.01));
    expect((await ethers.provider.getBalance(b.target)) - e0).to.equal(E(0.01));
  });

  it("buyback burner buys the Pons token with ETH and burns it", async () => {
    const b = await (await ethers.getContractFactory("WardBuybackBurner")).deploy(M.ponsToken, key, M.router, M.permit2, M.weth, owner.address);
    await owner.sendTransaction({ to: b.target, value: E(0.02) });
    const dead = "0x000000000000000000000000000000000000dEaD";
    const d0 = await pons.balanceOf(dead);
    await b.buyAndBurn(E(0.02), 1);
    const burned = (await pons.balanceOf(dead)) - d0;
    console.log(`      burned ${ethers.formatEther(burned)}`);
    expect(burned).to.be.gt(0n);
    expect(await b.totalBurned()).to.equal(burned);
  });
});
