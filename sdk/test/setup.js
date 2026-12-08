// Owner-side setup used by the tests: creates a fresh unlocked vault on the local mainnet fork, funds it and
// writes the Gate rules for an agent in one vault.run batch. Uses the public hardhat test keys only.
import { ethers } from "ethers";
import { ABI, ETH, gateCalls, marketV3, marketV4, minRateFromPrice } from "../src/index.js";

import { ensureChain } from "./fork.js";

// Public hardhat test accounts #0 (owner) and #1 (agent). Never use these on mainnet.
export const OWNER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public hardhat #0
export const AGENT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // public hardhat #1
export const PONS_TOKEN = "0x616a037Cc0fC9B32DC039112D9c8876045abbCd0";
export const PONS_HOOK = "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc";
export const PONS_KEY = { currency0: ethers.ZeroAddress, currency1: PONS_TOKEN, fee: 0, tickSpacing: 200, hooks: PONS_HOOK };

export { ensureChain };

export function provider(rpc) {
  const p = new ethers.JsonRpcProvider(rpc, ethers.Network.from(4663), { staticNetwork: true });
  p.pollingInterval = 200;
  return p;
}

/**
 * chain: { rpc, d } from ensureChain(). opts: { ethCap = "0.5", fund = "2", leaseSeconds = 86400 }
 * Returns { vault, owner, agent, d, run(calls), g, provider }.
 */
export async function setupVault(chain, opts = {}) {
  const d = chain.d;
  const prov = provider(chain.rpc);
  const owner = new ethers.NonceManager(new ethers.Wallet(OWNER_KEY, prov));
  const agent = new ethers.Wallet(AGENT_KEY, prov);
  const ownerAddr = await owner.getAddress();
  const factory = new ethers.Contract(d.factory, ABI.WardFactory, owner);

  const salt = ethers.hexlify(ethers.randomBytes(32));
  const pqId = "0x" + "00".repeat(16);
  const vaultAddr = await factory.predictVault(ownerAddr, pqId, ethers.ZeroHash, salt);
  await (await factory.createVault(ownerAddr, pqId, ethers.ZeroHash, salt)).wait();
  const vault = new ethers.Contract(vaultAddr, ABI.WardVault, owner);
  await (await owner.sendTransaction({ to: vaultAddr, value: ethers.parseEther(opts.fund ?? "2") })).wait();

  const run = async (calls) => (await vault.run(calls.map((c) => [c.target, c.value, c.data]), "0x")).wait();
  const g = gateCalls(d.gate);
  const now = (await prov.getBlock("latest")).timestamp;
  const A = agent.address;
  const usdg = d.external.usdg;
  await run([
    g.setAgent(A, now + (opts.leaseSeconds ?? 86400)),
    g.setAdapter(A, d.uniswapAdapter, true),
    g.setMarket(d.uniswapAdapter, marketV3(ETH, usdg, 500, d.external.weth), true),
    g.setMarket(d.uniswapAdapter, marketV4(PONS_KEY), true),
    g.setCap(A, ETH, ethers.parseEther(opts.ethCap ?? "0.5"), 86400),
    g.setCap(A, usdg, 10_000n * 10n ** 6n, 86400),
    g.setCap(A, PONS_TOKEN, 10n ** 36n, 86400),
    // floors: at least 100 USDG per ETH (far below market), anything for the Pons token
    g.setMinRate(ETH, usdg, minRateFromPrice("100", 18, 6)),
    g.setMinRate(usdg, ETH, minRateFromPrice("0.00001", 6, 18)),
    g.setMinRate(ETH, PONS_TOKEN, 1n),
    g.setMinRate(PONS_TOKEN, ETH, 1n),
  ]);
  return { vault: vaultAddr, vaultContract: vault, owner, agent, d, run, g, provider: prov };
}
