/* Wardlatch proof page: the mainnet test timeline and read-only live checks (chain + Sourcify). */
(function () {
  "use strict";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var CFG = window.WARD_CONFIG || {};
  var NET = (CFG.networks && CFG.networks.mainnet) || {};
  var EXP = CFG.explorer || "https://robinhoodchain.blockscout.com";
  var VAULT = "0x79f19b8489B1bf1D79B18526473eaC2525ADC6B0";
  var OWNER = "0x32670E0c3566E2B37E533F6A74D3d5dac8CA6fDE";
  var AGENT = "0xA44794c2d7cE73b89cCB3e782b271aa4DcE1842B";
  var ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
  // Gate storage slots for this vault + agent (checked against eth_getStorageAt): agentUntil[vault][agent]
  // and minRate[vault][ETH][USDG]. The refusal checks override them in the eth_call only; nothing is sent.
  var SLOT_LEASE = "0xfbb7887fac00acb5c4f34665361342f0f5e856770e5796e683bbd28e13a84c36";
  var SLOT_FLOOR = "0xfaaab69f71d33431998a6e680fc1eb62bba9787644a463a549adba6582b5d8a5";
  var EXT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"/></svg>';
  var short = function (a) { return a.slice(0, 6) + "…" + a.slice(-4); };

  // The 8 Dec 2026 mainnet test, in order. Hashes read back from the chain's logs.
  var STEPS = [
    { ok: true, t: "13:44", who: "owner", title: "Vault created by the factory", text: "The factory cloned a vault for the owner wallet at its predicted address.", ev: ["VaultCreated", "OwnerChanged"], tx: "0x3c052f679fd0a26bddaa0fea888c4411000d848ca88449b9dd2df451c7b3b902" },
    { ok: true, t: "14:40", who: "owner", title: "Deposit through the app", text: "0.0002 ETH through the deposit router. 0.0001998 ETH reached the vault and the 0.1% fee went to the fee splitter.", ev: ["Deposited"], tx: "0x336c96f1ebe636461b7a20d6cb7b8597b295fe9ac60e01c0074a3c240014d71f" },
    { ok: true, t: "14:42", who: "owner", title: "Withdrawal by the owner", text: "0.0001 ETH back to the owner wallet. No timelock was set, so it ran at once.", ev: ["Ran"], tx: "0xcc1bf7bf8a77b7599f95745dd2f408eac0fe3e303b72b643b30ce0cee456be3b" },
    { ok: true, t: "15:29", who: "owner", title: "Agent leased with limits", text: "A separate agent wallet got a 1-day lease, the Uniswap adapter, two ETH/USDG pools, a 0.0005 ETH daily cap and price floors in both directions, in one batch.", ev: ["AgentSet", "AdapterSet", "MarketSet ×2", "CapSet", "MinRateSet ×2"], tx: "0x4e838cf0ec95c66adc1646a11d1292b71409f93be6c27278c869144b30ff71c4" },
    { ok: true, t: "15:39", who: "agent", title: "Agent swap through the Gate", text: "Signed by the agent wallet, not the owner. 0.00005 ETH became 0.070734 USDG, above the 1,300 USDG per ETH floor. The output stayed in the vault.", ev: ["GateRan", "ActionRun"], tx: "0x908ffa932a71b623970e2f6fb654f16c2df30cfabe7a900ff2a7e63d8c9175fc" },
    { ok: true, t: "15:47", who: "owner", title: "Post-quantum lock turned on", text: "A new 24-word phrase built an HSS key in the browser; its root was set on the vault.", ev: ["PqKeySet"], tx: "0x69c0c5006f0a3ce7e070ebd35272dade806f12beac28f794c7a32739545446d7" },
    { ok: false, t: "any time", who: "owner", title: "Wallet alone: refused", text: "A withdrawal signed by the owner wallet without the post-quantum signature is refused with BadPq. This is a call, not a transaction: run it yourself in the live checks below.", ev: ["BadPq"], tx: null },
    { ok: true, t: "15:49", who: "owner + phrase", title: "Withdrawal signed with the phrase", text: "The same kind of withdrawal, now with the HSS signature, went through. The key's signature index moved from 0 to 1.", ev: ["Ran"], tx: "0xe083c9761e29b0de1f37ce452bc4fbe0e200e7aa6c8a6b2dc0059c7f20a93442" }
  ];

  function renderTimeline() {
    var box = $("#timeline"); if (!box) return;
    box.innerHTML = STEPS.map(function (s) {
      var link = s.tx ? '<a class="tx" href="' + EXP + "/tx/" + s.tx + '" target="_blank" rel="noopener" title="' + s.tx + '">' + short(s.tx) + EXT + "</a>"
        : '<a class="tx" href="#live">Run the check ↓</a>';
      return '<div class="step"><span class="ic ' + (s.ok ? "ok" : "no") + '">' + (s.ok ? "✓" : "✕") + "</span><div><h3>" + s.title + "</h3><p>" + s.text + '</p><div class="meta"><span>' + s.t + (s.t.indexOf(":") > 0 ? " UTC" : "") + "</span><span>" + s.who + "</span>" +
        s.ev.map(function (e) { return "<span>" + e + "</span>"; }).join("") + "</div></div>" + link + "</div>";
    }).join("");
    document.querySelectorAll("a[data-addr]").forEach(function (a) {
      var x = a.getAttribute("data-addr"); a.href = EXP + "/address/" + x; a.target = "_blank"; a.rel = "noopener"; a.textContent = short(x); a.title = x;
    });
  }

  // ---------- live checks ----------
  var rows = {};
  function row(id, label) {
    var el = document.createElement("div"); el.className = "chk"; el.innerHTML = "<i>·</i><span></span><code></code>";
    el.children[1].textContent = label; $("#checks").appendChild(el); rows[id] = el; return el;
  }
  function set(id, state, detail) {
    var el = rows[id]; el.className = "chk " + state;
    el.children[0].textContent = state === "ok" ? "✓" : state === "bad" ? "✕" : "…";
    el.children[2].textContent = detail || "";
  }
  // One JSON-RPC batch per endpoint: the public RPC rate-limits hard, so the whole check is a single request.
  // Tries the public RPC first, then the site's relay (/rpc/mainnet) for networks that block the RPC host.
  function endpoints() {
    return [NET.rpc, NET.rpcFallback ? new URL(NET.rpcFallback, location.href).href : null].filter(Boolean);
  }
  async function batch(url, reqs) {
    var ctl = new AbortController(), timer = setTimeout(function () { ctl.abort(); }, 20000);
    try {
      var body = reqs.map(function (r, i) { return { jsonrpc: "2.0", id: i + 1, method: r[0], params: r[1] }; });
      var res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var out = await res.json();
      if (!Array.isArray(out)) throw new Error("not a batch answer");
      var byId = {}; out.forEach(function (x) { byId[x.id] = x; });
      return reqs.map(function (r, i) { return byId[i + 1] || { error: { message: "missing answer" } }; });
    } finally { clearTimeout(timer); }
  }
  async function batchAny(reqs) {
    var urls = endpoints(), last;
    for (var i = 0; i < urls.length; i++) {
      for (var t = 0; t < 3; t++) {
        try { return { via: i ? "relay" : "public RPC", res: await batch(urls[i], reqs) }; }
        catch (e) { last = e; if (!/HTTP 429|HTTP 5/.test(String(e && e.message))) break; await new Promise(function (s) { setTimeout(s, 800 * (t + 1)); }); }
      }
    }
    throw last || new Error("no RPC");
  }

  async function run() {
    var btn = $("#run"); btn.disabled = true; $("#checks").innerHTML = ""; rows = {};
    var C = NET.contracts || {};
    var names = Object.keys(C).filter(function (k) { return typeof C[k] === "string" && /^0x[0-9a-fA-F]{40}$/.test(C[k]); });
    row("rpc", "Connected to Robinhood Chain (chain id 4663)");
    var clones = names.filter(function (k) { return k === "researchVault"; });
    var srcNames = names.filter(function (k) { return clones.indexOf(k) < 0; });
    row("code", "Contract code exists at every listed address (" + names.length + ")");
    row("src", "Source verified on Sourcify, exact match (" + srcNames.length + ")");
    row("clone", "Research vault is a clone of the verified vault implementation");
    row("vault", "Test vault was made by the Wardlatch factory");
    row("pq", "Test vault has the post-quantum lock on");
    row("refuse", "Owner wallet alone cannot withdraw (expect BadPq)");
    row("cap", "Agent swap over its daily cap is refused (expect CapExceeded)");
    row("floor", "Agent swap below the price floor is refused (expect BelowMinRate)");
    row("market", "Agent swap in a pool the owner did not allow is refused (expect MarketNotAllowed)");
    row("nocap", "Agent spending a token with no cap is refused (expect NoCap)");
    Object.keys(rows).forEach(function (k) { set(k, "run", "checking…"); });
    // Sourcify does not need the chain RPC, so it runs even when the RPC is blocked
    Promise.all(srcNames.map(function (k) {
      return fetch("https://sourcify.dev/server/v2/contract/4663/" + C[k]).then(function (r) { return r.ok ? r.json() : {}; }).then(function (j) { return j.match === "exact_match"; }).catch(function () { return null; });
    })).then(function (res) {
      if (res.every(function (x) { return x === null; })) { set("src", "bad", "could not reach sourcify.dev"); return; }
      var n = res.filter(Boolean).length;
      var miss = srcNames.filter(function (k, i) { return !res[i]; });
      set("src", n === srcNames.length ? "ok" : "bad", n + " of " + srcNames.length + " exact match" + (miss.length ? " · not: " + miss.join(", ") : ""));
    });
    var A = window.WARD_ABI;
    var fI = new ethers.Interface(A.WardFactory), vI = new ethers.Interface(A.WardVault);
    var runData = vI.encodeFunctionData("run", [[{ target: OWNER, value: 10n ** 13n, data: "0x" }], "0x"]);
    var reqs = [["eth_chainId", []], ["eth_blockNumber", []]]
      .concat(names.map(function (k) { return ["eth_getCode", [C[k], "latest"]]; }))
      .concat([
        ["eth_call", [{ to: C.factory, data: fI.encodeFunctionData("isVault", [VAULT]) }, "latest"]],
        ["eth_call", [{ to: VAULT, data: vI.encodeFunctionData("pqLocked", []) }, "latest"]],
        ["eth_call", [{ to: VAULT, data: vI.encodeFunctionData("pqNext", []) }, "latest"]],
        ["eth_call", [{ from: OWNER, to: VAULT, data: runData }, "latest"]]
      ]);
    // Agent refusals: gate.execute from the agent wallet as an eth_call. The vault is given 1 ETH and the agent's
    // lease is kept open in the simulation (the test vault holds dust and the lease ran for one day).
    var gI = new ethers.Interface(A.WardGate), co = ethers.AbiCoder.defaultAbiCoder();
    var pad = function (n) { return ethers.zeroPadValue(ethers.toBeHex(n), 32); };
    var swap = function (tin, tout, fee, amt) { return co.encode(["uint8", "bytes"], [0, co.encode(["tuple(address,address,uint24,uint256,uint256)"], [[tin, tout, fee, amt, 0n]])]); };
    var lease = {}; lease[SLOT_LEASE] = pad(4102444800n);
    var withFloor = Object.assign({}, lease); withFloor[SLOT_FLOOR] = pad(1500n * 10n ** 24n); // 1,500 USDG per ETH
    var ov = function (diff, funded) { var o = {}; o[C.gate] = { stateDiff: diff }; if (funded) o[VAULT] = { balance: "0xde0b6b3a7640000" }; return o; };
    var agentCall = function (data, o) { return ["eth_call", [{ from: AGENT, to: C.gate, data: gI.encodeFunctionData("execute", [VAULT, [[C.uniswapAdapter, data]]]) }, "latest", o]]; };
    var AG = [
      ["cap", "CapExceeded", agentCall(swap(ETH, USDG, 500, 2n * 10n ** 15n), ov(lease, true))],
      ["floor", "BelowMinRate", agentCall(swap(ETH, USDG, 500, 4n * 10n ** 14n), ov(withFloor, true))],
      ["market", "MarketNotAllowed", agentCall(swap(ETH, USDG, 3000, 10n ** 13n), ov(lease, false))],
      ["nocap", "NoCap", agentCall(swap(USDG, ETH, 500, 50000n), ov(lease, false))]
    ];
    var agBase = reqs.length;
    reqs = reqs.concat(AG.map(function (x) { return x[2]; }));
    var got;
    try { got = await batchAny(reqs); } catch (e) {
      Object.keys(rows).forEach(function (k) { if (k !== "src") set(k, "bad", "skipped: no RPC answer"); });
      set("rpc", "bad", "RPC unreachable or rate-limited: try again in a minute");
      $("#live-when").textContent = "RPC did not answer";
      btn.disabled = false; btn.textContent = "Run again"; return;
    }
    try {
      var r = got.res, ok = function (x) { return x && !x.error; };
      var cid = ok(r[0]) ? parseInt(r[0].result, 16) : 0;
      set("rpc", cid === 4663 ? "ok" : "bad", "chain " + cid + " · block " + parseInt(r[1].result, 16).toLocaleString("en-US") + " · via " + got.via);

      var codes = names.map(function (k, i) { var x = r[2 + i]; return ok(x) ? x.result : null; });
      var missing = names.filter(function (k, i) { return !codes[i] || codes[i] === "0x"; });
      set("code", missing.length ? "bad" : "ok", missing.length ? "missing: " + missing.join(", ") : names.length + " of " + names.length + " have code");

      var impl = C.vaultImplementation.slice(2).toLowerCase();
      var rcode = String(codes[names.indexOf("researchVault")] || "").toLowerCase();
      var isClone = rcode === "0x363d3d373d3d3d363d73" + impl + "5af43d82803e903d91602b57fd5bf3";
      set("clone", isClone ? "ok" : "bad", isClone ? "EIP-1167 clone → " + short(C.vaultImplementation) : "unexpected code");

      var base = 2 + names.length;
      var isV = ok(r[base]) && fI.decodeFunctionResult("isVault", r[base].result)[0];
      set("vault", isV ? "ok" : "bad", "isVault(" + short(VAULT) + ") = " + !!isV);

      var locked = ok(r[base + 1]) && vI.decodeFunctionResult("pqLocked", r[base + 1].result)[0];
      var used = ok(r[base + 2]) ? vI.decodeFunctionResult("pqNext", r[base + 2].result)[0] : "?";
      set("pq", locked ? "ok" : "bad", "pqLocked = " + !!locked + " · signatures used = " + used);

      var ref = r[base + 3];
      if (ok(ref)) set("refuse", "bad", "accepted: the lock did not refuse it");
      else {
        var data = ref.error && (ref.error.data && (ref.error.data.data || ref.error.data));
        var name = "";
        try { name = vI.parseError(data).name; } catch (_) { name = (ref.error && ref.error.message) || "reverted"; }
        set("refuse", name === "BadPq" ? "ok" : "bad", "refused with " + name);
      }
      var fmtE = function (w) { return ethers.formatEther(w); };
      AG.forEach(function (x, i) {
        var res = r[agBase + i];
        if (ok(res)) { set(x[0], "bad", "accepted: the Gate did not refuse it"); return; }
        var d = res.error && (res.error.data && (res.error.data.data || res.error.data)), e = null;
        try { e = gI.parseError(d); } catch (_) {}
        if (!e) { set(x[0], "bad", (res.error && res.error.message) || "reverted"); return; }
        var info = e.name === "CapExceeded" ? fmtE(e.args[1]) + " ETH would be used, cap " + fmtE(e.args[2]) + " ETH/day"
          : e.name === "BelowMinRate" ? (Number(e.args[1]) / 1e6).toFixed(4) + " USDG for " + fmtE(e.args[0]) + " ETH, floor needs " + (Number(e.args[2]) / 1e6).toFixed(4) + " (floor set to 1,500 in the call)"
          : e.name === "MarketNotAllowed" ? "ETH/USDG 0.3% pool is not on the list"
          : e.name === "NoCap" ? "USDG has no cap for this agent" : "";
        set(x[0], e.name === x[1] ? "ok" : "bad", "refused with " + e.name + (info ? " · " + info : ""));
      });
      $("#live-when").textContent = "checked " + new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    } catch (e) {
      Object.keys(rows).forEach(function (k) { if (k !== "src" && rows[k].classList.contains("run")) set(k, "bad", "could not read the answer"); });
      $("#live-when").textContent = "RPC error, try again";
    }
    btn.disabled = false; btn.textContent = "Run again";
  }

  renderTimeline();
  var b = $("#run"); if (b) b.addEventListener("click", run);
})();
