<p align="center"><img src="site/og.png" alt="Wardlatch" width="720"></p>

# Wardlatch

**A post-quantum modular vault for AI agents on Robinhood Chain.**
Your agent runs the vault. You hold the latch.

An AI agent never gets your private key. It gets a **lease** on your vault: which markets it may trade,
how much per period, the lowest price it may accept and when the lease ends. Every agent action passes
one admin-less contract, the **WardGate**, which checks those rules on chain. With the optional
**post-quantum lock** on, every owner command also needs a hash-based signature (RFC 8554 HSS/LMS)
from a 24-word phrase.

- Site and app: https://wardlatch.xyz
- X: https://x.com/Wardlatch · Telegram: https://t.me/wardlatch

> **Unaudited.** The contracts are source-verified but have not had an external audit. Deposits through
> the app are capped per vault. Only put in a vault what you can afford to lose.

## Mainnet (Robinhood Chain, chain id 4663)

| Contract | Address |
|---|---|
| WardFactory | [`0x36F09f870b9BEF75f1aE79cA2813EE3282cD35b4`](https://robinhoodchain.blockscout.com/address/0x36F09f870b9BEF75f1aE79cA2813EE3282cD35b4) |
| WardGate | [`0xd4E469490aCe19A9F9474067B160bf1C2C1b0feb`](https://robinhoodchain.blockscout.com/address/0xd4E469490aCe19A9F9474067B160bf1C2C1b0feb) |
| WardVault (implementation) | [`0x9474A07A1bad4Eb0d0b3E15e1b9c6dE4bDd474af`](https://robinhoodchain.blockscout.com/address/0x9474A07A1bad4Eb0d0b3E15e1b9c6dE4bDd474af) |
| UniswapAdapter | [`0x5a0Fd9986793775F3c1027f5e7015EAfF556bedD`](https://robinhoodchain.blockscout.com/address/0x5a0Fd9986793775F3c1027f5e7015EAfF556bedD) |
| DcaModule | [`0xF58273B672fc80627735253b52b9E270c23f9da8`](https://robinhoodchain.blockscout.com/address/0xF58273B672fc80627735253b52b9E270c23f9da8) |
| WardDepositRouter | [`0x29c0B1E3733Ba797c8Cdf789ae4408306664A643`](https://robinhoodchain.blockscout.com/address/0x29c0B1E3733Ba797c8Cdf789ae4408306664A643) |
| WardFeeSplitter | [`0x32C401a992Baa0EA271C17f61B2d675B7A7525Ce`](https://robinhoodchain.blockscout.com/address/0x32C401a992Baa0EA271C17f61B2d675B7A7525Ce) |
| Research vault | [`0x712974AFb35e61FD2839994eefEeE268B377a551`](https://robinhoodchain.blockscout.com/address/0x712974AFb35e61FD2839994eefEeE268B377a551) |
| WardBuybackBurner | deployed after $WRDL launches |

All addresses are also in [`chain/deployments/4663.json`](chain/deployments/4663.json).

## How it works

```
AI agent ──(lease)──▶ WardGate ──▶ your WardVault
                       │  no admin. Checks: lease, adapter, market,
                       │  cap per period, price floor, approvals back to 0
owner ─────────────────┴──▶ pause · revoke · exit · timelock · post-quantum lock
```

- **WardVault**: a small, non-upgradeable account (EIP-1167 clone). Owner commands are signed by the
  owner's wallet and, with the PQ lock on, by an HSS key (2 levels of `LMS_SHA256_M32_H10` /
  `LMOTS_SHA256_N32_W4`, 1,048,576 commands per key). Optional timelock; exits (pause, revoke, send to the
  exit address) always skip it.
- **WardGate**: the only path an agent or module has to the vault's funds. Swap output must land back in
  the vault, and every ERC-20 / Permit2 allowance is checked back to zero.
- **UniswapAdapter**: exact-input swaps through the Uniswap Universal Router (v3 pools and v4 pools,
  including Pons token pools).
- **DcaModule**: scheduled buys that any keeper can trigger, under the module's own caps.
- **WardDepositRouter / WardFeeSplitter**: app deposits pay 0.1% (max 0.5%, raises need 7 days notice):
  70% buys $WRDL and burns it, 30% funds post-quantum research.

## Repository

| Folder | |
|---|---|
| [`chain/`](chain) | Solidity contracts, Hardhat tests (unit + mainnet fork), deploy, preflight, read-back and verify scripts. Runbook: [`chain/MAINNET.md`](chain/MAINNET.md) |
| [`sdk/`](sdk) | [`@wardlatch/sdk`](https://www.npmjs.com/package/@wardlatch/sdk): agent-side client (read limits, encode swaps, simulate, execute) |
| [`mcp/`](mcp) | [`@wardlatch/mcp`](https://www.npmjs.com/package/@wardlatch/mcp): MCP server so an AI agent can trade a vault inside its limits |
| [`site/`](site) | wardlatch.xyz: static site and app (no build step) |
| [`worker/`](worker) | optional Cloudflare Worker with an RPC relay |

## Quick start

Give an agent a vault through MCP:

```sh
npx -y @wardlatch/mcp   # env: WARD_VAULT=0x… WARD_AGENT_KEY_FILE=~/.wardlatch/agent.key
```

See [`mcp/README.md`](mcp/README.md) for Claude Desktop / Claude Code config and the owner checklist.

Run the contract tests:

```sh
cd chain
npm install
npx hardhat test                                                    # unit tests
FORK_URL=https://rpc.mainnet.chain.robinhood.com npx hardhat test test/fork/uniswap.fork.js
```

Develop the SDK and MCP server together (npm workspaces link them):

```sh
npm install
npm test -w sdk
```

## Security

Found a bug? Please report it privately via a direct message to [@Wardlatch](https://x.com/Wardlatch) or
through GitHub's private vulnerability reporting on this repository, not in a public issue.

## License

[MIT](LICENSE)
