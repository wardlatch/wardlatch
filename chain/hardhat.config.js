require("@nomicfoundation/hardhat-toolbox");
const fs = require("fs");
const path = require("path");

// Tiny .env loader (no extra dependency). Never commit .env.
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

// Some ISPs hijack plain DNS for the RPC host, which breaks TLS ("certificate has expired").
// With USE_DOH=1, only the RPC hosts are resolved through Cloudflare DNS-over-HTTPS.
// Affects this Node process only.
const rpcUrls = [process.env.TESTNET_RPC_URL, process.env.MAINNET_RPC_URL, process.env.MAINNET_LOGS_RPC_URL].filter(Boolean);
if (process.env.USE_DOH === "1" && rpcUrls.length) {
  const dns = require("dns");
  const https = require("https");
  // RPC hosts plus the explorers (source verification goes to their API)
  const hosts = new Set([...rpcUrls.map((u) => new URL(u).hostname), "explorer.testnet.chain.robinhood.com", "robinhoodchain.blockscout.com"]);
  const origLookup = dns.lookup;
  const cache = new Map();
  // Several DoH resolvers, tried in order: 1.1.1.1 sometimes times out on this network.
  const RESOLVERS = [
    { host: "1.1.1.1", path: "/dns-query", sni: "cloudflare-dns.com" },
    { host: "1.0.0.1", path: "/dns-query", sni: "cloudflare-dns.com" },
    { host: "8.8.8.8", path: "/resolve", sni: "dns.google" },
  ];
  const ask = (r, host) => new Promise((resolve, reject) => {
    const req = https.get({ host: r.host, servername: r.sni, path: `${r.path}?name=${host}&type=A`, headers: { accept: "application/dns-json" }, timeout: 8000 }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => {
        try {
          const ips = (JSON.parse(b).Answer || []).filter((a) => a.type === 1).map((a) => a.data);
          ips.length ? resolve(ips) : reject(new Error("no A record for " + host));
        } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("DoH timeout " + r.host)));
    req.on("error", reject);
  });
  const resolveDoh = async (host, cb) => {
    const hit = cache.get(host);
    if (hit && hit.exp > Date.now()) return cb(null, hit.ips);
    let lastErr;
    for (const r of RESOLVERS) {
      try {
        const ips = await ask(r, host);
        cache.set(host, { ips, exp: Date.now() + 60_000 });
        return cb(null, ips);
      } catch (e) { lastErr = e; }
    }
    cb(lastErr);
  };
  dns.lookup = function (host, options, callback) {
    if (typeof options === "function") { callback = options; options = {}; }
    if (typeof options === "number") options = { family: options };
    if (!hosts.has(host)) return origLookup.call(dns, host, options, callback);
    resolveDoh(host, (err, ips) => {
      if (err) return callback(err);
      if (options && options.all) return callback(null, ips.map((address) => ({ address, family: 4 })));
      callback(null, ips[0], 4);
    });
  };
}

const networks = {
  // Local dev chain: `npx hardhat node --port 8575`, then `npm run deploy:local`.
  local: { url: "http://127.0.0.1:8575", chainId: 4663 }, // scripts/node.js: a fork of mainnet
};
// FORK_URL=https://rpc.mainnet.chain.robinhood.com runs tests on an in-process fork of mainnet (nothing is sent).
if (process.env.FORK_URL) {
  networks.hardhat = { chainId: 4663, forking: { url: process.env.FORK_URL, ...(process.env.FORK_BLOCK ? { blockNumber: Number(process.env.FORK_BLOCK) } : {}) } };
}
if (process.env.TESTNET_RPC_URL) {
  networks.testnet = {
    url: process.env.TESTNET_RPC_URL,
    chainId: 46630,
    accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
  };
}
// Mainnet stays disabled until the testnet run is checked and ENABLE_MAINNET=1 is set on purpose.
if (process.env.MAINNET_RPC_URL && process.env.ENABLE_MAINNET === "1") {
  networks.mainnet = {
    url: process.env.MAINNET_RPC_URL,
    chainId: 4663,
    // Mainnet has its own key variable: DEPLOYER_PRIVATE_KEY is the testnet key (exposed, never for mainnet).
    accounts: process.env.MAINNET_DEPLOYER_PRIVATE_KEY ? [process.env.MAINNET_DEPLOYER_PRIVATE_KEY] : [],
  };
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.26",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun", viaIR: true },
  },
  networks,
  // Source verification on the Robinhood Chain explorers (Blockscout, no API key): scripts/verify.js
  etherscan: {
    apiKey: { testnet: "blockscout", mainnet: "blockscout" },
    customChains: [
      { network: "testnet", chainId: 46630, urls: { apiURL: "https://explorer.testnet.chain.robinhood.com/api", browserURL: "https://explorer.testnet.chain.robinhood.com" } },
      { network: "mainnet", chainId: 4663, urls: { apiURL: "https://robinhoodchain.blockscout.com/api", browserURL: "https://robinhoodchain.blockscout.com" } },
    ],
  },
  sourcify: { enabled: false },
};
