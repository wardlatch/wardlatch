// Turns Wardlatch reverts (Gate, Vault, Adapter, DcaModule, Factory) and the Uniswap/Permit2 errors that can
// bubble up through a vault call into one plain-English sentence.
import { ethers } from "ethers";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ABI = require("./abi.json");

export const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

// Errors from outside Wardlatch that can surface as the `reason` of a vault CallFailed.
const EXTERNAL_ERRORS = [
  "error V3TooLittleReceived()",
  "error V3TooMuchRequested()",
  "error V3InvalidSwap()",
  "error V3InvalidAmountOut()",
  "error V3InvalidCaller()",
  "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)",
  "error V4TooMuchRequested(uint256 maxAmountInRequested, uint256 amountRequested)",
  "error TransactionDeadlinePassed()",
  "error ExecutionFailed(uint256 commandIndex, bytes message)",
  "error InvalidCommandType(uint256 commandType)",
  "error InsufficientETH()",
  "error InsufficientToken()",
  "error AllowanceExpired(uint256 deadline)",
  "error InsufficientAllowance(uint256 amount)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error PoolNotInitialized()",
  "error PriceLimitAlreadyExceeded(uint160 sqrtPriceCurrentX96, uint160 sqrtPriceLimitX96)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
];

function buildInterface() {
  const seen = new Set();
  const frags = [];
  for (const name of ["WardGate", "WardVault", "UniswapAdapter", "DcaModule", "WardFactory"]) {
    for (const f of ABI[name]) {
      if (f.type !== "error") continue;
      const frag = ethers.ErrorFragment.from(f);
      if (seen.has(frag.selector)) continue;
      seen.add(frag.selector);
      frags.push(frag);
    }
  }
  for (const s of EXTERNAL_ERRORS) {
    const frag = ethers.ErrorFragment.from(s.replace(/^error /, ""));
    if (seen.has(frag.selector)) continue;
    seen.add(frag.selector);
    frags.push(frag);
  }
  return new ethers.Interface(frags);
}

export const errorInterface = buildInterface();

const short = (a) => (typeof a === "string" && a.length === 42 ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));

/** ctx.tokens: Map(lowercase address -> { symbol, decimals }); ctx.swap: { tokenIn, tokenOut } */
function tokenName(ctx, addr) {
  if (!addr) return "?";
  if (addr.toLowerCase() === ETH.toLowerCase() || addr === ethers.ZeroAddress) return "ETH";
  const t = ctx?.tokens?.get?.(addr.toLowerCase());
  return t ? `${t.symbol} (${short(addr)})` : addr;
}
function amount(ctx, addr, raw) {
  if (!addr) return String(raw);
  if (addr.toLowerCase() === ETH.toLowerCase() || addr === ethers.ZeroAddress) return `${ethers.formatEther(raw)} ETH`;
  const t = ctx?.tokens?.get?.(addr.toLowerCase());
  return t ? `${ethers.formatUnits(raw, t.decimals)} ${t.symbol}` : `${raw} raw units of ${addr}`;
}

const STRING_REASONS = {
  params: "Bad swap parameters: amountIn is zero or tokenIn equals tokenOut.",
  kind: "The adapter does not know this action kind (only v3 = 0 and v4 = 1 exist).",
  amount: "The amount is too large for Permit2 (above uint160).",
  balance: "The Gate could not read a token balance of the vault (is that address really an ERC-20?).",
};

/** Message for every error the Wardlatch ABIs can raise. `a` = decoded args. */
const MESSAGES = {
  // ---------------- WardGate
  NotVault: () => "This setting can only be changed by a Wardlatch vault (the owner, through vault.run).",
  VaultPaused: () => "The vault is paused by its owner or pauser. No agent or module can act until the owner unpauses it.",
  NotAgent: () =>
    "This wallet is not a live agent of the vault: it was never added, its lease expired, or the owner revoked it. Only the owner can renew the lease.",
  NotModule: () => "This module is not enabled for the vault, so it cannot be triggered.",
  NotPauser: () => "Only the vault's designated pauser can pause it this way.",
  AdapterNotAllowed: (a, ctx) => `The owner has not allowed this actor to use adapter ${a[0]}.`,
  MarketNotAllowed: (a) =>
    `The owner has not allow-listed this pool (market id ${a[0]}). The agent can only trade in pools the owner approved.`,
  EmptyPlan: () => "The adapter produced no calls for this action.",
  DuplicateToken: (a, ctx) => `The plan lists ${tokenName(ctx, a[0])} twice (tokenIn and tokenOut must differ).`,
  ForbiddenTarget: (a) => `The plan tried to call a forbidden address (${a[0]}).`,
  CallNotAllowed: (a) => `The plan tried a call the adapter does not permit: ${a[1]} on ${a[0]}.`,
  MalformedCall: () => "The plan contains a malformed call.",
  UndeclaredEth: () => "The plan sends ETH without declaring ETH as a token that may move.",
  UndeclaredToken: (a, ctx) => `The plan approves ${tokenName(ctx, a[0])} without declaring it.`,
  NoCap: (a, ctx) =>
    `The owner set no spending cap for ${tokenName(ctx, a[0])} for this actor, so it may not spend any of it (fail-closed).`,
  CapExceeded: (a, ctx) =>
    `Refused by the owner's spending cap: this would bring spending of ${tokenName(ctx, a[0])} in the current window to ${amount(ctx, a[0], a[1])}, above the cap of ${amount(ctx, a[0], a[2])}.`,
  InvalidPeriod: () => "A cap period must be longer than zero seconds.",
  SwapNotSettled: () => "The swap spent nothing or returned nothing, so the Gate rejected it.",
  NoMinRate: (a, ctx) =>
    `The owner set no price floor for ${tokenName(ctx, a[0])} -> ${tokenName(ctx, a[1])}, so this pair cannot be swapped.`,
  BelowMinRate: (a, ctx) => {
    const s = ctx?.swap;
    if (s)
      return `Refused by the owner's price floor: spending ${amount(ctx, s.tokenIn, a[0])} would return ${amount(ctx, s.tokenOut, a[1])}, but the floor requires at least ${amount(ctx, s.tokenOut, a[2])}.`;
    return `Refused by the owner's price floor: the swap would return ${a[1]} raw units for ${a[0]} spent, but at least ${a[2]} are required.`;
  },
  AllowanceLeft: (a, ctx) => `An approval of ${tokenName(ctx, a[0])} to ${a[1]} was left open at the end of the batch.`,
  BadUntil: () => "A lease end must be in the future.",
  Reentrant: () => "Re-entrant call into the Gate was blocked.",
  // ---------------- WardVault
  AlreadyInitialized: () => "The vault is already initialized.",
  BadOwnerSig: () => "The owner's ECDSA signature does not match.",
  BadPq: () => "The post-quantum (HSS) signature is invalid.",
  BadValue: () => "The ETH value does not match the batch.",
  CallFailed: (a, ctx, depth) => {
    const inner = decodeRevertData(a[1], ctx, depth + 1);
    return `Call #${a[0]} inside the vault failed: ${inner ? inner.message : "no reason given"}`;
  },
  ECDSAInvalidSignature: () => "Invalid ECDSA signature.",
  ECDSAInvalidSignatureLength: (a) => `Invalid ECDSA signature length (${a[0]}).`,
  ECDSAInvalidSignatureS: () => "Invalid ECDSA signature (s value).",
  Expired: () => "The relayed command has expired.",
  NoDelay: () => "The vault has no timelock delay, so scheduling is not used.",
  NotGate: () => "Only the WardGate may make the vault run agent calls.",
  NotOwner: () => "Only the vault owner may do this.",
  NotReady: () => "This scheduled batch is not ready yet (timelock still running), was never scheduled, or was dropped by an owner/PQ-key change.",
  NotSelf: () => "The vault refused a call to itself.",
  PqIndexUsed: () => "This post-quantum signature index was already used.",
  PqReserved: () => "This post-quantum signature index is reserved for key rotation (or exits).",
  RootUsed: () => "This post-quantum key root was already used before.",
  TankLimit: () => "The gas tank / exit tank limit for this period is reached.",
  TankOff: () => "The gas tank / exit tank is off.",
  RefundFailed: () => "The relayer could not receive its ETH refund.",
  Busy: () => "Owner commands cannot run in the middle of a Gate action.",
  BadExit: () => "The exit address cannot be the vault, the Gate or the factory.",
  Timelocked: () => "The vault has a timelock: this batch must be scheduled and run after the delay.",
  UnexpectedPq: () => "A post-quantum signature was given but the vault has no PQ lock.",
  // ---------------- DcaModule
  NotDue: (a) => `The DCA run is not due yet; next run allowed at ${new Date(Number(a[0]) * 1000).toISOString()}.`,
  Finished: () => "The DCA plan has no runs left.",
  // ---------------- WardFactory
  FailedDeployment: () => "The vault clone could not be deployed (already exists for this salt?).",
  InsufficientBalance: (a) => `Insufficient balance (${a[0]} < ${a[1]}).`,
  // ---------------- Uniswap / Permit2 / tokens
  V3TooLittleReceived: () => "The Uniswap v3 pool returned less than the requested minOut (slippage).",
  V3TooMuchRequested: () => "The Uniswap v3 pool asked for more input than allowed.",
  V3InvalidSwap: () => "Uniswap v3 rejected the swap (invalid swap).",
  V3InvalidAmountOut: () => "Uniswap v3 rejected the swap (invalid amount out).",
  V3InvalidCaller: () => "Uniswap v3 rejected the callback caller (is this fee tier's pool deployed?).",
  V4TooLittleReceived: (a) => `The Uniswap v4 pool returned ${a[1]} raw units, less than minOut ${a[0]} (slippage).`,
  V4TooMuchRequested: (a) => `The Uniswap v4 pool asked for ${a[1]}, more than the allowed ${a[0]}.`,
  TransactionDeadlinePassed: () => "The router deadline passed.",
  ExecutionFailed: (a, ctx, depth) => {
    const inner = decodeRevertData(a[1], ctx, depth + 1);
    return `Universal Router command #${a[0]} failed: ${inner ? inner.message : "no reason given"}`;
  },
  InvalidCommandType: (a) => `Universal Router: invalid command type ${a[0]}.`,
  InsufficientETH: () => "The router did not receive enough ETH.",
  InsufficientToken: () => "The router did not receive enough tokens.",
  AllowanceExpired: () => "The Permit2 allowance expired.",
  InsufficientAllowance: () => "The Permit2 allowance is too small.",
  WrappedError: (a, ctx, depth) => {
    const inner = decodeRevertData(a[2], ctx, depth + 1);
    return `A Uniswap v4 hook or token call failed (${a[0]}): ${inner ? inner.message : "no reason given"}`;
  },
  PoolNotInitialized: () => "That Uniswap v4 pool does not exist (pool key wrong?).",
  PriceLimitAlreadyExceeded: () => "The pool price is already past the swap's price limit.",
  ERC20InsufficientBalance: (a) => `The vault does not hold enough of this token (has ${a[1]}, needs ${a[2]} raw units).`,
  ERC20InsufficientAllowance: () => "Token allowance too small.",
};

/** Error names (from the Wardlatch ABIs) that have no sentence. Used by tests: must stay empty. */
export function missingMessages() {
  const out = [];
  for (const name of ["WardGate", "WardVault", "UniswapAdapter", "DcaModule", "WardFactory"]) {
    for (const f of ABI[name]) if (f.type === "error" && !MESSAGES[f.name]) out.push(`${name}.${f.name}`);
  }
  return out;
}

const PANICS = { 0x01: "assertion failed", 0x11: "arithmetic overflow/underflow", 0x12: "division by zero", 0x32: "array out of bounds", 0x41: "out of memory" };

/**
 * Decode raw revert bytes. Returns { name, args, message } or null for empty data.
 * ctx (optional): { tokens: Map(addr.lower -> {symbol, decimals}), swap: { tokenIn, tokenOut } }
 */
export function decodeRevertData(data, ctx = {}, depth = 0) {
  if (typeof data !== "string" || !data.startsWith("0x") || data.length < 10) {
    return data === "0x" || data == null ? { name: "EmptyRevert", args: [], message: "reverted without a reason (out of gas, or a call to a non-contract?)" } : null;
  }
  if (depth > 6) return { name: "Nested", args: [], message: "nested revert" };
  const sel = data.slice(0, 10).toLowerCase();
  const coder = ethers.AbiCoder.defaultAbiCoder();
  if (sel === "0x08c379a0") {
    const [reason] = coder.decode(["string"], ethers.dataSlice(data, 4));
    return { name: "Error", args: [reason], message: STRING_REASONS[reason] || `reverted: "${reason}"` };
  }
  if (sel === "0x4e487b71") {
    const [code] = coder.decode(["uint256"], ethers.dataSlice(data, 4));
    return { name: "Panic", args: [code], message: `Solidity panic: ${PANICS[Number(code)] || "code " + code}` };
  }
  let parsed = null;
  try {
    parsed = errorInterface.parseError(data);
  } catch {
    parsed = null;
  }
  if (!parsed) return { name: "Unknown", args: [sel], message: `reverted with an unknown error (selector ${sel})` };
  const args = Array.from(parsed.args);
  const fn = MESSAGES[parsed.name];
  return { name: parsed.name, args, message: fn ? fn(args, ctx, depth) : `${parsed.name}(${args.join(", ")})` };
}

/** Find the revert bytes inside an ethers / JSON-RPC error object. */
export function findRevertData(err) {
  const seen = new Set();
  const stack = [err];
  const isHex = (d) => typeof d === "string" && /^0x[0-9a-fA-F]*$/.test(d) && (d.length >= 10 || d === "0x");
  while (stack.length) {
    const e = stack.pop();
    if (!e || typeof e !== "object" || seen.has(e)) continue;
    seen.add(e);
    if (isHex(e.data) && e.data !== "0x") return e.data;
    if (e.data && typeof e.data === "object") {
      if (isHex(e.data.data) && e.data.data !== "0x") return e.data.data;
      stack.push(e.data);
    }
    for (const k of ["error", "info", "cause", "revert", "payload", "receipt"]) if (e[k]) stack.push(e[k]);
  }
  if (err && (err.code === "CALL_EXCEPTION" || /revert/i.test(err?.message || ""))) return err.data === "0x" ? "0x" : null;
  return null;
}

/**
 * Map any error (ethers error, JSON-RPC error, raw revert hex) to { name, args, message }.
 * Never throws.
 */
export function decodeError(err, ctx = {}) {
  try {
    if (typeof err === "string" && err.startsWith("0x")) return decodeRevertData(err, ctx) || { name: "Unknown", args: [], message: err };
    const data = findRevertData(err);
    if (data) {
      const d = decodeRevertData(data, ctx);
      if (d) return d;
    }
    const code = err?.code;
    if (code === "INSUFFICIENT_FUNDS" || /insufficient funds/i.test(err?.message || ""))
      return { name: "InsufficientFunds", args: [], message: "The agent wallet does not have enough ETH to pay for gas." };
    if (code === "NETWORK_ERROR" || code === "TIMEOUT" || /ECONNREFUSED|fetch failed|ENOTFOUND/i.test(err?.message || ""))
      return { name: "NetworkError", args: [], message: `Could not reach the RPC node (${err?.shortMessage || err?.message}).` };
    if (code === "NONCE_EXPIRED") return { name: "NonceExpired", args: [], message: "Nonce already used; another transaction from this agent landed first. Retry." };
    if (code === "CALL_EXCEPTION") return { name: "EmptyRevert", args: [], message: "The transaction would revert without a reason." };
    return { name: err?.name || "Error", args: [], message: err?.shortMessage || err?.message || String(err) };
  } catch (e) {
    return { name: "Error", args: [], message: String(err?.message || err) };
  }
}
