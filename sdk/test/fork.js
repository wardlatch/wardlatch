// Picks the chain the tests run on.
//  1. WARD_RPC_URL set            -> use it (deployments from WARD_DEPLOYMENTS or chain/deployments/fork-4663.json)
//  2. the shared fork on :8575 works -> use it with chain/deployments/fork-4663.json
//  3. otherwise (not running, or its fork block is so old that the public RPC no longer serves that state:
//     "historical state ... is not available") -> start a private fresh fork of mainnet on WARD_FRESH_PORT
//     (default 8576), deploy Factory/Gate/Adapter/DcaModule from chain/artifacts into it and write the
//     addresses to a temp deployments file. Nothing in chain/ is modified; nothing is sent to mainnet.
//  WARD_FRESH_FORK=1 forces 3.
import { ethers } from "ethers";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHAIN = path.resolve(here, "../../chain");
const SHARED_RPC = "http://127.0.0.1:8575";
const SHARED_DEPLOYMENTS = path.join(CHAIN, "deployments/fork-4663.json");
const MAINNET_RPC = process.env.FORK_URL || "https://rpc.mainnet.chain.robinhood.com";
const DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public hardhat #0
const EXT = {
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  weth: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
};

async function rpcCall(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return r.json();
}

/** true if the node answers and can still read fresh (never touched) accounts from its fork source */
async function healthy(url) {
  try {
    const fresh = ethers.Wallet.createRandom().address;
    const r = await rpcCall(url, "eth_getBalance", [fresh, "latest"]);
    return !r.error;
  } catch {
    return false;
  }
}

function artifact(rel, name) {
  return JSON.parse(readFileSync(path.join(CHAIN, "artifacts/contracts", rel, `${name}.json`), "utf8"));
}

async function deployInto(url) {
  const p = new ethers.JsonRpcProvider(url, ethers.Network.from(4663), { staticNetwork: true });
  p.pollingInterval = 200;
  const w = new ethers.NonceManager(new ethers.Wallet(DEPLOYER_KEY, p));
  const dep = async (rel, name, args) => {
    const a = artifact(rel, name);
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, w).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const startBlock = await p.getBlockNumber();
  const factory = await dep("WardFactory.sol", "WardFactory", [EXT.permit2]);
  const adapter = await dep("adapters/UniswapAdapter.sol", "UniswapAdapter", [EXT.router, EXT.permit2, EXT.weth]);
  const dca = await dep("modules/DcaModule.sol", "DcaModule", []);
  return {
    chainId: 4663,
    network: "local-fresh",
    external: EXT,
    startBlock,
    factory: factory.target,
    gate: await factory.gate(),
    uniswapAdapter: adapter.target,
    dcaModule: dca.target,
  };
}

async function startFreshFork(port) {
  const url = `http://127.0.0.1:${port}`;
  const cli = path.join(CHAIN, "node_modules/hardhat/internal/cli/bootstrap.js");
  const env = { ...process.env, FORK_URL: MAINNET_RPC };
  delete env.FORK_BLOCK;
  const child = spawn(process.execPath, [cli, "node", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: CHAIN, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (out += b));
  const t0 = Date.now();
  while (Date.now() - t0 < 180000) {
    if (child.exitCode != null) throw new Error(`fresh fork exited: ${out.slice(-2000)}`);
    try {
      const r = await rpcCall(url, "eth_chainId", []);
      if (r.result) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { url, child };
}

/** Returns { rpc, deploymentsFile, d, stop } */
export async function ensureChain({ log = console.log } = {}) {
  if (process.env.WARD_RPC_URL && process.env.WARD_FRESH_FORK !== "1") {
    const file = process.env.WARD_DEPLOYMENTS || SHARED_DEPLOYMENTS;
    return { rpc: process.env.WARD_RPC_URL, deploymentsFile: file, d: JSON.parse(readFileSync(file, "utf8")), stop: () => {} };
  }
  if (process.env.WARD_FRESH_FORK !== "1" && existsSync(SHARED_DEPLOYMENTS) && (await healthy(SHARED_RPC))) {
    return { rpc: SHARED_RPC, deploymentsFile: SHARED_DEPLOYMENTS, d: JSON.parse(readFileSync(SHARED_DEPLOYMENTS, "utf8")), stop: () => {} };
  }
  const port = Number(process.env.WARD_FRESH_PORT || 8576);
  log(`  shared fork on ${SHARED_RPC} is unavailable or stale -> starting a private fresh mainnet fork on :${port}`);
  const { url, child } = await startFreshFork(port);
  const d = await deployInto(url);
  const dir = mkdtempSync(path.join(tmpdir(), "ward-fork-"));
  const file = path.join(dir, "fork-4663.json");
  writeFileSync(file, JSON.stringify(d, null, 2));
  log(`  fresh fork at block ${d.startBlock}: gate ${d.gate}, adapter ${d.uniswapAdapter}, dca ${d.dcaModule}`);
  const stop = () => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  };
  process.on("exit", stop);
  return { rpc: url, deploymentsFile: file, d, stop };
}
