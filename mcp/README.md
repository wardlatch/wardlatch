# @wardlatch/mcp

An MCP server (stdio) that lets an AI agent work a [Wardlatch](https://wardlatch.xyz) vault on Robinhood
Chain: read its permissions, dry-run swaps and swap through Uniswap v3 or a Pons token's v4 pool.

**The agent can only act inside the limits the vault owner set in the WardGate**: an agent lease, the
allowed adapter and pools, a spending cap per token per period and a minimum price per pair. The Gate
enforces them on chain; this server only asks. Output always goes back to the vault. The owner can pause
the vault or revoke the agent at any time.

> Wardlatch is **unaudited**. Only put in a vault what you can afford to lose.

## Tools

| Tool | What it does |
|---|---|
| `ward_permissions` | Lease (until / expired), paused, adapter allowed, allowed pools, caps per token (limit / used / left / reset), price floors |
| `ward_vault` | Owner, paused, PQ lock, timelock delay, exit address, ETH / WETH / USDG balances |
| `ward_balances` | Balances of any tokens held by the vault |
| `ward_simulate` | Dry run of a swap: would the Gate accept it, and if not, why (in plain English). Sends nothing |
| `ward_swap` | v3: `tokenIn`, `tokenOut` (`ETH`, `WETH`, `USDG` or an address), `fee`, `amountIn`, `minOut?` · v4: `token` (Pons token), `direction` (`buy` = ETH -> token, `sell`), `amountIn`, `minOut?`. Always simulates first and refuses without sending if it would fail |
| `ward_trigger` | Trigger a due module run (default: DCA). Simulates first |

Amounts are human units (`"0.05"`).

## Configuration (environment)

| Variable | |
|---|---|
| `WARD_VAULT` | **required** vault address |
| `WARD_AGENT_KEY_FILE` | path to a file holding the agent's private key (hex). On macOS/Linux the server refuses to start if the file is world-readable: `chmod 600`. The key is never printed. Without it, set `WARD_AGENT=<address>` for a read-only server |
| `WARD_NETWORK` | `mainnet` (default) or `local` |
| `WARD_RPC_URL` | default `https://rpc.mainnet.chain.robinhood.com` (`http://127.0.0.1:8575` for `local`) |
| `WARD_DEPLOYMENTS` | optional deployments JSON. On mainnet the Wardlatch addresses are built in (from `@wardlatch/sdk` `MAINNET`); in a checkout it reads `../chain/deployments/4663.json`, or `fork-4663.json` for `local` |
| `WARD_GATE`, `WARD_ADAPTER`, `WARD_DCA` | explicit contract addresses (override the deployments file) |
| `WARD_FROM_BLOCK` | optional: scan Gate events from this block so `ward_permissions` lists every market / cap the owner set |

Use a dedicated agent wallet holding only a little ETH for gas. The agent wallet never receives the
vault's funds.

## Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "wardlatch": {
      "command": "npx",
      "args": ["-y", "@wardlatch/mcp"],
      "env": {
        "WARD_VAULT": "0xYourVault",
        "WARD_AGENT_KEY_FILE": "/Users/you/.wardlatch/agent.key"
      }
    }
  }
}
```

From a checkout instead of npm: `"command": "node", "args": ["/path/to/wardlatch/mcp/bin/wardlatch-mcp.js"]`.

## Claude Code (`.mcp.json` in your project, or `claude mcp add`)

```json
{
  "mcpServers": {
    "wardlatch": {
      "command": "npx",
      "args": ["-y", "@wardlatch/mcp"],
      "env": {
        "WARD_VAULT": "0xYourVault",
        "WARD_AGENT_KEY_FILE": "/home/you/.wardlatch/agent.key"
      }
    }
  }
}
```

```sh
claude mcp add wardlatch -e WARD_VAULT=0xYourVault -e WARD_AGENT_KEY_FILE=$HOME/.wardlatch/agent.key -- npx -y @wardlatch/mcp
```

## Owner checklist (before giving an agent this server)

In one `vault.run` batch (the site does this, or `gateCalls()` from `@wardlatch/sdk`):
`setAgent(agent, until)`, `setAdapter(agent, adapter, true)`, `setMarket(adapter, marketId, true)` for each
pool, `setCap(agent, token, limit, period)` for every token the agent may spend, `setMinRate(in, out, rate)`
for every pair it may swap. Missing cap or floor = refused (fail-closed).

## Test

```sh
npm install
node test/e2e.js
```

Creates a vault as hardhat account #0 on a local mainnet fork, writes the agent rules for account #1,
then spawns this server and talks raw JSON-RPC 2.0 to it over stdio (initialize, tools/list, tools/call):
permissions, an over-cap swap (refused, nothing sent), a disallowed pool, a v3 ETH -> USDG swap and a v4
ETH -> Pons token swap. It uses the shared fork on `127.0.0.1:8575` if it still works, otherwise starts a
private fresh fork on `:8576` (see `../sdk/README.md`).
