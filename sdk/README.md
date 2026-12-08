# @wardlatch/sdk

Agent-side SDK for [Wardlatch](https://wardlatch.xyz) vaults on Robinhood Chain (chain id 4663).

An agent never holds the vault's funds. It can only ask the **WardGate** to run an action, and the Gate
checks it against the rules the vault owner wrote: the agent's lease, the allowed adapter and pools, a
spending cap per token per period, and a minimum price per pair. Anything outside them reverts. This SDK
reads those limits, encodes Uniswap v3 / v4 (Pons) swaps, dry-runs them and sends them.

> Wardlatch is **unaudited**. Only put in a vault what you can afford to lose.

Plain Node ESM, one dependency (`ethers` v6). Node 20.19+ (also `require()`-able from CommonJS on Node 22+).

```sh
npm install @wardlatch/sdk ethers
```

## Client

```js
import { createClient } from "@wardlatch/sdk";

const lw = createClient({
  rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  gate: "0x…",          // WardGate
  adapter: "0x…",       // UniswapAdapter
  dcaModule: "0x…",     // optional
  vault: "0x…",         // the vault this agent works for
  signer: process.env.AGENT_KEY, // private key hex or an ethers Signer; omit (and pass `agent`) for read-only
});
```

Optional: `chainId`, `provider`, `agent` (address, read-only mode), `weth`, `usdg`, `ponsFactory`,
`tokens: { SYMBOL: address }` (extra symbols), `fromBlock` (scan Gate events from this block to discover
every market, cap and floor the owner set).

## Reads

```js
const p = await lw.permissions();                  // this agent
// { active, paused, lease: { until, expired, secondsLeft }, adapter: { allowed },
//   markets: [{ market: "v3 ETH/USDG fee 500", id }],
//   caps: [{ symbol: "ETH", limit: "0.5", used: "0.1", left: "0.4", periodSeconds, resetsAt }],
//   minRates: [{ tokenIn: "ETH", tokenOut: "USDG", floor: "at least 100.0 USDG per 1 ETH" }] }

await lw.permissions(otherAgent, { tokens: ["ETH", "USDG", ponsToken], markets: [{ pons: ponsToken }, { v3: ["ETH", "USDG", 100] }] });
await lw.vaultStatus();   // owner, paused, pqLocked, delaySeconds, exitTo, balances ETH/WETH/USDG
await lw.balances(["ETH", "USDG", "0x…"]);
await lw.moduleStatus();  // DCA state (enabled, runsLeft, nextAt…)
```

## Helpers

```js
import { marketV3, marketV4, encodeV3Swap, encodeV4Swap, minRateFromPrice, priceFromMinRate, ETH } from "@wardlatch/sdk";

marketV3(ETH, usdg, 500);                    // same id as UniswapAdapter.marketV3
marketV4(key);                               // same id as UniswapAdapter.marketV4
encodeV3Swap({ tokenIn: ETH, tokenOut: usdg, fee: 500, amountIn: 10n ** 17n, minOut: 0n });
encodeV4Swap({ key, zeroForOne: true, amountIn: 10n ** 16n, minOut: 0n });
const key = await lw.ponsPoolKey("0x616a…bCd0"); // { currency0: 0x0 (ETH), currency1: token, fee, tickSpacing, hooks }
minRateFromPrice("1500", 18, 6);             // Gate floor "at least 1500 USDG per ETH" (raw out per 1e36 raw in)
```

Owner side (for building a `vault.run` batch): `gateCalls(gate).setAgent / setAdapter / setMarket / setCap /
setMinRate / setModule / pause / unpause / revokeAgent` return `{ target, value, data }` calls.

## Actions

Amounts are human strings (`"0.1"`) or raw `bigint`s.

```js
// dry run: never sends
const b = await lw.buildV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.8" });
const sim = await lw.simulate([b.action], { swap: b.swap });
// { ok: false, reason: "CapExceeded", message: "Refused by the owner's spending cap: this would bring spending of ETH in the current window to 0.8 ETH, above the cap of 0.5 ETH." }

// swap (simulates first; throws WardError with a readable message if the Gate would refuse)
const r = await lw.swapV3({ tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.1" });
// { hash, blockNumber, gasUsed, runs: [{ spentIn, gotOut, spent: "0.1 ETH", received: "146.7 USDG", market }] }

await lw.swapV4({ token: "0x616a…bCd0", direction: "buy", amountIn: "0.02" });   // ETH -> Pons token
await lw.swapV4({ token: "0x616a…bCd0", direction: "sell", amountIn: "1000" });  // Pons token -> ETH
await lw.execute([b.action, other.action]);          // several actions, all or nothing
await lw.trigger();                                  // DCA module (anyone may trigger a due run)
await lw.trigger(module, { simulateOnly: true });    // { ok } or { ok: false, reason: "NotDue", message }
```

`minOut` defaults to 0: the owner's price floor (`setMinRate`) is still enforced by the Gate after the swap.
Pass `minOut` for a tighter bound.

## Errors

```js
import { decodeError } from "@wardlatch/sdk";
try { … } catch (e) { console.log(decodeError(e).message); }
await lw.explain(e, { tokenIn, tokenOut }); // same, with token symbols and decimals
```

Every custom error of WardGate, WardVault, UniswapAdapter, DcaModule and WardFactory maps to one
sentence (`missingMessages()` returns `[]`), including nested `CallFailed` reasons from Uniswap and Permit2.

## Tests

`node test/basic.js` runs against a local mainnet fork. It uses the shared fork on `127.0.0.1:8575`
(`chain/deployments/fork-4663.json`) if it still works; if that fork is stale (the public RPC no longer
serves its fork block) it starts a private fresh fork on `:8576` (`WARD_FRESH_PORT`) and deploys the
contracts from `chain/artifacts` there. `WARD_FRESH_FORK=1` forces that; `WARD_RPC_URL` +
`WARD_DEPLOYMENTS` point it at any node.
