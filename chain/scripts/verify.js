// Verifies every deployed contract on the Robinhood Chain Blockscout explorer.
//   npx hardhat run scripts/verify.js --network mainnet
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

async function verify(address, constructorArguments, contract) {
  try {
    await hre.run("verify:verify", { address, constructorArguments, contract });
    console.log("  verified", address);
  } catch (e) {
    const m = String(e.message || e);
    console.log(/already verified/i.test(m) ? `  already verified ${address}` : `  ! ${address}: ${m.split("\n")[0]}`);
  }
}

async function main() {
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", `${chainId}.json`), "utf8"));
  const x = d.external;
  await verify(d.factory, [x.permit2], "contracts/WardFactory.sol:WardFactory");
  await verify(d.gate, [x.permit2], "contracts/WardGate.sol:WardGate");
  await verify(d.vaultImplementation, [d.gate], "contracts/WardVault.sol:WardVault");
  await verify(d.uniswapAdapter, [x.router, x.permit2, x.weth], "contracts/adapters/UniswapAdapter.sol:UniswapAdapter");
  await verify(d.dcaModule, [], "contracts/modules/DcaModule.sol:DcaModule");
  await verify(d.feeSplitter, [d.researchVault, d.deployer], "contracts/WardFeeSplitter.sol:WardFeeSplitter");
  await verify(d.depositRouter, [d.factory, d.feeSplitter, d.feeBps, d.deployer], "contracts/WardDepositRouter.sol:WardDepositRouter");
  if (d.burner) {
    const k = d.burnerPoolKey;
    await verify(d.burner, [d.ward, [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks], x.router, x.permit2, x.weth, d.burnerOwner || d.deployer], "contracts/WardBuybackBurner.sol:WardBuybackBurner");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
