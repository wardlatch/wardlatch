/* Wardlatch proof page: the mainnet test timeline and read-only live checks (chain + Sourcify). */
(function () {
  "use strict";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var CFG = window.WARD_CONFIG || {};
  var NET = (CFG.networks && CFG.networks.mainnet) || {};
  var EXP = CFG.explorer || "https://robinhoodchain.blockscout.com";
  var VAULT = "0x79f19b8489B1bf1D79B18526473eaC2525ADC6B0";
  var OWNER = "0x32670E0c3566E2B37E533F6A74D3d5dac8CA6fDE";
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
  function provider() {
    var urls = [NET.rpc, NET.rpcFallback ? new URL(NET.rpcFallback, location.href).href : null].filter(Boolean);
    var net = new ethers.Network("robinhood", 4663);
    return urls.reduce(function (p, u) {
      return p.catch(function () { var pr = new ethers.JsonRpcProvider(u, net, { staticNetwork: net }); return pr.getBlockNumber().then(function () { return pr; }); });
    }, Promise.reject(new Error("start")));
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
    var p;
    try { p = await provider(); } catch (e) {
      Object.keys(rows).forEach(function (k) { if (k !== "src") set(k, "bad", "skipped: no RPC"); });
      set("rpc", "bad", "your network blocks rpc.mainnet.chain.robinhood.com");
      $("#live-when").textContent = "RPC blocked on this network: try another network or a VPN";
      btn.disabled = false; btn.textContent = "Run again"; return;
    }
    try {
      var cid = (await p.getNetwork()).chainId;
      set("rpc", cid === 4663n ? "ok" : "bad", "chain " + cid + " · block " + (await p.getBlockNumber()).toLocaleString("en-US"));

      var codes = await Promise.all(names.map(function (k) { return p.getCode(C[k]); }));
      var missing = names.filter(function (k, i) { return codes[i] === "0x"; });
      set("code", missing.length ? "bad" : "ok", missing.length ? "missing: " + missing.join(", ") : names.length + " of " + names.length + " have code");

      var impl = C.vaultImplementation.slice(2).toLowerCase();
      var rcode = codes[names.indexOf("researchVault")].toLowerCase();
      var isClone = rcode === "0x363d3d373d3d3d363d73" + impl + "5af43d82803e903d91602b57fd5bf3";
      set("clone", isClone ? "ok" : "bad", isClone ? "EIP-1167 clone → " + short(C.vaultImplementation) : "unexpected code");

      var A = window.WARD_ABI;
      var factory = new ethers.Contract(C.factory, A.WardFactory, p);
      var isV = await factory.isVault(VAULT);
      set("vault", isV ? "ok" : "bad", "isVault(" + short(VAULT) + ") = " + isV);

      var vault = new ethers.Contract(VAULT, A.WardVault, p);
      var locked = await vault.pqLocked(), used = await vault.pqNext();
      set("pq", locked ? "ok" : "bad", "pqLocked = " + locked + " · signatures used = " + used);

      var calls = [{ target: OWNER, value: 10n ** 13n, data: "0x" }];
      try {
        await vault.run.staticCall(calls, "0x", { from: OWNER });
        set("refuse", "bad", "accepted: the lock did not refuse it");
      } catch (e) {
        var data = e && (e.data || (e.info && e.info.error && e.info.error.data));
        var name = "";
        try { name = vault.interface.parseError(data).name; } catch (_) { name = (e && e.shortMessage) || "reverted"; }
        set("refuse", name === "BadPq" ? "ok" : "bad", "refused with " + name);
      }
      $("#live-when").textContent = "checked " + new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    } catch (e) {
      Object.keys(rows).forEach(function (k) { if (k !== "src" && rows[k].classList.contains("run")) set(k, "bad", "the RPC stopped answering"); });
      $("#live-when").textContent = "RPC error, try again";
    }
    btn.disabled = false; btn.textContent = "Run again";
  }

  renderTimeline();
  var b = $("#run"); if (b) b.addEventListener("click", run);
})();
