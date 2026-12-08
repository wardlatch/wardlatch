// Checks everything before a mainnet deploy. Sends nothing.
//   npx hardhat run scripts/preflight.js --network mainnet
// Exit code 0 = ready, 1 = something must be fixed first.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

// Total gas of a full core deploy, measured on a mainnet fork (scripts/deploy.js, 2026-12-08).
const DEPLOY_GAS = 8_800_000n; // 8,711,412 measured after the review fixes; the live chain also bills L1 data, hence the headroom below
const EXTERNAL = {
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904",
  weth: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
};

async function main() {
  const problems = [];
  const notes = [];
  const ok = (m) => console.log("  ok   " + m);
  const bad = (m) => { problems.push(m); console.log("  FIX  " + m); };
  const warn = (m) => { notes.push(m); console.log("  note " + m); };

  console.log(`Preflight on network "${network.name}"`);
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  chainId === 4663 ? ok("chain id 4663 (Robinhood Chain)") : bad(`chain id is ${chainId}, expected 4663`);
  if (network.name !== "mainnet") warn(`this is "${network.name}", not "mainnet" (fine for a rehearsal)`);

  const signers = await ethers.getSigners();
  if (!signers.length) {
    bad("no deployer key: put MAINNET_DEPLOYER_PRIVATE_KEY in chain/.env");
    return finish(problems, notes);
  }
  const deployer = signers[0];
  ok(`deployer ${deployer.address}`);
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  nonce === 0 ? ok("deployer is a fresh wallet (nonce 0)") : warn(`deployer has sent ${nonce} transactions before: a fresh wallet used only for this is safer`);

  const dir = path.join(__dirname, "..", "deployments");
  const live = path.join(dir, `${chainId}.json`);
  const partial = path.join(dir, `${chainId}.partial.json`);
  if (network.name === "mainnet") {
    if (fs.existsSync(live)) bad(`deployments/${chainId}.json exists: Wardlatch is already deployed on mainnet`);
    else ok("no earlier mainnet deploy recorded");
    if (fs.existsSync(partial)) warn(`deployments/${chainId}.partial.json exists: the deploy will RESUME from where it stopped`);
  }

  for (const [k, a] of Object.entries(EXTERNAL)) {
    (await ethers.provider.getCode(a)) !== "0x" ? ok(`${k} has code at ${a}`) : bad(`${k} ${a} has no code on this chain`);
  }

  const addr = (name) => {
    const v = process.env[name];
    if (!v) { warn(`${name} not set: defaults to the deployer wallet`); return deployer.address; }
    if (!ethers.isAddress(v) || /^0x0{40}$/i.test(v)) { bad(`${name}=${v} is not a valid address`); return null; }
    const a = ethers.getAddress(v);
    a === deployer.address ? warn(`${name} is the deployer itself: a separate wallet you keep safe is better`) : ok(`${name} ${a}`);
    return a;
  };
  addr("ROUTER_OWNER");
  addr("RESEARCH_OWNER");

  const id = process.env.RESEARCH_PQ_ID, root = process.env.RESEARCH_PQ_ROOT;
  if (!id && !root) warn("research vault will NOT be post-quantum locked (RESEARCH_PQ_ID/ROOT empty). It can be locked later from the app's Safety tab.");
  else if (!/^0x[0-9a-fA-F]{32}$/.test(id || "") || !/^0x[0-9a-fA-F]{64}$/.test(root || "")) bad("RESEARCH_PQ_ID must be 16 bytes (0x + 32 hex) and RESEARCH_PQ_ROOT 32 bytes (0x + 64 hex), both set");
  else ok(`research vault born post-quantum locked (id ${id})`);

  const fee = Number(process.env.FEE_BPS || 10);
  Number.isInteger(fee) && fee >= 0 && fee <= 50 ? ok(`deposit fee ${fee} bps (${fee / 100}%)`) : bad(`FEE_BPS=${process.env.FEE_BPS} must be 0..50`);
  try {
    const c = [ethers.parseEther(process.env.CAP_ETH || "1"), ethers.parseEther(process.env.CAP_WETH || "1"), ethers.parseUnits(process.env.CAP_USDG || "2500", 6)];
    ok(`per-vault caps ${ethers.formatEther(c[0])} ETH, ${ethers.formatEther(c[1])} WETH, ${ethers.formatUnits(c[2], 6)} USDG`);
  } catch (e) { bad("CAP_ETH / CAP_WETH / CAP_USDG must be plain numbers"); }

  const bal = await ethers.provider.getBalance(deployer.address);
  const fd = await ethers.provider.getFeeData();
  const price = fd.maxFeePerGas || fd.gasPrice || 0n;
  let need = DEPLOY_GAS * price * 3n; // 3x headroom: fee spikes and the L1 data part of Orbit fees
  const floor = ethers.parseEther("0.001"); // real cost at 0.02 gwei is ~0.0002 ETH
  if (need < floor) need = floor;
  console.log(`  info gas price ${ethers.formatUnits(price, "gwei")} gwei, full deploy ≈ ${DEPLOY_GAS} gas ≈ ${ethers.formatEther(DEPLOY_GAS * price)} ETH`);
  bal >= need && bal > 0n ? ok(`deployer balance ${ethers.formatEther(bal)} ETH (need about ${ethers.formatEther(need)} with headroom)`)
    : bad(`deployer balance ${ethers.formatEther(bal)} ETH is below ${ethers.formatEther(need)} ETH: top it up`);

  finish(problems, notes);
}

function finish(problems, notes) {
  console.log("");
  if (problems.length) {
    console.log(`NOT READY: ${problems.length} thing(s) to fix above.`);
    process.exitCode = 1;
  } else {
    console.log(`READY${notes.length ? ` (${notes.length} note(s) above, read them)` : ""}.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
