// Reads a finished deploy back from the chain and checks it is wired the way deploy.js meant. Sends nothing.
//   npx hardhat run scripts/check-deploy.js --network mainnet
//   (rehearsal: WARD_REHEARSAL=1 npx hardhat run scripts/check-deploy.js --network local)
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const rehearsal = network.name !== "mainnet" && process.env.WARD_REHEARSAL === "1";
  const name = rehearsal ? "rehearsal-4663.json" : network.name === "mainnet" ? `${chainId}.json` : "fork-4663.json";
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", name), "utf8"));
  let fails = 0;
  const check = (cond, msg) => { console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}`); if (!cond) fails++; };
  console.log(`Checking ${name} on ${network.name}`);

  for (const k of ["factory", "gate", "vaultImplementation", "uniswapAdapter", "dcaModule", "researchVault", "feeSplitter", "depositRouter"]) {
    check((await ethers.provider.getCode(d[k])) !== "0x", `${k} has code (${d[k]})`);
  }
  const factory = await ethers.getContractAt("WardFactory", d.factory);
  check((await factory.gate()) === d.gate, "factory.gate() is the recorded Gate");
  check((await factory.implementation()) === d.vaultImplementation, "factory.implementation() is the recorded vault implementation");
  check(await factory.isVault(d.researchVault), "research vault is a real Wardlatch vault");

  const gate = await ethers.getContractAt("WardGate", d.gate);
  check((await gate.factory()) === d.factory, "Gate trusts this factory");

  const rv = await ethers.getContractAt("WardVault", d.researchVault);
  if (d.researchOwner) check((await rv.owner()) === ethers.getAddress(d.researchOwner), `research vault owner is ${d.researchOwner}`);
  console.log(`  info research vault post-quantum lock: ${(await rv.pqLocked()) ? "ON" : "off"}`);

  const splitter = await ethers.getContractAt("WardFeeSplitter", d.feeSplitter);
  check((await splitter.research()) === d.researchVault, "fee splitter sends 30% to the research vault");
  const burner = await splitter.burner();
  console.log(`  info fee splitter burner: ${burner === ethers.ZeroAddress ? "not set yet (set once after $WRDL launches)" : burner}`);

  const router = await ethers.getContractAt("WardDepositRouter", d.depositRouter);
  check((await router.factory()) === d.factory, "deposit router only feeds vaults of this factory");
  check(Number(await router.feeBps()) === Number(d.feeBps), `deposit fee is ${d.feeBps} bps`);
  for (const [t, c] of Object.entries(d.caps || {})) check((await router.capPerVault(t)).toString() === c, `deposit cap for ${t.slice(0, 10)}… is ${c}`);
  const owner = await router.owner();
  const pending = await router.pendingOwner().catch(() => ethers.ZeroAddress);
  check(owner === ethers.getAddress(d.routerOwner) || pending === ethers.getAddress(d.routerOwner),
    `deposit router owner ${owner}${pending !== ethers.ZeroAddress ? ` (pending: ${pending}, must call acceptOwnership)` : ""}`);

  console.log(fails ? `\n${fails} check(s) FAILED.` : "\nAll checks passed.");
  if (fails) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
