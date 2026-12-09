/* Wardlatch — shared page behaviour: nav menu, reveal-on-scroll, copy buttons, code tabs,
   docs table of contents, and the live contracts table (reads window.WARD_CONFIG from js/config.js).
   Safe to load on any page: every part checks that its elements exist. */
(function () {
  "use strict";
  var doc = document;
  doc.documentElement.classList.remove("no-js");
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var $ = function (s, r) { return (r || doc).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || doc).querySelectorAll(s)); };

  /* ---------- nav ---------- */
  function initNav() {
    var nav = $("#nav"), btn = $("#menuBtn");
    if (!nav || !btn) return;
    function close() { nav.classList.remove("open"); btn.setAttribute("aria-expanded", "false"); btn.setAttribute("aria-label", "Open menu"); }
    btn.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      btn.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });
    $$("#navlinks a").forEach(function (a) { a.addEventListener("click", close); });
    doc.addEventListener("keydown", function (e) { if (e.key === "Escape" && nav.classList.contains("open")) { close(); btn.focus(); } });
    doc.addEventListener("click", function (e) { if (nav.classList.contains("open") && !nav.contains(e.target)) close(); });
    window.addEventListener("resize", function () { if (window.innerWidth > 900) close(); });
  }

  /* ---------- reveal ---------- */
  function initReveal(root) {
    var els = $$(".rv:not(.in)", root);
    if (!els.length) return;
    if (!("IntersectionObserver" in window) || reduce) { els.forEach(function (el) { el.classList.add("in"); }); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); } });
    }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
    els.forEach(function (el) { io.observe(el); });
  }

  /* ---------- copy ---------- */
  function copyText(txt) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(txt);
    return new Promise(function (res, rej) {
      var ta = doc.createElement("textarea");
      ta.value = txt; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.top = "0"; ta.style.opacity = "0";
      doc.body.appendChild(ta); ta.select();
      try { if (doc.execCommand("copy")) res(); else rej(new Error("copy failed")); } catch (err) { rej(err); }
      doc.body.removeChild(ta);
    });
  }
  function flash(btn, ok) {
    var label = btn.querySelector("span") || btn;
    var orig = label.getAttribute("data-orig") || label.textContent;
    label.setAttribute("data-orig", orig);
    label.textContent = ok ? "Copied ✓" : "Press Ctrl+C";
    btn.classList.add("done");
    clearTimeout(btn._t);
    btn._t = setTimeout(function () { label.textContent = orig; btn.classList.remove("done"); }, 1600);
  }
  function initCopy() {
    doc.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-copy],[data-copy-from]") : null;
      if (!btn) return;
      var txt = btn.getAttribute("data-copy");
      if (txt == null) {
        var sel = btn.getAttribute("data-copy-from");
        var src = sel === "active" ? activePane(btn.closest(".code")) : $(sel);
        txt = src ? src.textContent : "";
      }
      copyText(txt).then(function () { flash(btn, true); }, function () { flash(btn, false); });
    });
  }

  /* ---------- code tabs (.code with [data-tab] buttons and pre[data-pane]) ---------- */
  function activePane(box) {
    if (!box) return null;
    return $("pre[data-pane]:not([hidden])", box) || $("pre", box);
  }
  function initTabs() {
    $$(".code").forEach(function (box) {
      var btns = $$(".ctabs button[data-tab]", box);
      btns.forEach(function (b) {
        b.addEventListener("click", function () {
          var id = b.getAttribute("data-tab");
          btns.forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
          $$("pre[data-pane]", box).forEach(function (p) { p.hidden = p.getAttribute("data-pane") !== id; });
        });
      });
    });
  }

  /* ---------- tactile press for touch ---------- */
  function initPress() {
    $$(".btn").forEach(function (b) {
      b.addEventListener("touchstart", function () { b.classList.add("is-pressed"); }, { passive: true });
      b.addEventListener("touchend", function () { setTimeout(function () { b.classList.remove("is-pressed"); }, 120); });
      b.addEventListener("touchcancel", function () { b.classList.remove("is-pressed"); });
    });
  }

  /* ---------- contracts table ---------- */
  var CONTRACTS = [
    { key: "factory", name: "Factory", sub: "WardFactory · no owner", color: "var(--mint)",
      desc: "Deploys the Gate and the vault implementation once, then clones a vault for each user at a predictable address." },
    { key: "gate", name: "Gate", sub: "WardGate · no admin", color: "var(--ink)",
      desc: "The only way an agent or module moves funds. Checks lease, adapter, market, call rules, caps, price floor and approvals." },
    { key: "vaultImplementation", name: "Vault implementation", sub: "WardVault · non-upgradeable", color: "var(--cobalt)",
      desc: "The code every vault clone runs: owner commands, post-quantum lock, timelock, exits, gas and exit tanks." },
    { key: "uniswapAdapter", name: "Uniswap adapter", sub: "v3 + v4 · incl. Pons pools", color: "#5470ff",
      desc: "Builds exact-input swaps through the Uniswap Universal Router. Output always goes back to the vault." },
    { key: "dcaModule", name: "DCA module", sub: "anyone can trigger", color: "var(--butter)",
      desc: "Buys on a schedule. A keeper can only make it run on time, under the module's own caps and price floor." },
    { key: "depositRouter", name: "Deposit router", sub: "fee 0.1% · max 0.5%", color: "var(--coral)",
      desc: "Front door for deposits made in the app. Takes the fee, enforces per-vault caps, sends the rest to your vault." },
    { key: "feeSplitter", name: "Fee splitter", sub: "70 / 30", color: "#ff8a6e",
      desc: "Anyone can push fees out: 70% to the buyback burner, 30% to the post-quantum research vault." },
    { key: "researchVault", name: "Research vault", sub: "a Wardlatch vault", color: "var(--lilac)",
      desc: "Receives 30% of deposit fees to fund post-quantum research." },
    { key: "burner", name: "Buyback burner", sub: "WardBuybackBurner", color: "#22242b",
      desc: "Buys $WRDL in its Pons pool and sends it to the dead address. Set up after $WRDL launches." }
  ];
  function cfg() { return window.WARD_CONFIG || null; }
  function mainnet() {
    var c = cfg();
    return c && c.networks && c.networks.mainnet ? c.networks.mainnet : null;
  }
  function explorer() { var c = cfg(); return (c && c.explorer) || "https://robinhoodchain.blockscout.com"; }
  function isAddr(a) { return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a); }
  function short(a) { return a.slice(0, 6) + "…" + a.slice(-4); }
  var EXT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"/></svg>';
  function addrPill(a, label) {
    if (!isAddr(a)) return '<span class="pill"><i></i>pending deploy</span>';
    return '<a class="pill" href="' + explorer() + "/address/" + a + '" target="_blank" rel="noopener" title="' + a + '" aria-label="' +
      (label ? label + " " : "") + a + ' on the explorer"><i></i>' + short(a) + EXT_ICON + "</a>";
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (ch) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]; }); }
  function renderContracts() {
    $$("[data-contracts]").forEach(function (box) {
      var net = mainnet();
      var list = (net && net.contracts) || {};
      var c = cfg();
      var html = '<div class="trow th"><span></span><span>Contract</span><span>What it does</span><span>Address</span></div>';
      CONTRACTS.forEach(function (r) {
        html += '<div class="trow"><span class="sw" style="--sc:' + r.color + '" aria-hidden="true"></span>' +
          '<div class="nm">' + esc(r.name) + "<small>" + esc(r.sub) + "</small></div>" +
          '<div class="ds">' + esc(r.desc) + "</div>" + addrPill(list[r.key], r.name) + "</div>";
      });
      var deployed = CONTRACTS.some(function (r) { return isAddr(list[r.key]); });
      html += '<div class="t-foot"><span>' + esc((net && net.label) || "Robinhood Chain") + " · chain id " + ((c && c.chainId) || 4663) + "</span>" +
        "<span>" + (deployed ? 'Source-verified on <a href="' + explorer() + '" target="_blank" rel="noopener">Blockscout</a>' : "Addresses appear here once deployed and verified") + "</span></div>";
      box.innerHTML = html;
    });
  }

  /* ---------- docs: table of contents highlight ---------- */
  function initToc() {
    var links = $$(".toc a[href^='#']");
    if (!links.length || !("IntersectionObserver" in window)) return;
    var map = {};
    links.forEach(function (a) { map[a.getAttribute("href").slice(1)] = a; });
    var secs = Object.keys(map).map(function (id) { return doc.getElementById(id); }).filter(Boolean);
    var visible = {};
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { visible[en.target.id] = en.isIntersecting; });
      var current = null;
      for (var i = 0; i < secs.length; i++) { if (visible[secs[i].id]) { current = secs[i].id; break; } }
      if (!current) return;
      links.forEach(function (a) {
        var on = a === map[current];
        a.classList.toggle("active", on);
        if (on) a.setAttribute("aria-current", "true"); else a.removeAttribute("aria-current");
      });
    }, { rootMargin: "-100px 0px -55% 0px", threshold: 0 });
    secs.forEach(function (s) { io.observe(s); });
  }

  /* ---------- token: live $WRDL address + burn counter ---------- */
  var TOTAL_BURNED = "0xd89135cd"; // totalBurned()
  function rpcCall(url, to, data) {
    return fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: to, data: data }, "latest"] })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || typeof j.result !== "string" || j.result.length < 3) throw new Error("bad result");
      return j.result;
    });
  }
  function fmtUnits(hex, dec) {
    var v = BigInt(hex), base = BigInt(10) ** BigInt(dec);
    var whole = v / base;
    return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  function initToken() {
    var net = mainnet();
    var list = (net && net.contracts) || {};
    var tokenEl = $("[data-ward-address]");
    if (tokenEl && isAddr(list.ward)) {
      tokenEl.innerHTML = '<a href="' + explorer() + "/token/" + list.ward + '" target="_blank" rel="noopener" title="' + list.ward + '">' + short(list.ward) + "</a>";
      var hint = $("[data-ward-hint]");
      if (hint) hint.textContent = "Check every digit against this page before you trade.";
    }
    // hero box: shows "Coming soon" until the token address is in the config
    var heroCa = $("#heroCa"), heroCopy = $("#heroCaCopy");
    if (heroCa && isAddr(list.ward)) {
      heroCa.classList.remove("tb-soon");
      heroCa.textContent = list.ward;
      heroCa.title = list.ward;
      if (heroCopy) { heroCopy.disabled = false; heroCopy.setAttribute("data-copy", list.ward); heroCopy.title = "Copy the contract address"; }
      var heroHint = $(".tb-hint"), buy = LIVE.buy_url || "https://www.ponsfamily.com/launchpad/" + list.ward;
      if (heroHint) heroHint.innerHTML = 'Live on Robinhood Chain. <a href="' + esc(buy) + '" target="_blank" rel="noopener">Buy on Pons</a>' +
        (LIVE.chart_url ? ' &middot; <a href="' + esc(LIVE.chart_url) + '" target="_blank" rel="noopener">Chart</a>' : "") +
        (LIVE.status ? "<br>" + esc(LIVE.status) : "") + '<br> Check every digit against this site, <a href="https://x.com/Wardlatch" target="_blank" rel="noopener">@Wardlatch</a> and <a href="https://t.me/wardlatch" target="_blank" rel="noopener">Telegram</a> before you trade.';
    }
    var burnEl = $("[data-burned]");
    if (!burnEl || !isAddr(list.burner) || typeof BigInt === "undefined" || !window.fetch) return;
    var urls = [net.rpc, net.rpcFallback].filter(Boolean);
    (function tryNext(i) {
      if (i >= urls.length) return;
      rpcCall(urls[i], list.burner, TOTAL_BURNED).then(function (res) {
        burnEl.innerHTML = esc(fmtUnits(res, 18)) + " <small>WRDL</small>";
      }, function () { tryNext(i + 1); });
    })(0);
  }

  // Live values from Supabase (table site_config, read-only for the public; see supabase/site_config.sql), so the
  // CA and the burner can be set at launch without a redeploy. js/live.js holds the project URL and PUBLIC key.
  var LIVE = {};
  function loadLive() {
    var L = window.WARD_LIVE || {}, base = String(L.supabaseUrl || "").replace(/\/+$/, ""), key = String(L.supabaseKey || "");
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(base) || !key || !window.fetch) return;
    var ctl = window.AbortController ? new AbortController() : null, t = ctl && setTimeout(function () { ctl.abort(); }, 6000);
    var h = key.indexOf("sb_") === 0 ? { apikey: key } : { apikey: key, Authorization: "Bearer " + key };
    fetch(base + "/rest/v1/site_config?select=key,value", { headers: h, cache: "no-store", signal: ctl && ctl.signal })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        if (t) clearTimeout(t);
        var v = {}; (rows || []).forEach(function (r) { if (r && typeof r.key === "string") v[r.key] = String(r.value || "").trim(); });
        var net = mainnet(); if (!net) return;
        net.contracts = net.contracts || {};
        var changed = false;
        if (isAddr(v.ca)) { net.contracts.ward = v.ca; changed = true; }
        if (isAddr(v.burner)) { net.contracts.burner = v.burner; changed = true; }
        if (/^https:\/\//.test(v.buy_url || "")) LIVE.buy_url = v.buy_url;
        if (/^https:\/\//.test(v.chart_url || "")) LIVE.chart_url = v.chart_url;
        if (v.status) LIVE.status = v.status.slice(0, 120);
        if (changed) { renderContracts(); initToken(); }
      }, function () { if (t) clearTimeout(t); });
  }

  function boot() {
    initNav();
    initCopy();
    initTabs();
    initPress();
    renderContracts();
    initToken();
    loadLive();
    initToc();
    initReveal();
  }
  window.WardSite = { copyText: copyText, flash: flash, reveal: initReveal, renderContracts: renderContracts, reduceMotion: reduce };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", boot); else boot();
})();
