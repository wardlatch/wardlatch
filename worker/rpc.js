// Wardlatch Worker. POST /rpc/mainnet (or /rpc/testnet) is relayed to the Robinhood Chain RPC, for visitors whose
// ISP blocks the RPC hostname: the site only uses it after the public RPC fails. Only read calls and signed
// transactions pass; nothing here holds a key. Every other request is served from the static site (./site);
// wrangler.jsonc runs this script for /rpc/* only.   Deploy from the WARDLATCH folder:  npx wrangler deploy
// Tried in order: the official RPC rate-limits Cloudflare's shared egress IPs hard, so on 429/5xx/network errors
// the relay moves on to public mirrors of the same chain.
const UPSTREAM = {
  mainnet: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com", "https://robinhood.drpc.org"],
  testnet: ["https://rpc.testnet.chain.robinhood.com"],
};
const ALLOWED = new Set([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_call",
  "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode",
  "eth_getTransactionCount", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getLogs",
  "eth_sendRawTransaction", "eth_getStorageAt", "web3_clientVersion", "eth_syncing",
]);
const MAX_BODY = 64 * 1024, MAX_BATCH = 25;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
const rpcErr = (id, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message } });

async function rpc(request, net, env = {}) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  // Optional private upstream (e.g. an Alchemy/Chainstack URL with key) as a Worker secret RPC_MAINNET / RPC_TESTNET;
  // the public RPC rate-limits Cloudflare's shared egress IPs hard.
  if (!UPSTREAM[net]) return json({ error: "unknown network" }, 404);
  const ups = [env[`RPC_${net.toUpperCase()}`], ...UPSTREAM[net]].filter(Boolean);
  if (request.method !== "POST") return json({ error: "POST a JSON-RPC request" }, 405);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: "request too large" }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json(rpcErr(null, "invalid JSON"), 400); }
  const calls = Array.isArray(body) ? body : [body];
  if (!calls.length || calls.length > MAX_BATCH) return json(rpcErr(null, "batch size"), 400);
  const bad = calls.find((c) => !c || typeof c.method !== "string" || !ALLOWED.has(c.method));
  if (bad) return json(Array.isArray(body) ? calls.map((c) => rpcErr(c && c.id, "method not allowed")) : rpcErr(bad && bad.id, "method not allowed"), 200);

  // Short edge cache for hot reads: the upstream rate-limits Cloudflare's shared egress IPs, so every visitor
  // asking for the same block number or vault state within a few seconds shares one upstream call.
  const ttl = Math.min(...calls.map(cacheTtl));
  const cache = caches.default;
  let key = null;
  if (ttl > 0) {
    const norm = JSON.stringify(calls.map((c) => [c.method, c.params ?? []]));
    const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(net + norm)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    key = new Request(`https://rpc-cache.wardlatch.xyz/${net}/${h}`);
    const hit = await cache.match(key);
    if (hit) return reply(withIds(await hit.json(), calls, Array.isArray(body)), 200, "HIT");
  }

  // Rate limits and upstream hiccups: move to the next upstream, then go round once more after a short pause
  // (a signed transaction is safe to re-send as is).
  let r, out;
  outer: for (let round = 0; round < 2; round++) {
    for (const up of ups) {
      try {
        r = await fetch(up, { method: "POST", headers: { "content-type": "application/json" }, body: text });
        if (r.status === 200) {
          const peek = await r.clone().json().catch(() => null);
          const items = Array.isArray(peek) ? peek : [peek];
          // some mirrors answer rate limits with HTTP 200 and a JSON-RPC error: treat those as a miss too
          if (peek && !items.some((x) => x && x.error && /rate|too many|limit/i.test(String(x.error.message)))) break outer;
        } else if (r.status !== 429 && r.status < 500) break outer;
      } catch { r = null; }
    }
    if (round === 0) await new Promise((s) => setTimeout(s, 400 + Math.random() * 400));
  }
  if (!r) return json(rpcErr(null, "upstream unreachable"), 502);
  if (r.status !== 200) return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
  try { out = await r.json(); } catch { return json(rpcErr(null, "bad upstream response"), 502); }
  if (Array.isArray(out) && Array.isArray(body)) {
    // batch answers may come back in any order: store them in request order so cached hits map by position
    const byId = new Map(out.map((x) => [JSON.stringify(x && x.id), x]));
    if (calls.every((c) => byId.has(JSON.stringify(c.id)))) out = calls.map((c) => byId.get(JSON.stringify(c.id)));
    else key = null;
  }
  const items = Array.isArray(out) ? out : [out];
  if (key && items.every((x) => x && !x.error && x.result !== undefined && x.result !== null)) {
    await cache.put(key, new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${ttl}` } }));
  }
  return reply(out, 200, key ? "MISS" : "BYPASS");
}

// Seconds a call may be served from cache (0 = never). Reads at "latest" only for a moment; fixed blocks longer.
function cacheTtl(c) {
  const p = Array.isArray(c.params) ? c.params : [];
  switch (c.method) {
    case "eth_chainId": case "net_version": return 3600;
    case "eth_blockNumber": return 2;
    case "eth_gasPrice": case "eth_maxPriorityFeePerGas": case "eth_feeHistory": return 5;
    case "eth_getBlockByNumber": return /^0x/.test(p[0]) ? 60 : 2;
    case "eth_call": case "eth_getBalance": case "eth_getCode": case "eth_getStorageAt": {
      if (c.method === "eth_call" && p.length > 2) return 0; // state overrides (rescue dry run): never cache
      const tag = c.method === "eth_getStorageAt" ? p[2] : p[1];
      return tag === undefined || tag === "latest" || tag === "pending" ? 3 : /^0x/.test(tag) ? 60 : 0;
    }
    case "eth_getLogs": return 4;
    default: return 0; // sendRawTransaction, receipts, nonces, estimateGas, …
  }
}
function withIds(cached, calls, isBatch) {
  const arr = Array.isArray(cached) ? cached : [cached];
  const out = calls.map((c, i) => ({ ...arr[i], id: c.id ?? null }));
  return isBatch ? out : out[0];
}
const reply = (body, status, cacheState) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-rpc-cache": cacheState, ...CORS } });

export default {
  async fetch(request, env) {
    const m = new URL(request.url).pathname.match(/^\/rpc\/([a-z]+)\/?$/);
    if (m) return rpc(request, m[1], env);
    return env.ASSETS.fetch(request);
  },
};
