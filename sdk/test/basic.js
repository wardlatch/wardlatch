// SDK test against the local mainnet fork (http://127.0.0.1:8575, chain id 4663).
//   node test/basic.js
import assert from "node:assert/strict";
import { ethers } from "ethers";
import {
  createClient,
  ABI,
  ETH,
  marketV3,
  marketV4,
  encodeV3Swap,
  encodeV4Swap,
  encodeDcaState,
  minRateFromPrice,
  priceFromMinRate,
  missingMessages,
  decodeError,
  errorInterface,
} from "../src/index.js";
import { setupVault, ensureChain, AGENT_KEY, PONS_TOKEN, PONS_KEY } from "./setup.js";

let passed = 0;
const step = async (name, fn) => {
  const t0 = Date.now();
  await fn();
  passed++;
  console.log(`  ok  ${name} (${Date.now() - t0} ms)`);
};

const chain = await ensureChain();
const RPC = chain.rpc;
console.log("SDK basic test on", RPC);
const S = await setupVault(chain, { ethCap: "0.5" });
const d = S.d;
console.log("  vault", S.vault, "agent", S.agent.address);

const lw = createClient({
  rpcUrl: RPC,
  gate: d.gate,
  adapter: d.uniswapAdapter,
  dcaModule: d.dcaModule,
  vault: S.vault,
  signer: AGENT_KEY,
  weth: d.external.weth,
  usdg: d.external.usdg,
  ponsFactory: d.external.ponsFactory,
  fromBlock: d.startBlock,
});
const adapter = new ethers.Contract(d.uniswapAdapter, ABI.UniswapAdapter, lw.provider);

await step("every Wardlatch custom error has a sentence", async () => {
  assert.deepEqual(missingMessages(), []);
  const data = errorInterface.encodeErrorResult("CapExceeded", [ETH, 10n ** 18n, 5n * 10n ** 17n]);
  const m = decodeError(data).message;
  assert.match(m, /cap/i);
  assert.match(m, /1\.0 ETH/);
  const nested = errorInterface.encodeErrorResult("CallFailed", [0, errorInterface.encodeErrorResult("V3TooLittleReceived", [])]);
  assert.match(decodeError(nested).message, /less than the requested minOut/);
});

await step("local encoders match the on-chain adapter", async () => {
  const usdg = d.external.usdg;
  assert.equal(marketV3(ETH, usdg, 500, d.external.weth), await adapter.marketV3(ETH, usdg, 500));
  assert.equal(marketV3(usdg, d.external.weth, 100, d.external.weth), await adapter.marketV3(usdg, ETH, 100));
  assert.equal(marketV4(PONS_KEY), await adapter.marketV4(PONS_KEY));
  const p3 = { tokenIn: ETH, tokenOut: usdg, fee: 500, amountIn: 123n, minOut: 7n };
  assert.equal(encodeV3Swap(p3), await adapter.encodeV3(p3));
  const p4 = { key: PONS_KEY, zeroForOne: true, amountIn: 99n, minOut: 1n };
  assert.equal(encodeV4Swap(p4), await adapter.encodeV4(p4));
});

await step("ponsPoolKey reads the Pons factory", async () => {
  const k = await lw.ponsPoolKey(PONS_TOKEN);
  assert.equal(k.currency0, ethers.ZeroAddress);
  assert.equal(k.currency1.toLowerCase(), PONS_TOKEN.toLowerCase());
  assert.equal(k.fee, 0);
  assert.equal(k.tickSpacing, 200);
  assert.equal(k.hooks.toLowerCase(), PONS_KEY.hooks.toLowerCase());
});

await step("minRateFromPrice round-trips", async () => {
  const r = minRateFromPrice("2500.5", 18, 6);
  assert.equal(priceFromMinRate(r, 18, 6), "2500.5");
  assert.equal(minRateFromPrice("1", 18, 18), 10n ** 36n);
});

await step("permissions / vaultStatus / balances", async () => {
  const p = await lw.permissions(undefined, { tokens: ["ETH", "USDG", PONS_TOKEN], markets: [{ pons: PONS_TOKEN }] });
  assert.equal(p.active, true);
  assert.equal(p.lease.expired, false);
  assert.equal(p.adapter.allowed, true);
  assert.ok(p.markets.some((m) => m.market === "v3 ETH/USDG fee 500"));
  assert.ok(p.markets.some((m) => m.market.startsWith("Pons")));
  const ethCap = p.caps.find((c) => c.symbol === "ETH");
  assert.equal(ethCap.limit, "0.5");
  assert.ok(p.minRates.some((r) => r.tokenIn === "ETH" && r.tokenOut === "USDG" && /100\.0? USDG/.test(r.floor)));
  const v = await lw.vaultStatus();
  assert.equal(v.owner, await S.owner.getAddress());
  assert.equal(v.paused, false);
  assert.equal(v.pqLocked, false);
  assert.equal(v.balances.ETH.formatted, "2.0");
  const b = await lw.balances(["ETH", PONS_TOKEN]);
  assert.ok(b.ETH.raw > 0n);
});

await step("simulate refuses: over cap, unknown pool, no floor, not an agent", async () => {
  const over = await lw.buildV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.6" });
  let r = await lw.simulate([over.action], { swap: over.swap });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "CapExceeded");
  assert.match(r.message, /0\.6 ETH.*0\.5 ETH/);

  const pool = await lw.buildV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 3000, amountIn: "0.01" });
  r = await lw.simulate([pool.action]);
  assert.equal(r.reason, "MarketNotAllowed");

  const stranger = ethers.Wallet.createRandom().address;
  const ok = await lw.buildV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.01" });
  r = await lw.simulate([ok.action], { from: stranger });
  assert.equal(r.reason, "NotAgent");

  // floor above market -> BelowMinRate with amounts in token units
  await S.run([S.g.setMinRate(ETH, d.external.usdg, minRateFromPrice("10000000", 18, 6))]);
  r = await lw.simulate([ok.action], { swap: ok.swap });
  assert.equal(r.reason, "BelowMinRate");
  assert.match(r.message, /USDG/);
  await S.run([S.g.setMinRate(ETH, d.external.usdg, minRateFromPrice("100", 18, 6))]);

  r = await lw.simulate([ok.action]);
  assert.equal(r.ok, true);
});

await step("swapV3 ETH -> USDG and USDG -> ETH (ERC-20 path)", async () => {
  const a = await lw.swapV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.1" });
  assert.equal(a.runs.length, 1);
  assert.equal(a.runs[0].spentIn, ethers.parseEther("0.1"));
  assert.ok(a.runs[0].gotOut > 0n);
  console.log(`      ${a.runs[0].spent} -> ${a.runs[0].received}  tx ${a.hash}`);
  const back = await lw.swapV3({ tokenIn: "USDG", tokenOut: "ETH", fee: 500, amountIn: a.runs[0].gotOut / 2n });
  assert.ok(back.runs[0].gotOut > 0n);
  console.log(`      ${back.runs[0].spent} -> ${back.runs[0].received}`);
  const caps = (await lw.permissions()).caps;
  assert.equal(caps.find((c) => c.symbol === "ETH").used, "0.1");
});

await step("swapV4 buy and sell the Pons token", async () => {
  const buy = await lw.swapV4({ token: PONS_TOKEN, direction: "buy", amountIn: "0.01" });
  assert.ok(buy.runs[0].gotOut > 0n);
  console.log(`      ${buy.runs[0].spent} -> ${buy.runs[0].received}`);
  const sell = await lw.swapV4({ token: PONS_TOKEN, direction: "sell", amountIn: buy.runs[0].gotOut / 2n });
  assert.ok(sell.runs[0].gotOut > 0n);
  console.log(`      ${sell.runs[0].spent} -> ${sell.runs[0].received}`);
});

await step("execute throws a readable WardError when over the cap", async () => {
  await assert.rejects(
    lw.swapV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.45" }),
    (e) => e.name === "WardError" && e.reason === "CapExceeded" && /cap/.test(e.message)
  );
});

await step("pause stops the agent", async () => {
  await S.run([S.g.pause()]);
  const b = await lw.buildV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.01" });
  const r = await lw.simulate([b.action]);
  assert.equal(r.reason, "VaultPaused");
  assert.equal((await lw.permissions()).active, false);
  await S.run([S.g.unpause()]);
});

await step("trigger: refused when not enabled, then a DCA run, then NotDue", async () => {
  let r = await lw.trigger(undefined, { simulateOnly: true });
  assert.equal(r.reason, "NotModule");
  const dca = d.dcaModule;
  const now = (await lw.provider.getBlock("latest")).timestamp;
  const step1 = encodeV3Swap({ tokenIn: ETH, tokenOut: d.external.usdg, fee: 500, amountIn: ethers.parseEther("0.01") });
  await S.run([
    S.g.setAdapter(dca, d.uniswapAdapter, true),
    S.g.setCap(dca, ETH, ethers.parseEther("0.05"), 86400),
    S.g.setModule(dca, true, encodeDcaState({ adapter: d.uniswapAdapter, data: step1, interval: 3600, nextAt: now, runsLeft: 3 })),
  ]);
  const t = await lw.trigger();
  assert.equal(t.runs.length, 1);
  assert.ok(t.runs[0].gotOut > 0n);
  const st = await lw.moduleStatus();
  assert.equal(st.dca.runsLeft, 2n);
  r = await lw.trigger(undefined, { simulateOnly: true });
  assert.equal(r.reason, "NotDue");
  assert.match(r.message, /not due/);
});

console.log(`\nSDK basic: ${passed} checks passed`);
process.exit(0);
