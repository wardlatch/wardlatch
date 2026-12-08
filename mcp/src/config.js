// Reads the server configuration from the environment. The agent key is never logged.
import { readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers, MAINNET } from "@wardlatch/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEPLOYMENTS = {
  mainnet: path.resolve(here, "../../chain/deployments/4663.json"),
  local: path.resolve(here, "../../chain/deployments/fork-4663.json"),
};
const DEFAULT_RPC = { mainnet: "https://rpc.mainnet.chain.robinhood.com", local: "http://127.0.0.1:8575" };

export class ConfigError extends Error {}

/** Loads the agent key from a file. Refuses world-readable files on POSIX. Returns an ethers Wallet (no provider). */
export function loadAgentKey(file) {
  const abs = path.resolve(file);
  if (!existsSync(abs)) throw new ConfigError(`WARD_AGENT_KEY_FILE not found: ${abs}`);
  if (process.platform !== "win32") {
    const mode = statSync(abs).mode;
    if (mode & 0o004)
      throw new ConfigError(`refusing to start: ${abs} is world-readable. Run: chmod 600 "${abs}"`);
    if (mode & 0o040) process.stderr.write(`wardlatch-mcp: warning: ${abs} is group-readable; chmod 600 is recommended\n`);
  }
  const raw = readFileSync(abs, "utf8").trim();
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new ConfigError(`WARD_AGENT_KEY_FILE does not contain a 32-byte hex private key`);
  try {
    return new ethers.Wallet(hex);
  } catch {
    throw new ConfigError("WARD_AGENT_KEY_FILE holds an invalid private key");
  }
}

export function loadConfig(env = process.env) {
  const network = (env.WARD_NETWORK || "mainnet").toLowerCase();
  if (!["mainnet", "local"].includes(network)) throw new ConfigError(`WARD_NETWORK must be "mainnet" or "local", got "${network}"`);
  if (!env.WARD_VAULT || !ethers.isAddress(env.WARD_VAULT)) throw new ConfigError("WARD_VAULT (the vault address) is required");

  const depFile = env.WARD_DEPLOYMENTS ? path.resolve(env.WARD_DEPLOYMENTS) : DEFAULT_DEPLOYMENTS[network];
  let dep = {};
  if (existsSync(depFile)) dep = JSON.parse(readFileSync(depFile, "utf8"));
  else if (env.WARD_DEPLOYMENTS) throw new ConfigError(`WARD_DEPLOYMENTS file not found: ${depFile}`);
  else if (network === "mainnet")
    // installed from npm: no deployments file next to the package, use the built-in mainnet addresses
    dep = { chainId: 4663, gate: MAINNET.gate, uniswapAdapter: MAINNET.uniswapAdapter, dcaModule: MAINNET.dcaModule,
      startBlock: MAINNET.startBlock, external: { weth: MAINNET.weth, usdg: MAINNET.usdg, ponsFactory: MAINNET.ponsFactory } };

  const gate = env.WARD_GATE || dep.gate;
  const adapter = env.WARD_ADAPTER || dep.uniswapAdapter;
  const dcaModule = env.WARD_DCA || dep.dcaModule || null;
  if (!gate || !adapter)
    throw new ConfigError(
      `Gate / adapter addresses unknown: set WARD_GATE and WARD_ADAPTER, or provide a deployments file (looked for ${depFile})`
    );
  const ext = dep.external || {};

  let wallet = null;
  if (env.WARD_AGENT_KEY_FILE) wallet = loadAgentKey(env.WARD_AGENT_KEY_FILE);
  const agent = wallet ? wallet.address : env.WARD_AGENT || null;
  if (!agent) throw new ConfigError("WARD_AGENT_KEY_FILE is required (or WARD_AGENT=<address> for a read-only server)");

  return {
    network,
    rpcUrl: env.WARD_RPC_URL || DEFAULT_RPC[network],
    chainId: Number(env.WARD_CHAIN_ID || dep.chainId || 4663),
    vault: env.WARD_VAULT,
    gate,
    adapter,
    dcaModule,
    weth: ext.weth,
    usdg: ext.usdg,
    ponsFactory: ext.ponsFactory,
    fromBlock: env.WARD_FROM_BLOCK ? Number(env.WARD_FROM_BLOCK) : dep.startBlock ?? undefined,
    wallet,
    agent,
    readOnly: !wallet,
  };
}
