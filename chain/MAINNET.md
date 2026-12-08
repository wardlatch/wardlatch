# Wardlatch — mainnet runbook (you run it; nothing here runs by itself)

Chain: Robinhood Chain mainnet, chain id 4663. Explorer: https://robinhoodchain.blockscout.com
Status: **unaudited**. Launch with deposit caps (1 ETH / 1 WETH / 2,500 USDG per vault) and say so publicly.

## Quick path (recommended): one command
1. Copy `chain\.env.example` to `chain\.env` and fill it in (deployer key, owners, optional research PQ key; see below).
2. Fund the deployer with about **0.01 ETH** on Robinhood Chain (the full deploy is ~8.7M gas; at 0.02 gwei that is well under 0.001 ETH, the rest is headroom).
3. Run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File tools\mainnet-deploy.ps1
   ```
   It runs the tests, then a preflight that sends nothing, then asks you to type `DEPLOY`. After that it deploys (and resumes by itself if the RPC drops: nothing is deployed twice), reads every contract back to check the wiring, verifies the source on Blockscout, writes the production site config and builds `wardlatch-site.zip`. Log: `logs\mainnet-deploy-*.log`.
4. Upload `wardlatch-site.zip` to the Cloudflare Pages project.
5. If `ROUTER_OWNER` is not the deployer: from that wallet, call `acceptOwnership()` on the deposit router (Blockscout → contract → Write contract).

The same flow was rehearsed on a mainnet fork with `-Rehearsal` (2026-12-08): all steps passed, 8,595,424 gas.

## Filling in `.env`
- **Deployer**: a fresh wallet used only for this. Its key stays in `.env` on your computer.
- `ROUTER_OWNER`: can lower the fee, raise it after 7 days' notice (max 0.5%), set deposit caps. Use a separate wallet you keep safe.
- `RESEARCH_OWNER`: owner of the research vault (30% of fees).
- `RESEARCH_PQ_ID` / `RESEARCH_PQ_ROOT` (optional, recommended): lock the research vault with a post-quantum key from birth. Make a 24-word phrase in the app ("Create a vault" → "Lock with a post-quantum key" → "Generate a new phrase"), write it on paper, close the dialog without creating, then run `node scripts/pq-key.js` in `chain` and paste the phrase. It prints both lines. Leave them empty to lock it later from the app's Safety tab.
- `BURNER_OWNER` is set later (step 6), when $WRDL launches.
- If your ISP breaks the RPC host ("certificate has expired"), add `USE_DOH=1`.

## Manual path (same steps, one by one, from `WARDLATCH\chain`)
```powershell
npx hardhat test test/lms.test.js test/vault.test.js
```
```powershell
npx hardhat run scripts/preflight.js --network mainnet
```
```powershell
npx hardhat run scripts/deploy.js --network mainnet
```
```powershell
npx hardhat run scripts/check-deploy.js --network mainnet
```
```powershell
npx hardhat run scripts/verify.js --network mainnet
```
`deploy.js` writes `deployments/4663.json` and refuses to run again once it exists. If it stops half-way, run it again: it resumes from `deployments/4663.partial.json`.

## 4. Point the site at mainnet
```powershell
npm run config:prod
```
```powershell
python ..\tools\make_zip.py
```
`site/js/config.js` now holds the mainnet addresses and `wardlatch-site.zip` is rebuilt. Upload it to Cloudflare Pages. (The one-command script already did this.)

## 5. Smoke test with a tiny amount (your own wallet)
In the app on mainnet: create a vault with the PQ lock → deposit 0.002 ETH through the router (check 0.1% fee arrived at the fee splitter) → add an agent with a 1-day lease, ETH cap 0.001, ETH/USDG 0.05% market and a floor a bit under the market price → run one tiny swap through the MCP server (`WARD_NETWORK=mainnet`) → pause → withdraw to your exit address.

## 6. After $WRDL launches on Pons
```powershell
$env:WARD_TOKEN="0x..."; npx hardhat run scripts/deploy-burner.js --network mainnet; npx hardhat run scripts/verify.js --network mainnet
```
This deploys the buyback burner for the token's Pons ETH pool and sets it on the fee splitter (one time only). Then `npm run config:prod` and re-upload the site.
Weekly: `distribute(ETH)` on the fee splitter (anyone can), then `buyAndBurn(ethIn, minOut)` on the burner from `BURNER_OWNER` with a sane `minOut`.

## What the owners can and cannot do
- Factory, Gate, vaults, adapter, DCA module, fee splitter: **no owner, no upgrade.**
- Deposit router owner: caps, fee down at once, fee up only after 7 days and never above 0.5%. Cannot touch vault funds.
- Burner owner: when to buy and the minimum accepted; cannot send ETH or tokens anywhere except buying $WRDL and burning it (and swapping fee tokens to ETH into the burner itself).
- Fee splitter: burner set once by the deployer, then fixed.
