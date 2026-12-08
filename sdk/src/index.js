// @wardlatch/sdk — agent-side client for Wardlatch vaults (Robinhood Chain, chain id 4663).
// An agent can only act through the WardGate, inside the limits the vault owner set there:
// lease, allowed adapters and pools, spending caps per period and price floors. Unaudited.
import { ethers } from "ethers";
import { createRequire } from "node:module";
import { decodeError, decodeRevertData, findRevertData, missingMessages, errorInterface, ETH } from "./errors.js";

const require = createRequire(import.meta.url);
export const ABI = require("./abi.json");
export { decodeError, decodeRevertData, findRevertData, missingMessages, errorInterface, ETH, ethers };

// ------------------------------------------------------------------ constants
export const CHAIN_ID = 4663;
export const MAINNET_RPC = "https://rpc.mainnet.chain.robinhood.com";
export const MAINNET = Object.freeze({
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  weth: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
  // Wardlatch contracts (deployed 2026-12-08, source-verified on Blockscout)
  factory: "0x36F09f870b9BEF75f1aE79cA2813EE3282cD35b4",
  gate: "0xd4E469490aCe19A9F9474067B160bf1C2C1b0feb",
  vaultImplementation: "0x9474A07A1bad4Eb0d0b3E15e1b9c6dE4bDd474af",
  uniswapAdapter: "0x5a0Fd9986793775F3c1027f5e7015EAfF556bedD",
  dcaModule: "0xF58273B672fc80627735253b52b9E270c23f9da8",
  depositRouter: "0x29c0B1E3733Ba797c8Cdf789ae4408306664A643",
  feeSplitter: "0x32C401a992Baa0EA271C17f61B2d675B7A7525Ce",
  startBlock: 132727915,
});
export const ZERO = ethers.ZeroAddress;

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];
const PONS_ABI = [
  "function getLaunchedToken(address token) view returns ((address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint24 poolFee, int24 tickSpacing, uint16 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, uint256 sweptAt, bool exists))",
  "function hookOf(address token) view returns (address)",
];

const coder = ethers.AbiCoder.defaultAbiCoder();
const KEY_T = "tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const V3_T = "tuple(address tokenIn,address tokenOut,uint24 fee,uint256 amountIn,uint256 minOut)";
const V4_T = `tuple(${KEY_T} key,bool zeroForOne,uint128 amountIn,uint128 minOut)`;
const DCA_STATE_T = "tuple(address adapter,bytes data,uint64 interval,uint64 nextAt,uint32 runsLeft)";

const isEth = (a) => typeof a === "string" && (a.toLowerCase() === ETH.toLowerCase() || a.toUpperCase() === "ETH");
const addr = (a) => ethers.getAddress(String(a).toLowerCase());

// ------------------------------------------------------------------ pure helpers

/** Market id of a Uniswap v3 pool, same as UniswapAdapter.marketV3 (ETH counts as WETH; order does not matter). */
export function marketV3(a, b, fee, weth = MAINNET.weth) {
  let x = isEth(a) ? weth : a;
  let y = isEth(b) ? weth : b;
  x = addr(x);
  y = addr(y);
  const [t0, t1] = BigInt(x) < BigInt(y) ? [x, y] : [y, x];
  return ethers.keccak256(coder.encode(["string", "address", "address", "uint24"], ["uni-v3", t0, t1, fee]));
}

function keyTuple(key) {
  return [addr(key.currency0), addr(key.currency1), BigInt(key.fee), BigInt(key.tickSpacing), addr(key.hooks)];
}

/** Market id of a Uniswap v4 pool (the whole key, hook included), same as UniswapAdapter.marketV4. */
export function marketV4(key) {
  return ethers.keccak256(coder.encode(["string", KEY_T], ["uni-v4", keyTuple(key)]));
}

/** Adapter data for a single-pool v3 exact-input swap. tokenIn/tokenOut: address or "ETH". Raw amounts. */
export function encodeV3Swap({ tokenIn, tokenOut, fee, amountIn, minOut = 0n }) {
  const tin = isEth(tokenIn) ? ETH : addr(tokenIn);
  const tout = isEth(tokenOut) ? ETH : addr(tokenOut);
  const inner = coder.encode([V3_T], [[tin, tout, fee, BigInt(amountIn), BigInt(minOut)]]);
  return coder.encode(["uint8", "bytes"], [0, inner]);
}

/** Adapter data for a single-pool v4 exact-input swap (Pons pools are v4). Raw amounts. */
export function encodeV4Swap({ key, zeroForOne, amountIn, minOut = 0n }) {
  const inner = coder.encode([V4_T], [[keyTuple(key), !!zeroForOne, BigInt(amountIn), BigInt(minOut)]]);
  return coder.encode(["uint8", "bytes"], [1, inner]);
}

/** DcaModule state bytes, as stored in the Gate with setModule(dca, true, state). */
export function encodeDcaState({ adapter, data, interval, nextAt, runsLeft }) {
  return coder.encode([DCA_STATE_T], [[addr(adapter), data, BigInt(interval), BigInt(nextAt), BigInt(runsLeft)]]);
}
export function decodeDcaState(bytes) {
  if (!bytes || bytes === "0x") return null;
  const [s] = coder.decode([DCA_STATE_T], bytes);
  return { adapter: s.adapter, data: s.data, interval: s.interval, nextAt: s.nextAt, runsLeft: s.runsLeft };
}

function truncDecimals(v, places) {
  const s = String(v).trim();
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") throw new Error(`not a number: ${v}`);
  const [i, f = ""] = s.split(".");
  return places > 0 ? `${i || "0"}.${(f + "0".repeat(places)).slice(0, places)}` : i || "0";
}

/**
 * Gate price floor from a human price: "at least `price` tokenOut per 1 tokenIn".
 * Returns the raw rate the Gate stores (raw tokenOut per 1e36 raw tokenIn), rounded down.
 */
export function minRateFromPrice(price, decimalsIn, decimalsOut) {
  const places = 36 + Number(decimalsOut) - Number(decimalsIn);
  if (places < 0) throw new Error("decimals out of range");
  return ethers.parseUnits(truncDecimals(price, places), places);
}

/** Inverse of minRateFromPrice: the human price (tokenOut per 1 tokenIn) a raw rate stands for. */
export function priceFromMinRate(rate, decimalsIn, decimalsOut) {
  return ethers.formatUnits(BigInt(rate) * 10n ** BigInt(decimalsIn), 36 + Number(decimalsOut));
}

/** Least output the Gate accepts for `spent` raw input at `rate` (ceil, like the contract). */
export function requiredOut(spent, rate) {
  const n = BigInt(spent) * BigInt(rate);
  const d = 10n ** 36n;
  return n === 0n ? 0n : (n + d - 1n) / d;
}

/** Owner-side helpers: Call objects ({target, value, data}) for a vault.run batch that writes Gate rules. */
export function gateCalls(gate) {
  const iface = new ethers.Interface(ABI.WardGate);
  const c = (fn, args) => ({ target: addr(gate), value: 0n, data: iface.encodeFunctionData(fn, args) });
  return {
    setAgent: (agent, until) => c("setAgent", [agent, until]),
    revokeAgent: (agent) => c("revokeAgent", [agent]),
    setAdapter: (actor, adapter, allowed = true) => c("setAdapter", [actor, adapter, allowed]),
    setMarket: (adapter, market, allowed = true) => c("setMarket", [adapter, market, allowed]),
    setCap: (actor, token, limit, period) => c("setCap", [actor, isEth(token) ? ETH : token, limit, period]),
    setMinRate: (tin, tout, rate) => c("setMinRate", [isEth(tin) ? ETH : tin, isEth(tout) ? ETH : tout, rate]),
    setModule: (module, enabled, state = "0x") => c("setModule", [module, enabled, state]),
    setPauser: (p) => c("setPauser", [p]),
    pause: () => c("pause", []),
    unpause: () => c("unpause", []),
  };
}

/** JSON.stringify replacer that prints bigints as strings. */
export const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));

export class WardError extends Error {
  constructor(decoded, extra = {}) {
    super(decoded.message);
    this.name = "WardError";
    this.reason = decoded.reason ?? decoded.name;
    this.args = decoded.args;
    Object.assign(this, extra);
  }
}

// ------------------------------------------------------------------ client

/**
 * createClient({ rpcUrl, gate, adapter, dcaModule?, vault, signer?, agent?, provider?, chainId?, tokens?, ponsFactory?, weth?, usdg?, fromBlock? })
 *  - signer: ethers Signer or a private-key hex string (the agent). Without it the client is read-only
 *    (pass `agent` to read that agent's permissions).
 *  - tokens: extra { SYMBOL: address } the client may resolve by symbol.
 *  - fromBlock: if set, permissions() also scans Gate events from this block to discover markets, caps and floors.
 */
export function createClient(opts) {
  const chainId = opts.chainId ?? CHAIN_ID;
  const provider =
    opts.provider ??
    new ethers.JsonRpcProvider(opts.rpcUrl ?? MAINNET_RPC, ethers.Network.from(chainId), { staticNetwork: true });
  if (/127\.0\.0\.1|localhost/.test(opts.rpcUrl || "")) provider.pollingInterval = 200;

  let signer = opts.signer ?? null;
  if (typeof signer === "string") signer = new ethers.Wallet(signer, provider);
  else if (signer && !signer.provider && signer.connect) signer = signer.connect(provider);

  const weth = addr(opts.weth ?? MAINNET.weth);
  const usdg = addr(opts.usdg ?? MAINNET.usdg);
  const gateAddr = addr(opts.gate);
  const adapterAddr = addr(opts.adapter);
  const dcaAddr = opts.dcaModule ? addr(opts.dcaModule) : null;
  const vault = addr(opts.vault);
  const gate = new ethers.Contract(gateAddr, ABI.WardGate, provider);
  const vaultC = new ethers.Contract(vault, ABI.WardVault, provider);
  const pons = new ethers.Contract(addr(opts.ponsFactory ?? MAINNET.ponsFactory), PONS_ABI, provider);

  const symbols = new Map([["ETH", ETH], ["WETH", weth], ["USDG", usdg]]);
  for (const [k, v] of Object.entries(opts.tokens || {})) symbols.set(k.toUpperCase(), addr(v));
  const meta = new Map([[ETH.toLowerCase(), { symbol: "ETH", decimals: 18 }]]);

  let agentAddr = opts.agent ? addr(opts.agent) : null;
  async function agent() {
    if (agentAddr) return agentAddr;
    if (!signer) throw new Error("no agent: pass `signer` or `agent` to createClient");
    agentAddr = addr(await signer.getAddress());
    return agentAddr;
  }

  /** "ETH" | symbol | address -> address (ETH sentinel for native ETH). */
  function resolveToken(t) {
    if (t == null) throw new Error("token missing");
    const s = String(t).trim();
    if (isEth(s)) return ETH;
    if (symbols.has(s.toUpperCase())) return symbols.get(s.toUpperCase());
    if (ethers.isAddress(s)) return addr(s);
    throw new Error(`unknown token "${t}": use ETH, WETH, USDG or a token address`);
  }

  async function tokenMeta(t) {
    const a = resolveToken(t);
    const k = a.toLowerCase();
    if (meta.has(k)) return { address: a, ...meta.get(k) };
    const c = new ethers.Contract(a, ERC20_ABI, provider);
    const [decimals, symbol] = await Promise.all([
      c.decimals().then(Number),
      c.symbol().catch(() => a.slice(0, 8)),
    ]);
    meta.set(k, { symbol, decimals });
    return { address: a, symbol, decimals };
  }

  const toRaw = async (token, v) => {
    if (typeof v === "bigint") return v;
    const m = await tokenMeta(token);
    return ethers.parseUnits(truncDecimals(v, m.decimals), m.decimals);
  };
  const fmt = async (token, raw) => {
    const m = await tokenMeta(token);
    return `${ethers.formatUnits(raw, m.decimals)} ${m.symbol}`;
  };

  async function balanceOf(token, who = vault) {
    const a = resolveToken(token);
    if (a === ETH) return provider.getBalance(who);
    return new ethers.Contract(a, ERC20_ABI, provider).balanceOf(who);
  }

  const now = async () => BigInt((await provider.getBlock("latest")).timestamp);

  async function balances(tokens = ["ETH", "WETH", "USDG"]) {
    const out = {};
    await Promise.all(
      tokens.map(async (t) => {
        const m = await tokenMeta(t);
        const raw = await balanceOf(m.address);
        out[m.symbol] = { token: m.address, raw, formatted: ethers.formatUnits(raw, m.decimals), decimals: m.decimals };
      })
    );
    return out;
  }

  async function vaultStatus() {
    const [owner, paused, pqLocked, delay, exitTo, nonce, pauser, bal] = await Promise.all([
      vaultC.owner(),
      gate.paused(vault),
      vaultC.pqLocked(),
      vaultC.delay(),
      vaultC.exitTo(),
      vaultC.nonce(),
      gate.pauser(vault),
      balances(["ETH", "WETH", "USDG"]),
    ]);
    return {
      vault,
      owner,
      paused,
      pauser: pauser === ZERO ? null : pauser,
      pqLocked,
      delaySeconds: Number(delay),
      exitTo: exitTo === ZERO ? null : exitTo,
      nonce,
      balances: bal,
    };
  }

  async function ponsPoolKey(token) {
    const t = addr(token);
    const info = await pons.getLaunchedToken(t);
    if (!info.exists) throw new Error(`${t} is not a token launched on Pons`);
    const hooks = await pons.hookOf(t);
    const pair = info.pairToken;
    let currency0 = ZERO;
    let currency1 = t;
    if (pair !== ZERO) [currency0, currency1] = BigInt(pair) < BigInt(t) ? [pair, t] : [t, pair];
    return { currency0, currency1, fee: Number(info.poolFee), tickSpacing: Number(info.tickSpacing), hooks };
  }

  /** Gate events for this vault (MarketSet / CapSet / MinRateSet / AdapterSet) since `fromBlock`. */
  async function scanRules(fromBlock) {
    const vTopic = ethers.zeroPadValue(vault, 32);
    const ev = (n) => gate.interface.getEvent(n).topicHash;
    const logs = await provider.getLogs({
      address: gateAddr,
      fromBlock,
      toBlock: "latest",
      topics: [[ev("MarketSet"), ev("CapSet"), ev("MinRateSet"), ev("AdapterSet")], vTopic],
    });
    const markets = new Set();
    const capTokens = new Set();
    const pairs = new Map();
    for (const l of logs) {
      const p = gate.interface.parseLog(l);
      if (p.name === "MarketSet") markets.add(p.args.market);
      if (p.name === "CapSet") capTokens.add(addr(p.args.token));
      if (p.name === "MinRateSet") pairs.set(`${p.args.tokenIn}|${p.args.tokenOut}`, [addr(p.args.tokenIn), addr(p.args.tokenOut)]);
    }
    return { markets: [...markets], capTokens: [...capTokens], pairs: [...pairs.values()] };
  }

  /**
   * What the agent may do right now. Options:
   *  tokens: tokens to report caps for (default ETH, WETH, USDG + discovered)
   *  markets: extra markets to check: { v3: [a, b, fee] } | { v4: key } | { pons: token } | bytes32
   */
  async function permissions(who, options = {}) {
    const a = who ? addr(who) : await agent();
    const t = await now();
    const [until, paused, canUse] = await Promise.all([
      gate.agentUntil(vault, a),
      gate.paused(vault),
      gate.canUse(vault, a, adapterAddr),
    ]);

    let discovered = { markets: [], capTokens: [], pairs: [] };
    const fromBlock = options.fromBlock ?? opts.fromBlock;
    if (fromBlock != null) {
      try {
        discovered = await scanRules(fromBlock);
      } catch {
        /* RPC may refuse large log ranges; fall back to the default lists */
      }
    }

    const tokenList = [...new Set([...(options.tokens || ["ETH", "WETH", "USDG"]).map(resolveToken), ...discovered.capTokens])];
    const caps = [];
    for (const tk of tokenList) {
      const m = await tokenMeta(tk);
      const [limit, used, period, windowStart, left] = await gate.capOf(vault, a, tk);
      if (period === 0n) {
        caps.push({ token: tk, symbol: m.symbol, capped: false, note: "no cap: the agent may not spend this token" });
        continue;
      }
      const end = windowStart + period;
      caps.push({
        token: tk,
        symbol: m.symbol,
        capped: true,
        limit: ethers.formatUnits(limit, m.decimals),
        used: ethers.formatUnits(used, m.decimals),
        left: ethers.formatUnits(left, m.decimals),
        raw: { limit, used, left },
        periodSeconds: Number(period),
        windowStart: new Date(Number(windowStart) * 1000).toISOString(),
        resetsAt: t >= end ? "window ended: the next spend starts a fresh window" : new Date(Number(end) * 1000).toISOString(),
      });
    }

    // markets: defaults (v3 WETH/USDG tiers) + requested + discovered
    const checks = [];
    for (const fee of [100, 500, 3000, 10000]) checks.push({ label: `v3 ETH/USDG fee ${fee}`, id: marketV3(ETH, usdg, fee, weth) });
    for (const m of options.markets || []) {
      if (typeof m === "string") checks.push({ label: "market", id: m });
      else if (m.v3) checks.push({ label: `v3 ${m.v3[0]}/${m.v3[1]} fee ${m.v3[2]}`, id: marketV3(resolveToken(m.v3[0]), resolveToken(m.v3[1]), m.v3[2], weth) });
      else if (m.v4) checks.push({ label: `v4 pool ${m.v4.currency0}/${m.v4.currency1}`, id: marketV4(m.v4), key: m.v4 });
      else if (m.pons) {
        const key = await ponsPoolKey(m.pons);
        checks.push({ label: `Pons v4 pool of ${m.pons}`, id: marketV4(key), key });
      }
    }
    for (const id of discovered.markets) if (!checks.some((c) => c.id === id)) checks.push({ label: "market (from events)", id });
    const markets = [];
    for (const c of checks) {
      const ok = await gate.isMarket(vault, adapterAddr, c.id);
      if (ok) markets.push({ market: c.label, id: c.id, ...(c.key ? { key: c.key } : {}) });
    }

    // price floors for every pair among the tokens (+ discovered pairs)
    const pairs = new Map();
    for (const x of tokenList) for (const y of tokenList) if (x !== y) pairs.set(`${x}|${y}`, [x, y]);
    for (const [x, y] of discovered.pairs) pairs.set(`${x}|${y}`, [x, y]);
    const minRates = [];
    for (const [x, y] of pairs.values()) {
      const rate = await gate.minRate(vault, x, y);
      if (rate === 0n) continue;
      const [mi, mo] = await Promise.all([tokenMeta(x), tokenMeta(y)]);
      minRates.push({
        tokenIn: mi.symbol,
        tokenOut: mo.symbol,
        rate,
        floor: `at least ${priceFromMinRate(rate, mi.decimals, mo.decimals)} ${mo.symbol} per 1 ${mi.symbol}`,
      });
    }

    const active = until > t && !paused;
    return {
      vault,
      agent: a,
      active,
      paused,
      lease: {
        until: until === 0n ? null : until >= 2n ** 63n ? "no expiry" : new Date(Number(until) * 1000).toISOString(),
        expired: until <= t,
        secondsLeft: until > t ? Number(until - t) : 0,
      },
      adapter: { address: adapterAddr, allowed: canUse },
      markets,
      caps,
      minRates,
      note: "The agent can only act inside these limits; the owner can change or revoke them at any time.",
    };
  }

  async function errCtx(swap) {
    const tokens = new Map(meta);
    if (swap) {
      await Promise.all([tokenMeta(swap.tokenIn).catch(() => null), tokenMeta(swap.tokenOut).catch(() => null)]);
      for (const [k, v] of meta) tokens.set(k, v);
    }
    return { tokens, swap };
  }

  /** Decode an error with this client's token metadata (amounts in human units). */
  async function explain(err, swap) {
    return decodeError(err, await errCtx(swap));
  }

  function normActions(actions) {
    return (Array.isArray(actions) ? actions : [actions]).map((x) => ({ adapter: addr(x.adapter ?? adapterAddr), data: x.data }));
  }

  /**
   * Dry-run gate.execute(vault, actions) from the agent. Returns { ok, gas } or
   * { ok: false, reason, args, message }. Never sends anything.
   */
  async function simulate(actions, { from, swap } = {}) {
    const a = from ? addr(from) : await agent();
    const data = gate.interface.encodeFunctionData("execute", [vault, normActions(actions)]);
    try {
      await provider.call({ from: a, to: gateAddr, data });
      const gas = await provider.estimateGas({ from: a, to: gateAddr, data });
      return { ok: true, gas };
    } catch (e) {
      const d = await explain(e, swap);
      return { ok: false, reason: d.name, args: d.args, message: d.message };
    }
  }

  function requireSigner() {
    if (!signer) throw new Error("this client is read-only: pass the agent `signer` to createClient");
    return signer;
  }

  async function sendAndParse(data, gasEstimate, swap) {
    const s = requireSigner();
    const tx = await s.sendTransaction({ to: gateAddr, data, gasLimit: (gasEstimate * 13n) / 10n + 20000n });
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new WardError({ name: "Reverted", args: [], message: `transaction ${tx.hash} reverted` }, { hash: tx.hash });
    const runs = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== gateAddr.toLowerCase()) continue;
      let p;
      try {
        p = gate.interface.parseLog(log);
      } catch {
        continue;
      }
      if (p?.name !== "ActionRun") continue;
      runs.push({ actor: p.args.actor, adapter: p.args.adapter, market: p.args.market, tokenIn: p.args.tokenIn, tokenOut: p.args.tokenOut, spentIn: p.args.spentIn, gotOut: p.args.gotOut });
    }
    if (swap && runs[0]) {
      runs[0].spent = await fmt(swap.tokenIn, runs[0].spentIn);
      runs[0].received = await fmt(swap.tokenOut, runs[0].gotOut);
    }
    return { hash: tx.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed, runs };
  }

  /** Simulate, then send gate.execute and wait. Throws WardError (readable) if the Gate would refuse. */
  async function execute(actions, { swap } = {}) {
    const acts = normActions(actions);
    const sim = await simulate(acts, { swap });
    if (!sim.ok) throw new WardError(sim, { simulated: true });
    const data = gate.interface.encodeFunctionData("execute", [vault, acts]);
    try {
      return await sendAndParse(data, sim.gas, swap);
    } catch (e) {
      if (e instanceof WardError) throw e;
      throw new WardError(await explain(e, swap));
    }
  }

  /** Build a v3 action. amountIn/minOut: human strings/numbers (token units) or raw bigints. */
  async function buildV3({ tokenIn, tokenOut, fee = 500, amountIn, minOut = 0n }) {
    const tin = resolveToken(tokenIn);
    const tout = resolveToken(tokenOut);
    const rawIn = await toRaw(tin, amountIn);
    const rawMin = await toRaw(tout, minOut);
    const data = encodeV3Swap({ tokenIn: tin, tokenOut: tout, fee, amountIn: rawIn, minOut: rawMin });
    const market = marketV3(tin, tout, fee, weth);
    return { action: { adapter: adapterAddr, data }, swap: { tokenIn: tin, tokenOut: tout }, market, amountIn: rawIn, minOut: rawMin };
  }

  /**
   * Build a v4 action. Either { token, direction: "buy" | "sell" } for a Pons token (key read from the
   * Pons factory; buy = ETH -> token), or { key, zeroForOne }.
   */
  async function buildV4({ token, direction, key, zeroForOne, amountIn, minOut = 0n }) {
    if (!key) key = await ponsPoolKey(token);
    if (zeroForOne == null) {
      if (direction !== "buy" && direction !== "sell") throw new Error('direction must be "buy" (ETH -> token) or "sell" (token -> ETH)');
      const t = addr(token);
      // buy = pay the pair currency, receive `token`
      zeroForOne = direction === "buy" ? addr(key.currency1) === t : addr(key.currency0) === t;
    }
    const cin = zeroForOne ? key.currency0 : key.currency1;
    const cout = zeroForOne ? key.currency1 : key.currency0;
    const tin = cin === ZERO ? ETH : addr(cin);
    const tout = cout === ZERO ? ETH : addr(cout);
    const rawIn = await toRaw(tin, amountIn);
    const rawMin = await toRaw(tout, minOut);
    const data = encodeV4Swap({ key, zeroForOne, amountIn: rawIn, minOut: rawMin });
    return { action: { adapter: adapterAddr, data }, swap: { tokenIn: tin, tokenOut: tout }, market: marketV4(key), key, zeroForOne, amountIn: rawIn, minOut: rawMin };
  }

  async function swapV3(p) {
    const b = await buildV3(p);
    return { ...(await execute([b.action], { swap: b.swap })), market: b.market };
  }
  async function swapV4(p) {
    const b = await buildV4(p);
    return { ...(await execute([b.action], { swap: b.swap })), market: b.market, key: b.key };
  }

  /** Trigger a module (default: the DCA module). Anyone may trigger; the module is the actor. */
  async function trigger(module = dcaAddr, { simulateOnly = false } = {}) {
    if (!module) throw new Error("no module address (pass one or configure dcaModule)");
    const m = addr(module);
    const data = gate.interface.encodeFunctionData("trigger", [vault, m]);
    const from = signer ? await agent() : agentAddr ?? ZERO;
    let gas;
    try {
      await provider.call({ from, to: gateAddr, data });
      gas = await provider.estimateGas({ from, to: gateAddr, data });
    } catch (e) {
      const d = await explain(e);
      if (simulateOnly) return { ok: false, reason: d.name, args: d.args, message: d.message };
      throw new WardError(d, { simulated: true });
    }
    if (simulateOnly) return { ok: true, gas };
    try {
      return await sendAndParse(data, gas);
    } catch (e) {
      if (e instanceof WardError) throw e;
      throw new WardError(await explain(e));
    }
  }

  async function moduleStatus(module = dcaAddr) {
    const m = addr(module);
    const [enabled, state] = await Promise.all([gate.isModule(vault, m), gate.moduleState(vault, m)]);
    let decoded = null;
    if (dcaAddr && m === dcaAddr && state !== "0x") {
      try {
        decoded = decodeDcaState(state);
      } catch {
        decoded = null;
      }
    }
    return { module: m, enabled, state, dca: decoded };
  }

  return {
    provider,
    signer,
    addresses: { gate: gateAddr, adapter: adapterAddr, dcaModule: dcaAddr, vault, weth, usdg, ponsFactory: pons.target },
    contracts: { gate, vault: vaultC, pons },
    agent,
    resolveToken,
    tokenMeta,
    toRaw,
    format: fmt,
    // reads
    permissions,
    vaultStatus,
    balances,
    balanceOf,
    moduleStatus,
    // helpers
    marketV3: (a, b, fee) => marketV3(resolveToken(a), resolveToken(b), fee, weth),
    marketV4,
    encodeV3Swap,
    encodeV4Swap,
    ponsPoolKey,
    minRateFromPrice,
    minRateFor: async (tin, tout, price) => {
      const [a, b] = await Promise.all([tokenMeta(tin), tokenMeta(tout)]);
      return minRateFromPrice(price, a.decimals, b.decimals);
    },
    buildV3,
    buildV4,
    // actions
    simulate,
    execute,
    swapV3,
    swapV4,
    trigger,
    explain,
    decodeError,
  };
}

export default createClient;
