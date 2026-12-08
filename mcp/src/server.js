// Wardlatch MCP server (stdio). Lets an AI agent read and trade from a Wardlatch vault, but only through the
// WardGate, so only inside the limits the vault owner set: lease, allowed pools, spending caps, price floors.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ethers } from "@wardlatch/sdk";
import { createClient, jsonSafe, WardError, ETH } from "@wardlatch/sdk";
import { loadConfig, ConfigError } from "./config.js";

const VERSION = "0.1.0";
const LIMITS =
  "The agent can only act inside the limits the vault owner set in the WardGate (agent lease, allowed adapter and pools, spending caps per period, minimum price per pair). Anything outside them is refused on chain; only the owner can change them.";

const log = (...a) => process.stderr.write(`wardlatch-mcp: ${a.join(" ")}\n`);

const ok = (summary, data) => ({
  content: [{ type: "text", text: data === undefined ? summary : `${summary}\n\n${JSON.stringify(jsonSafe(data), null, 2)}` }],
});
const fail = (summary, data) => ({ ...ok(summary, data), isError: true });

const swapShape = {
  venue: z.enum(["v3", "v4"]).optional().describe('"v3" (any allowed Uniswap v3 pool) or "v4" (a Pons token pool). Default: v4 if `token` is given, else v3.'),
  tokenIn: z.string().optional().describe('v3: token to sell: "ETH", "WETH", "USDG" or a token address'),
  tokenOut: z.string().optional().describe('v3: token to buy: "ETH", "WETH", "USDG" or a token address'),
  fee: z.number().int().optional().describe("v3: pool fee tier in hundredths of a bip (100, 500, 3000, 10000). Default 500."),
  token: z.string().optional().describe("v4: the Pons token address (its pool key is read from the Pons factory)"),
  direction: z.enum(["buy", "sell"]).optional().describe('v4: "buy" = ETH -> token, "sell" = token -> ETH'),
  amountIn: z.string().describe('Amount to spend in human units of the input token, e.g. "0.05"'),
  minOut: z.string().optional().describe("Least output accepted, human units (default 0; the owner's price floor still applies)"),
};

async function buildSwap(lw, a) {
  const v4 = a.venue === "v4" || (!a.venue && a.token);
  if (v4) {
    if (!a.token || !a.direction) throw new Error('v4 swaps need `token` (Pons token address) and `direction` ("buy" or "sell")');
    const b = await lw.buildV4({ token: a.token, direction: a.direction, amountIn: a.amountIn, minOut: a.minOut ?? "0" });
    return { ...b, venue: "v4" };
  }
  if (!a.tokenIn || !a.tokenOut) throw new Error("v3 swaps need `tokenIn` and `tokenOut`");
  const b = await lw.buildV3({ tokenIn: a.tokenIn, tokenOut: a.tokenOut, fee: a.fee ?? 500, amountIn: a.amountIn, minOut: a.minOut ?? "0" });
  return { ...b, venue: "v3", fee: a.fee ?? 500 };
}

async function describeSwap(lw, b) {
  const [mi, mo] = await Promise.all([lw.tokenMeta(b.swap.tokenIn), lw.tokenMeta(b.swap.tokenOut)]);
  return {
    text: `${ethers.formatUnits(b.amountIn, mi.decimals)} ${mi.symbol} -> ${mo.symbol} (${b.venue}${b.fee ? ` fee ${b.fee}` : ""})`,
    tokenIn: mi,
    tokenOut: mo,
  };
}

async function capLeft(lw, token) {
  const agent = await lw.agent();
  const [limit, used, period, , left] = await lw.contracts.gate.capOf(lw.addresses.vault, agent, token);
  if (period === 0n) return "no cap set";
  const m = await lw.tokenMeta(token);
  return `${ethers.formatUnits(left, m.decimals)} ${m.symbol} of ${ethers.formatUnits(limit, m.decimals)} left this window`;
}

export function buildServer(cfg) {
  const lw = createClient({
    rpcUrl: cfg.rpcUrl,
    chainId: cfg.chainId,
    gate: cfg.gate,
    adapter: cfg.adapter,
    dcaModule: cfg.dcaModule,
    vault: cfg.vault,
    signer: cfg.wallet ?? undefined,
    agent: cfg.agent,
    weth: cfg.weth,
    usdg: cfg.usdg,
    ponsFactory: cfg.ponsFactory,
    fromBlock: cfg.fromBlock,
  });

  const server = new McpServer({ name: "wardlatch", version: VERSION });

  const guard = (fn) => async (args) => {
    try {
      return await fn(args ?? {});
    } catch (e) {
      const d = e instanceof WardError ? { name: e.reason, message: e.message } : await lw.explain(e);
      return fail(`Error: ${d.message}`);
    }
  };

  server.registerTool(
    "ward_permissions",
    {
      title: "Agent permissions",
      description: `What this agent may do in the Wardlatch vault right now: lease (until / expired), whether the vault is paused, whether the swap adapter is allowed, which pools (markets) are allow-listed, the spending cap per token (limit / used / left / window reset) and the owner's minimum price per pair. Read this before trading. ${LIMITS}`,
      inputSchema: {
        agent: z.string().optional().describe("Agent address to check (default: this server's agent)"),
        tokens: z.array(z.string()).optional().describe('Tokens to report caps for (default ETH, WETH, USDG). Symbols or addresses.'),
        ponsTokens: z.array(z.string()).optional().describe("Pons token addresses whose v4 pool should be checked as an allowed market"),
      },
    },
    guard(async (a) => {
      const p = await lw.permissions(a.agent, {
        tokens: a.tokens,
        markets: (a.ponsTokens || []).map((t) => ({ pons: t })),
      });
      const head = p.active
        ? `Agent ${p.agent} is ACTIVE on vault ${p.vault} (lease ends ${p.lease.until}).`
        : `Agent ${p.agent} can NOT act on vault ${p.vault}: ${p.paused ? "the vault is paused" : "no live lease (missing, expired or revoked)"}.`;
      const caps = p.caps.map((c) => (c.capped ? `${c.symbol}: ${c.left} left of ${c.limit} per ${c.periodSeconds}s` : `${c.symbol}: no cap (cannot spend)`)).join("; ");
      return ok(`${head}\nCaps: ${caps}\nAllowed pools: ${p.markets.map((m) => m.market).join(", ") || "none found"}\n${LIMITS}`, p);
    })
  );

  server.registerTool(
    "ward_vault",
    {
      title: "Vault status",
      description: `Status of the Wardlatch vault: owner, paused, post-quantum lock, timelock delay, exit address and balances (ETH, WETH, USDG). Read-only. ${LIMITS}`,
      inputSchema: {},
    },
    guard(async () => {
      const v = await lw.vaultStatus();
      const bal = Object.entries(v.balances).map(([s, b]) => `${b.formatted} ${s}`).join(", ");
      return ok(`Vault ${v.vault}: owner ${v.owner}, ${v.paused ? "PAUSED" : "not paused"}, PQ lock ${v.pqLocked ? "on" : "off"}, delay ${v.delaySeconds}s. Balances: ${bal}.`, v);
    })
  );

  server.registerTool(
    "ward_balances",
    {
      title: "Vault balances",
      description: "Token balances held by the vault. Read-only.",
      inputSchema: { tokens: z.array(z.string()).optional().describe('Symbols ("ETH", "WETH", "USDG") or token addresses. Default ETH, WETH, USDG.') },
    },
    guard(async (a) => {
      const b = await lw.balances(a.tokens && a.tokens.length ? a.tokens : undefined);
      return ok(Object.entries(b).map(([s, x]) => `${x.formatted} ${s}`).join(", "), b);
    })
  );

  server.registerTool(
    "ward_simulate",
    {
      title: "Simulate a swap",
      description: `Dry run of a swap through the WardGate from this agent (nothing is sent). Says whether the Gate would accept it and, if not, why in plain English (cap exceeded, pool not allowed, below the owner's price floor, lease expired, paused...). Does not predict the exact output. ${LIMITS}`,
      inputSchema: swapShape,
    },
    guard(async (a) => {
      const b = await buildSwap(lw, a);
      const d = await describeSwap(lw, b);
      const r = await lw.simulate([b.action], { swap: b.swap });
      const info = { swap: d.text, market: b.market, amountInRaw: b.amountIn, minOutRaw: b.minOut, ...r };
      if (!r.ok) return fail(`The Gate would REFUSE ${d.text}: ${r.message}`, info);
      return ok(`The Gate would ACCEPT ${d.text} (gas estimate ${r.gas}). Cap: ${await capLeft(lw, b.swap.tokenIn)}.`, info);
    })
  );

  server.registerTool(
    "ward_swap",
    {
      title: "Swap from the vault",
      description: `Swap tokens held by the vault through the WardGate (Uniswap v3 pools, or a Pons token's Uniswap v4 pool). Output always returns to the vault; the agent never holds the funds. Always simulates first and refuses without sending if the Gate would reject it. Sends a real transaction paid by the agent wallet's ETH. ${LIMITS}`,
      inputSchema: swapShape,
    },
    guard(async (a) => {
      if (cfg.readOnly) return fail("This server is read-only (no WARD_AGENT_KEY_FILE): it cannot swap.");
      const b = await buildSwap(lw, a);
      const d = await describeSwap(lw, b);
      const sim = await lw.simulate([b.action], { swap: b.swap });
      if (!sim.ok) return fail(`Refused, nothing sent. The Gate would reject ${d.text}: ${sim.message}`, sim);
      const r = await lw.execute([b.action], { swap: b.swap });
      const run = r.runs[0] || {};
      return ok(
        `Swapped ${run.spent ?? "?"} -> ${run.received ?? "?"} in tx ${r.hash} (block ${r.blockNumber}). Cap: ${await capLeft(lw, b.swap.tokenIn)}.`,
        { ...r, swap: d.text, market: b.market }
      );
    })
  );

  server.registerTool(
    "ward_trigger",
    {
      title: "Trigger a module",
      description: `Trigger an automation module of the vault when it is due (default: the DCA module). The module is its own actor, so its own adapter allow-list, caps and price floors apply: a trigger can only make it run on time, never differently. Simulates first; refuses if not due or not enabled. ${LIMITS}`,
      inputSchema: { module: z.string().optional().describe("Module address (default: the DCA module)") },
    },
    guard(async (a) => {
      const module = a.module || cfg.dcaModule;
      if (!module) return fail("No module address given and no DCA module configured.");
      const sim = await lw.trigger(module, { simulateOnly: true });
      if (!sim.ok) return fail(`Refused, nothing sent: ${sim.message}`, sim);
      if (cfg.readOnly) return ok(`The module is due and would run (read-only server, nothing sent).`, sim);
      const r = await lw.trigger(module);
      return ok(`Module ${module} ran in tx ${r.hash}: ${r.runs.length} action(s).`, r);
    })
  );

  return { server, lw };
}

export async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    log(e instanceof ConfigError ? e.message : `config error: ${e.message}`);
    process.exit(1);
  }
  const { server, lw } = buildServer(cfg);
  try {
    const id = (await lw.provider.getNetwork()).chainId;
    if (Number(id) !== cfg.chainId) log(`warning: RPC chain id ${id} != expected ${cfg.chainId}`);
  } catch (e) {
    log(`warning: RPC not reachable yet (${cfg.rpcUrl})`);
  }
  await server.connect(new StdioServerTransport());
  log(`ready (${cfg.network}) vault ${cfg.vault} agent ${cfg.agent}${cfg.readOnly ? " [read-only]" : ""} rpc ${cfg.rpcUrl}`);
}

export { ETH };
