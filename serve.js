// Server statis kecil untuk pratinjau WARDLATCH: node WARDLATCH/serve.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.PORT || 5580;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.md': 'text/markdown; charset=utf-8',
};

// Relay lokal /rpc/<net> (sama seperti Pages Function) untuk ISP yang memblokir host RPC
const UPSTREAM = { mainnet: 'https://rpc.mainnet.chain.robinhood.com', testnet: 'https://rpc.testnet.chain.robinhood.com' };

http.createServer((req, res) => {
  const m = req.url.match(/^\/rpc\/(mainnet|testnet)\b/);
  if (m && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', async () => {
      try {
        const r = await fetch(UPSTREAM[m[1]], { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(await r.text());
      } catch (e) { res.writeHead(502); res.end(JSON.stringify({ error: String(e) })); }
    });
    return;
  }
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  else if (!path.extname(p) && fs.existsSync(path.join(ROOT, p + '.html'))) p += '.html';
  else if (!path.extname(p)) p += '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`WARDLATCH di http://localhost:${PORT}`));
