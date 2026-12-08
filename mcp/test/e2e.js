// End-to-end test of the MCP server on the local mainnet fork (http://127.0.0.1:8575, chain id 4663).
//   node test/e2e.js
// 1. As the owner (hardhat #0) create an unlocked vault, fund it and write the Gate rules for agent #1.
// 2. Spawn the MCP server over stdio and speak raw JSON-RPC 2.0 to it (initialize, tools/list, tools/call).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setupVault, ensureChain, AGENT_KEY, PONS_TOKEN } from "../../sdk/test/setup.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, "../bin/wardlatch-mcp.js");

const chain = await ensureChain();
const RPC = chain.rpc;
console.log("MCP e2e on", RPC);
const S = await setupVault(chain, { ethCap: "0.5", fund: "2" });
console.log(`  owner created vault ${S.vault}, funded 2 ETH, agent ${S.agent.address}: lease 24h, ETH cap 0.5/day, pools v3 ETH/USDG 500 + Pons v4`);

// agent key in a private temp file
const dir = mkdtempSync(path.join(tmpdir(), "ward-e2e-"));
const keyFile = path.join(dir, "agent.key");
writeFileSync(keyFile, AGENT_KEY + "\n", { mode: 0o600 });

const child = spawn(process.execPath, [BIN], {
  env: {
    ...process.env,
    WARD_NETWORK: "local",
    WARD_RPC_URL: RPC,
    WARD_DEPLOYMENTS: chain.deploymentsFile,
    WARD_VAULT: S.vault,
    WARD_AGENT_KEY_FILE: keyFile,
  },
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
let stdoutAll = "";
child.stderr.on("data", (b) => (stderr += b.toString()));

const pending = new Map();
let buf = "";
child.stdout.on("data", (b) => {
  const s = b.toString();
  stdoutAll += s;
  buf += s;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line); // every stdout line must be JSON-RPC
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
child.on("exit", (code) => {
  for (const [, r] of pending) r({ error: { message: `server exited (${code}): ${stderr}` } });
});

let nextId = 1;
function rpc(method, params, timeoutMs = 120000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), timeoutMs);
    pending.set(id, (m) => {
      clearTimeout(t);
      if (m.error) reject(new Error(`${method}: ${m.error.message}`));
      else resolve(m.result);
    });
  });
}
const call = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
};
const first = (t) => t.split("\n\n")[0];

let passed = 0;
const step = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
};

try {
  await step("initialize", async () => {
    const r = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "ward-e2e", version: "0" },
    });
    assert.equal(r.serverInfo.name, "wardlatch");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  });

  await step("tools/list", async () => {
    const r = await rpc("tools/list", {});
    const names = r.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["ward_balances", "ward_permissions", "ward_simulate", "ward_swap", "ward_trigger", "ward_vault"]);
    for (const t of r.tools) if (t.name !== "ward_balances") assert.match(t.description, /only act inside the limits/);
    console.log(`      ${names.join(", ")}`);
  });

  await step("ward_permissions", async () => {
    const r = await call("ward_permissions", { tokens: ["ETH", "USDG", PONS_TOKEN], ponsTokens: [PONS_TOKEN] });
    assert.equal(r.isError, false);
    assert.match(r.text, /is ACTIVE/);
    assert.match(r.text, /ETH: 0\.5 left of 0\.5/);
    assert.match(r.text, /Pons v4 pool/);
    console.log("      " + first(r.text).split("\n").join("\n      "));
  });

  await step("ward_vault", async () => {
    const r = await call("ward_vault");
    assert.equal(r.isError, false);
    assert.match(r.text, /2\.0 ETH/);
    console.log("      " + first(r.text));
  });

  await step("ward_simulate over the cap is refused with a readable reason", async () => {
    const r = await call("ward_simulate", { tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.8" });
    assert.equal(r.isError, true);
    assert.match(r.text, /REFUSE/);
    assert.match(r.text, /spending cap/);
    assert.match(r.text, /0\.8 ETH/);
    console.log("      " + first(r.text));
  });

  await step("ward_swap over the cap refuses without sending", async () => {
    const before = await S.provider.getTransactionCount(S.agent.address);
    const r = await call("ward_swap", { tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.8" });
    assert.equal(r.isError, true);
    assert.match(r.text, /nothing sent/);
    assert.equal(await S.provider.getTransactionCount(S.agent.address), before);
  });

  await step("ward_simulate in an allowed pool is accepted", async () => {
    const r = await call("ward_simulate", { tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.1" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /ACCEPT/);
    console.log("      " + first(r.text));
  });

  await step("ward_simulate in a pool the owner did not allow", async () => {
    const r = await call("ward_simulate", { tokenIn: "ETH", tokenOut: "USDG", fee: 3000, amountIn: "0.1" });
    assert.equal(r.isError, true);
    assert.match(r.text, /not allow-listed this pool/);
    console.log("      " + first(r.text));
  });

  await step("ward_swap v3 ETH -> USDG", async () => {
    const r = await call("ward_swap", { tokenIn: "ETH", tokenOut: "USDG", fee: 500, amountIn: "0.1" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Swapped 0\.1 ETH -> [\d.]+ USDG/);
    assert.match(r.text, /0\.4 ETH of 0\.5 left/);
    console.log("      " + first(r.text));
  });

  await step("ward_swap v4 ETH -> Pons token", async () => {
    const r = await call("ward_swap", { venue: "v4", token: PONS_TOKEN, direction: "buy", amountIn: "0.02" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Swapped 0\.02 ETH -> [\d.]+ /);
    console.log("      " + first(r.text));
  });

  await step("ward_balances", async () => {
    const r = await call("ward_balances", { tokens: ["ETH", "USDG", PONS_TOKEN] });
    assert.equal(r.isError, false);
    console.log("      " + first(r.text));
  });

  await step("ward_trigger refuses when no DCA module is enabled", async () => {
    const r = await call("ward_trigger");
    assert.equal(r.isError, true);
    assert.match(r.text, /not enabled/);
    console.log("      " + first(r.text));
  });

  await step("the agent key never appears in server output", async () => {
    const k = AGENT_KEY.slice(2).toLowerCase();
    assert.ok(!stdoutAll.toLowerCase().includes(k));
    assert.ok(!stderr.toLowerCase().includes(k));
  });

  console.log(`\nMCP e2e: ${passed} checks passed`);
} catch (e) {
  console.error("FAILED:", e.message);
  console.error("server stderr:\n" + stderr);
  process.exitCode = 1;
} finally {
  child.kill();
  chain.stop();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
