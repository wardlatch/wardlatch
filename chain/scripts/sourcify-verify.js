// Verifies the mainnet contracts on Sourcify (API v2). Blockscout reads Sourcify, so this also works
// when robinhoodchain.blockscout.com blocks scripts with a Cloudflare challenge. Free, sends no transaction.
//   node scripts/sourcify-verify.js            (chain 4663, addresses from deployments/4663.json)
const fs = require("fs");
const path = require("path");
const API = "https://sourcify.dev/server";
const CHAIN = process.argv[2] || "4663";
const root = path.join(__dirname, "..");
const dep = JSON.parse(fs.readFileSync(path.join(root, "deployments", `${CHAIN}.json`), "utf8"));
const JOBS = [
  ["factory", "contracts/WardFactory.sol", "WardFactory"],
  ["gate", "contracts/WardGate.sol", "WardGate"],
  ["vaultImplementation", "contracts/WardVault.sol", "WardVault"],
  ["uniswapAdapter", "contracts/adapters/UniswapAdapter.sol", "UniswapAdapter"],
  ["dcaModule", "contracts/modules/DcaModule.sol", "DcaModule"],
  ["feeSplitter", "contracts/WardFeeSplitter.sol", "WardFeeSplitter"],
  ["depositRouter", "contracts/WardDepositRouter.sol", "WardDepositRouter"],
  ["burner", "contracts/WardBuybackBurner.sol", "WardBuybackBurner"],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildInfo(file, name) {
  const dbg = JSON.parse(fs.readFileSync(path.join(root, "artifacts", file, `${name}.dbg.json`), "utf8"));
  const bi = JSON.parse(fs.readFileSync(path.join(root, "artifacts", file, dbg.buildInfo), "utf8"));
  return bi;
}

(async () => {
  let bad = 0;
  for (const [key, file, name] of JOBS) {
    const address = dep[key];
    if (!address) continue;
    const have = await fetch(`${API}/v2/contract/${CHAIN}/${address}`).then((r) => r.json()).catch(() => ({}));
    if (have.match) { console.log(`  ok   ${name} ${address} already verified (${have.match})`); continue; }
    const bi = buildInfo(file, name);
    const res = await fetch(`${API}/v2/verify/${CHAIN}/${address}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stdJsonInput: bi.input, compilerVersion: bi.solcLongVersion, contractIdentifier: `${file}:${name}` }),
    });
    const body = await res.json().catch(() => ({}));
    if (!body.verificationId) { bad++; console.log(`  !    ${name} ${address} HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`); continue; }
    let job;
    for (let i = 0; i < 60; i++) {
      await sleep(3000);
      job = await fetch(`${API}/v2/verify/${body.verificationId}`).then((r) => r.json()).catch(() => ({}));
      if (job.isJobCompleted) break;
    }
    const m = job && job.contract && job.contract.match;
    if (m) console.log(`  ok   ${name} ${address} verified (${m})`);
    else { bad++; console.log(`  !    ${name} ${address} ${JSON.stringify((job && job.error) || job).slice(0, 300)}`); }
  }
  console.log(bad ? `${bad} not verified` : "All verified on Sourcify (Blockscout shows them as verified).");
  process.exit(bad ? 1 : 0);
})();
