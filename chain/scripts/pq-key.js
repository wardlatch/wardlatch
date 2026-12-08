// Prints the post-quantum key id and root for a 24-word phrase, for RESEARCH_PQ_ID / RESEARCH_PQ_ROOT in .env.
// Runs on this computer only and sends nothing.   node scripts/pq-key.js
// Make the phrase in the app ("Create a vault" -> "Lock with a post-quantum key" -> "Generate a new phrase"),
// write it on paper, then paste it here. The same phrase later unlocks the research vault in the app.
const crypto = require("crypto");
const readline = require("readline");
const hss = require("../lib/hss");
hss.setSha256((b) => new Uint8Array(crypto.createHash("sha256").update(b).digest()));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question("24-word phrase: ", (phrase) => {
  rl.close();
  const words = phrase.trim().split(/\s+/);
  if (words.length !== 24) { console.error(`expected 24 words, got ${words.length}`); process.exit(1); }
  const key = hss.fromPhrase(phrase);
  key.build();
  console.clear();
  console.log("Put these two lines in chain/.env:\n");
  console.log("RESEARCH_PQ_ID=0x" + hss.hex(key.id).replace(/^0x/, ""));
  console.log("RESEARCH_PQ_ROOT=0x" + hss.hex(key.root).replace(/^0x/, ""));
});
