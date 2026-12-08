// Local chain for the web app: an in-process fork of Robinhood Chain mainnet on 127.0.0.1:8575 (chain id 4663).
// Local mainnet fork for development. Nothing is ever sent to mainnet.
const { spawn } = require("child_process");
const path = require("path");
const dir = path.join(__dirname, "..");
const cli = path.join(dir, "node_modules", "hardhat", "internal", "cli", "bootstrap.js");
// The public RPC's firewall sometimes refuses Hardhat's own (Rust) HTTP client with 403 while plain fetch works,
// so by default the fork reads mainnet through the local relay in ../serve.js (launch "wardlatch", port 5580).
// Set FORK_URL to fork straight from another RPC.
const env = { ...process.env, FORK_URL: process.env.FORK_URL || "http://127.0.0.1:5580/rpc/mainnet" };
const p = spawn(process.execPath, [cli, "node", "--port", "8575", "--hostname", "127.0.0.1"], { cwd: dir, stdio: "inherit", env });
p.on("exit", (c) => process.exit(c || 0));
