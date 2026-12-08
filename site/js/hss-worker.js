// Wardlatch post-quantum key worker. Builds the HSS key from a 24-word phrase and signs owner commands
// off the main thread (tree builds take seconds). The phrase and key live only in this worker's memory.
/* global WardHSS */
importScripts('hss.js');

let cur = null; // { phrase, key }

function keyFor(phrase, id, stage) {
  const norm = String(phrase).trim().toLowerCase().split(/\s+/).join(' ');
  if (!cur || cur.phrase !== norm) cur = { phrase: norm, key: WardHSS.fromPhrase(norm) };
  const k = cur.key;
  if (!k.top.nodes) {
    let last = -1;
    k.build((p) => {
      const pct = Math.floor(p * 100);
      if (pct !== last) { last = pct; postMessage({ id, progress: p, stage: stage || 'Building your post-quantum key' }); }
    });
  }
  return k;
}

self.onmessage = (e) => {
  const { id, cmd } = e.data || {};
  try {
    if (cmd === 'key') {
      const k = keyFor(e.data.phrase, id);
      postMessage({ id, result: { id: WardHSS.hex(k.id), root: WardHSS.hex(k.root) } });
    } else if (cmd === 'sign') {
      const index = Number(e.data.index);
      const msg = WardHSS.fromHex(e.data.message);
      if (msg.length !== 32) throw new Error('message must be 32 bytes');
      const k = keyFor(e.data.phrase, id);
      if (e.data.root && WardHSS.hex(k.root).toLowerCase() !== String(e.data.root).toLowerCase()) {
        throw new Error('This phrase does not match the vault\'s post-quantum key.');
      }
      const q0 = Math.floor(index / 1024);
      const child = k.child(q0);
      if (!child.nodes) {
        let last = -1;
        child.build((p) => {
          const pct = Math.floor(p * 100);
          if (pct !== last) { last = pct; postMessage({ id, progress: p, stage: 'Preparing signing keys ' + (q0 * 1024) + '–' + (q0 * 1024 + 1023) }); }
        });
      }
      const sig = k.sign(index, msg);
      // self-check before anything leaves the worker
      const [ok, idx] = WardHSS.verifyHss(k.publicKey, msg, sig);
      if (!ok || idx !== index) throw new Error('Post-quantum signature self-check failed.');
      postMessage({ id, result: { sig: WardHSS.hex(sig) } });
    } else if (cmd === 'forget') {
      cur = null;
      postMessage({ id, result: true });
    } else {
      throw new Error('unknown command ' + cmd);
    }
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};
