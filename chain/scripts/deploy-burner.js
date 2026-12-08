// After $WRDL launches on Pons: deploy the buyback burner for its ETH pool and point the fee splitter at it.
//   WARD_TOKEN=0x... npx hardhat run scripts/deploy-burner.js --network mainnet
// Optional: BURNER_OWNER (keeper that may call buyAndBurn; default deployer), DEPLOYMENTS=<file>
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const PONS_ABI = [
  "function getLaunchedToken(address token) view returns ((address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint24 poolFee, int24 tickSpacing, uint16 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, uint256 sweptAt, bool exists))",
  "function hookOf(address token) view returns (address)",
];

async function main() {
  const token = process.env.WARD_TOKEN;
  if (!token) throw new Error("set WARD_TOKEN");
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const file = process.env.DEPLOYMENTS || path.join(__dirname, "..", "deployments", `${network.name === "mainnet" ? chainId : "fork-4663"}.json`);
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const [deployer] = await ethers.getSigners();

  const pons = new ethers.Contract(d.external.ponsFactory, PONS_ABI, deployer);
  const info = await pons.getLaunchedToken(token);
  if (!info.exists) throw new Error("not a Pons token");
  if (info.pairToken !== ethers.ZeroAddress) throw new Error("expected an ETH pair");
  const key = { currency0: ethers.ZeroAddress, currency1: token, fee: info.poolFee, tickSpacing: info.tickSpacing, hooks: await pons.hookOf(token) };
  console.log("pool key", key);

  const owner = process.env.BURNER_OWNER || deployer.address;
  d.burnerOwner = owner;
  const b = await (await ethers.getContractFactory("WardBuybackBurner")).deploy(token, key, d.external.router, d.external.permit2, d.external.weth, owner);
  await b.waitForDeployment();
  const addr = await b.getAddress();
  console.log("WardBuybackBurner", addr);

  const splitter = await ethers.getContractAt("WardFeeSplitter", d.feeSplitter);
  await (await splitter.setBurner(addr)).wait();
  console.log("fee splitter now sends 70% to the burner");

  d.ward = token;
  d.burner = addr;
  d.burnerPoolKey = { ...key, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) };
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  console.log("updated", file);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
