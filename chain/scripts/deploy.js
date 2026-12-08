// Deploys the Wardlatch core on the current network and writes deployments/<chainId>.json.
//   local fork : FORK_URL=https://rpc.mainnet.chain.robinhood.com npx hardhat node --port 8575   (other terminal)
//                npx hardhat run scripts/deploy.js --network local
//   mainnet    : see MAINNET.md (ENABLE_MAINNET=1, MAINNET_RPC_URL, MAINNET_DEPLOYER_PRIVATE_KEY)
//
// Env (optional):
//   RESEARCH_OWNER        owner of the post-quantum research vault (default: deployer)
//   RESEARCH_PQ_ID / RESEARCH_PQ_ROOT   born-lock the research vault with this HSS key (recommended on mainnet)
//   ROUTER_OWNER          owner of the deposit router (default: deployer)
//   FEE_BPS               deposit fee in basis points (default 10 = 0.1%)
//   CAP_ETH, CAP_WETH, CAP_USDG   per-vault deposit caps while unaudited (defaults 1 ETH, 1 WETH, 2500 USDG)
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const ROBINHOOD = {
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904", // Uniswap Universal Router (the one Pons uses)
  weth: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
};

async function main() {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const [deployer] = await ethers.getSigners();
  const onRobinhood = chainId === 4663 || process.env.FORK_URL;
  if (!onRobinhood && chainId !== 31337) throw new Error(`unsupported chain ${chainId}`);
  // WARD_REHEARSAL=1 on the local fork behaves exactly like mainnet (resume, checks) but writes rehearsal-4663.json
  const rehearsal = network.name !== "mainnet" && process.env.WARD_REHEARSAL === "1";
  const live = network.name === "mainnet" || rehearsal;
  console.log(`Deploying Wardlatch on ${network.name} (chain ${chainId}) from ${deployer.address}`);
  console.log(`  balance ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} ETH`);

  // sanity: the external contracts must exist here
  for (const [k, a] of Object.entries(ROBINHOOD)) {
    if ((await ethers.provider.getCode(a)) === "0x") throw new Error(`${k} ${a} has no code on this chain (use a mainnet fork)`);
  }

  const dir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, rehearsal ? "rehearsal-4663.json" : `${chainId === 4663 && !live ? "fork-4663" : chainId}.json`);
  const partial = file.replace(/\.json$/, ".partial.json");
  if (live && fs.existsSync(file)) throw new Error(`${path.basename(file)} already exists: Wardlatch is already deployed here. Delete it only if you really mean to deploy a second set.`);

  // Resumable: every finished step is saved to <file>.partial.json, so a re-run after an RPC error continues
  // where it stopped instead of deploying (and paying for) everything again.
  const resume = live && fs.existsSync(partial);
  const out = resume ? JSON.parse(fs.readFileSync(partial, "utf8"))
    : { chainId, network: network.name, deployer: deployer.address, external: ROBINHOOD, startBlock: await ethers.provider.getBlockNumber(), done: {} };
  if (resume) {
    if (out.deployer.toLowerCase() !== deployer.address.toLowerCase()) throw new Error(`partial deploy belongs to ${out.deployer}, not ${deployer.address}`);
    console.log(`  resuming: ${Object.keys(out.done).join(", ") || "nothing"} already done`);
  }
  out.done = out.done || {};
  let gasUsed = 0n;
  const save = () => fs.writeFileSync(partial, JSON.stringify(out, null, 2));
  const step = async (key, fn) => {
    if (out.done[key]) return;
    await fn();
    out.done[key] = true;
    save();
    if (rehearsal && process.env.WARD_STOP_AFTER === key) throw new Error(`rehearsal: stopped on purpose after "${key}" (run again to test resume)`);
  };
  const wait = async (txp) => { const r = await (await txp).wait(); gasUsed += r.gasUsed; return r; };
  const dep = async (name, args = []) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    const r = await c.deploymentTransaction().wait();
    gasUsed += r.gasUsed;
    const a = await c.getAddress();
    console.log(`  ${name.padEnd(20)} ${a}`);
    return a;
  };

  await step("factory", async () => {
    out.factory = await dep("WardFactory", [ROBINHOOD.permit2]);
    const factory = await ethers.getContractAt("WardFactory", out.factory);
    out.gate = await factory.gate();
    out.vaultImplementation = await factory.implementation();
    console.log(`  ${"WardGate".padEnd(20)} ${out.gate}`);
  });
  const factory = await ethers.getContractAt("WardFactory", out.factory);

  await step("adapter", async () => { out.uniswapAdapter = await dep("UniswapAdapter", [ROBINHOOD.router, ROBINHOOD.permit2, ROBINHOOD.weth]); });
  await step("dca", async () => { out.dcaModule = await dep("DcaModule"); });

  // research vault (receives 30% of fees)
  await step("research", async () => {
    const rOwner = process.env.RESEARCH_OWNER || deployer.address;
    const rId = process.env.RESEARCH_PQ_ID || "0x" + "00".repeat(16);
    const rRoot = process.env.RESEARCH_PQ_ROOT || ethers.ZeroHash;
    if (live && rRoot === ethers.ZeroHash) console.log("  ! research vault is NOT post-quantum locked (set RESEARCH_PQ_ID/ROOT to lock it)");
    const salt = ethers.id("wardlatch/research");
    out.researchVault = await factory.predictVault(rOwner, rId, rRoot, salt);
    if (!(await factory.isVault(out.researchVault))) await wait(factory.createVault(rOwner, rId, rRoot, salt));
    out.researchOwner = rOwner;
    console.log(`  ${"research vault".padEnd(20)} ${out.researchVault} (owner ${rOwner})`);
  });

  await step("splitter", async () => { out.feeSplitter = await dep("WardFeeSplitter", [out.researchVault, deployer.address]); });

  const feeBps = Number(process.env.FEE_BPS || 10);
  const routerOwner = process.env.ROUTER_OWNER || deployer.address;
  await step("router", async () => {
    out.depositRouter = await dep("WardDepositRouter", [out.factory, out.feeSplitter, feeBps, deployer.address]);
    out.feeBps = feeBps;
  });
  const router = await ethers.getContractAt("WardDepositRouter", out.depositRouter);

  const caps = {
    [ETH]: ethers.parseEther(process.env.CAP_ETH || "1"),
    [ROBINHOOD.weth]: ethers.parseEther(process.env.CAP_WETH || "1"),
    [ROBINHOOD.usdg]: ethers.parseUnits(process.env.CAP_USDG || "2500", 6),
  };
  out.caps = out.caps || {};
  for (const [t, c] of Object.entries(caps)) {
    await step("cap:" + t.toLowerCase(), async () => {
      await wait(router.setCap(t, c));
      out.caps[t] = c.toString();
    });
  }
  console.log(`  caps: ${Object.entries(out.caps).map(([t, c]) => `${t.slice(0, 8)}…=${c}`).join(", ")}`);
  await step("routerOwner", async () => {
    if (routerOwner.toLowerCase() !== deployer.address.toLowerCase()) {
      await wait(router.transferOwnership(routerOwner));
      console.log(`  router ownership offered to ${routerOwner} (they must call acceptOwnership)`);
    }
    out.routerOwner = routerOwner;
  });
  out.burner = out.burner || null; // deployed after $WRDL launches: scripts/deploy-burner.js
  if (gasUsed) console.log(`  gas used this run: ${gasUsed}`);

  delete out.done;
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  if (fs.existsSync(partial)) fs.unlinkSync(partial);
  console.log(`Saved ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
