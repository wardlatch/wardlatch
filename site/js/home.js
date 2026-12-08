/* Wardlatch — landing page interactions: cartridge rack, two-key demo, Gate demo, module catalog, fee flow. */
(function () {
  "use strict";
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ---------- rack ---------- */
  var CARTS = [
    { name: "Swaps",          tag: "UNISWAP V3 + V4",   color: "cobalt", dot: "#2b4cff" },
    { name: "DCA",            tag: "RUNS ON SCHEDULE",  color: "butter", dot: "#e8b730" },
    { name: "Agent lease",    tag: "EXPIRES ON ITS OWN", color: "lilac", dot: "#8c74f0" },
    { name: "Spend caps",     tag: "PER TOKEN · PERIOD", color: "mint", dot: "#3fbf98" },
    { name: "Price floor",    tag: "ON EVERY SWAP",     color: "coral",  dot: "#ff6b4a" },
    { name: "Emergency pause", tag: "KEEP IT YOURS",    color: "ink",    dot: "#111" }
  ];
  var bay = $("#bay"), rack = $("#rack"), screenMsg = $("#screenMsg"), capText = $("#capText"), capDot = $("#capDot"), stage = $("#stage");
  if (bay && rack && screenMsg && capText && capDot && stage) {
    var cartEls = CARTS.map(function (c, i) {
      var el = document.createElement("div");
      el.className = "cart on c-" + c.color;
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.setAttribute("aria-pressed", "false");
      el.setAttribute("aria-label", c.name + ". Press to pull it out or plug it back in.");
      el.innerHTML =
        '<div class="c-top"></div><div class="c-bot"></div><div class="c-side"></div>' +
        '<div class="c-front"><span class="c-led"></span><span class="c-label"><small>' + c.tag + "</small><strong>" + c.name + "</strong></span>" +
        '<span class="grip"><i></i><i></i><i></i></span><span class="latch"><b></b></span></div>';
      bay.appendChild(el);
      el.addEventListener("mouseenter", function () { if (!el.classList.contains("out")) el.classList.add("peek"); });
      el.addEventListener("mouseleave", function () { el.classList.remove("peek"); });
      el.addEventListener("click", function () { userToggle(i); });
      el.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); userToggle(i); } });
      return el;
    });

    var setScreen = function (txt) { screenMsg.textContent = txt; var cur = document.createElement("span"); cur.className = "cur"; screenMsg.appendChild(cur); };
    var latchedCount = function () { return cartEls.filter(function (e) { return !e.classList.contains("out"); }).length; };
    var setOut = function (i, out) {
      var el = cartEls[i], c = CARTS[i];
      el.classList.remove("peek");
      el.classList.toggle("out", out);
      el.classList.toggle("on", !out);
      el.setAttribute("aria-pressed", out ? "true" : "false");
      if (!out) { el.classList.remove("click"); void el.offsetWidth; el.classList.add("click"); }
      capDot.style.background = c.dot;
      if (out) {
        setScreen("UNLATCHED " + c.name.toUpperCase() + " · funds unmoved");
        capText.textContent = c.name + " pulled out. The agent loses it at once. The balance stays put.";
      } else {
        setScreen(latchedCount() + " modules latched · funds in place");
        capText.textContent = c.name + " plugged in. One owner command, zero transfers.";
      }
    };
    var autoTimer = null, autoIdx = 0, paused = false, inView = true;
    var userToggle = function (i) {
      paused = true; clearTimeout(autoTimer);
      setOut(i, !cartEls[i].classList.contains("out"));
      autoTimer = setTimeout(function () { paused = false; autoStep(); }, 9000);
    };
    var autoStep = function () {
      if (paused || reduce || !inView) return;
      cartEls.forEach(function (e, j) { if (e.classList.contains("out")) setOut(j, false); });
      var i = autoIdx % cartEls.length; autoIdx += 1;
      autoTimer = setTimeout(function () {
        if (paused || !inView) return;
        setOut(i, true);
        autoTimer = setTimeout(function () {
          if (paused) return;
          setOut(i, false);
          autoTimer = setTimeout(autoStep, 1500);
        }, 1700);
      }, 500);
    };
    if (!reduce) {
      autoTimer = setTimeout(autoStep, 1400);
      if ("IntersectionObserver" in window) {
        new IntersectionObserver(function (entries) {
          entries.forEach(function (en) {
            var was = inView; inView = en.isIntersecting;
            if (inView && !was && !paused) { clearTimeout(autoTimer); autoTimer = setTimeout(autoStep, 600); }
          });
        }, { threshold: 0.2 }).observe(stage);
      }
    } else {
      capText.textContent = "Click a cartridge to pull it out or plug it in";
    }

    if (!reduce && window.matchMedia("(pointer:fine)").matches) {
      stage.addEventListener("pointermove", function (e) {
        var r = stage.getBoundingClientRect();
        var x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
        rack.style.setProperty("--ry", (-20 + x * 16).toFixed(2) + "deg");
        rack.style.setProperty("--rx", (-9 - y * 8).toFixed(2) + "deg");
      });
      stage.addEventListener("pointerleave", function () { rack.style.removeProperty("--ry"); rack.style.removeProperty("--rx"); });
    }
  }

  /* ---------- two keys ---------- */
  var SC = {
    owner:   { a: ["signed ✓", ""], b: ["signed ✓", ""], dimB: false, ok: true,
               note: "Both signatures check out. The vault runs the command." },
    stolen:  { a: ["attacker signs", "warn"], b: ["missing ✕", "bad"], dimB: true, ok: false,
               note: "The thief has your wallet key but not your 24-word phrase. The vault rejects the command and nothing moves." },
    quantum: { a: ["forged ✓", "warn"], b: ["can't forge ✕", "bad"], dimB: true, ok: false,
               note: "A forged ECDSA signature is not enough. Hash-based signatures do not fall to Shor's algorithm." }
  };
  var stA = $("#stA"), stB = $("#stB"), keyB = $("#keyB"), verdict = $("#verdict"), keyNote = $("#keyNote");
  if (stA && stB && keyB && verdict && keyNote) {
    $$(".seg button").forEach(function (b) {
      b.addEventListener("click", function () {
        $$(".seg button").forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
        var s = SC[b.getAttribute("data-sc")];
        stA.textContent = s.a[0]; stA.className = "state " + s.a[1];
        stB.textContent = s.b[0]; stB.className = "state " + s.b[1];
        keyB.classList.toggle("dim", s.dimB);
        verdict.textContent = s.ok ? "EXECUTES" : "REJECTED";
        verdict.classList.toggle("no", !s.ok);
        verdict.classList.remove("pop"); void verdict.offsetWidth; verdict.classList.add("pop");
        setTimeout(function () { verdict.classList.remove("pop"); }, 400);
        keyNote.textContent = s.note;
      });
    });
  }

  /* ---------- gate ---------- */
  var checks = $$("#checks li"), gateBox = $("#gateBox"), result = $("#result"), reqA = $("#reqA"), reqB = $("#reqB"), gateSec = $("#gate");
  if (checks.length && gateBox && result && reqA && reqB && gateSec) {
    var RUNS = {
      A: { failAt: -1, notes: ["6d left ✓", "uniswap ✓", "ETH/USDG 0.05% ✓", "allowed ✓", "400 / 2,500 ✓", "≥ floor ✓", "all 0 ✓"] },
      B: { failAt: 4,  notes: ["6d left ✓", "uniswap ✓", "ETH/USDG 0.05% ✓", "allowed ✓", "9,900 > 2,500 ✕", "—", "—"] }
    };
    var gateTimers = [], gateNext = "A", gateLoop = null, gateVisible = false;
    var clearGate = function () { gateTimers.forEach(clearTimeout); gateTimers = []; };
    var setResult = function (state, big, txt) {
      result.className = "result" + (state ? " " + state : "");
      result.innerHTML = '<div class="big">' + big + "</div><p>" + txt + '</p><div class="vault-mini" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>';
    };
    var runGate = function (key) {
      clearGate();
      var run = RUNS[key], step = reduce ? 0 : 430;
      reqA.classList.toggle("active", key === "A");
      reqB.classList.toggle("active", key === "B");
      checks.forEach(function (li) { li.className = ""; $(".bx", li).textContent = ""; $(".st", li).textContent = "waiting"; });
      setResult("", "Checking…", key === "A" ? "One action, inside every limit." : "Two actions in one batch. Watch the total.");
      gateBox.classList.add("scanning");
      var n = run.failAt < 0 ? checks.length : run.failAt + 1;
      for (var i = 0; i < n; i++) {
        (function (i) {
          gateTimers.push(setTimeout(function () {
            if (i > 0) checks[i - 1].classList.remove("run");
            checks[i].classList.add("run");
            $(".st", checks[i]).textContent = "checking";
          }, i * step));
          gateTimers.push(setTimeout(function () {
            checks[i].classList.remove("run");
            var fail = i === run.failAt;
            checks[i].classList.add(fail ? "fail" : "ok");
            $(".bx", checks[i]).textContent = fail ? "✕" : "✓";
            $(".st", checks[i]).textContent = run.notes[i];
          }, i * step + step * 0.8));
        })(i);
      }
      gateTimers.push(setTimeout(function () {
        gateBox.classList.remove("scanning");
        if (run.failAt < 0) {
          setResult("ok", "Executed ✓", "400 USDG swapped for ETH inside the vault. Spent this period: 400 / 2,500 USDG.");
        } else {
          for (var k = run.failAt + 1; k < checks.length; k++) $(".st", checks[k]).textContent = "skipped";
          setResult("fail", "Whole batch reverted", "Together the two swaps spend 9,900 USDG against a 2,500 daily cap, so neither runs. Nothing leaves the vault.");
        }
      }, n * step + 150));
    };
    var loopGate = function () {
      if (!gateVisible || reduce) return;
      runGate(gateNext);
      gateNext = gateNext === "A" ? "B" : "A";
      gateLoop = setTimeout(loopGate, 5600);
    };
    var manual = function (key) {
      clearTimeout(gateLoop); runGate(key); gateNext = key === "A" ? "B" : "A";
      if (!reduce) gateLoop = setTimeout(loopGate, 9000);
    };
    var bA = $("#runA"), bB = $("#runB");
    if (bA) bA.addEventListener("click", function () { manual("A"); });
    if (bB) bB.addEventListener("click", function () { manual("B"); });
    if (reduce) runGate("A");
    else if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting && !gateVisible) { gateVisible = true; loopGate(); }
          else if (!en.isIntersecting && gateVisible) { gateVisible = false; clearTimeout(gateLoop); }
        });
      }, { threshold: 0.3 }).observe(gateSec);
    } else { gateVisible = true; loopGate(); }
  }

  /* ---------- modules ---------- */
  var IC = {
    vault: '<rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="12" cy="12" r="3.2"/><path d="M12 8.8V7M15.2 12H17"/>',
    pq: '<rect x="5" y="10" width="14" height="10" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M10 15h4M12 13v4"/>',
    gate: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6M4 20h16"/>',
    lease: '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9"/>',
    list: '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17"/>',
    cap: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-5"/><path d="M4 20h16"/>',
    floor: '<path d="M4 19h16"/><path d="M4 15l4-5 3 3 5-6 4 4"/><path d="M4 19v-2"/>',
    swap: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
    dca: '<path d="M4 18h3v-4H4zM10.5 18h3v-7h-3zM17 18h3V7h-3z"/>',
    gas: '<path d="M5 20V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v15M4 20h12M7 8h6"/><path d="M15 9h2a2 2 0 0 1 2 2v5a1.5 1.5 0 0 0 3 0V8l-3-3"/>',
    exit: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"/><path d="M14 8l4 4-4 4M18 12H9"/>',
    timelock: '<circle cx="12" cy="13" r="7"/><path d="M12 10v3h3M9 3h6"/>',
    pin: '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/>',
    pause: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
    mcp: '<path d="M8 9l-4 3 4 3M16 9l4 3-4 3M13.5 6l-3 12"/>',
    sdk: '<path d="M4 7l8-4 8 4v10l-8 4-8-4z"/><path d="M4 7l8 4 8-4M12 11v10"/>',
    lend: '<path d="M3 12h4l3 3 4-4 3 3h4"/><path d="M6 8h12"/><circle cx="12" cy="5" r="1.5"/>',
    yield: '<path d="M4 19c6 0 9-3 11-8s3-6 5-6"/><path d="M4 19h16"/>',
    liq: '<path d="M12 3c3 4 6 7 6 11a6 6 0 0 1-12 0c0-4 3-7 6-11z"/><path d="M9 15h6"/>',
    bridge: '<path d="M3 17h18M5 17v-4M19 17v-4M3 11c4 0 5-4 9-4s5 4 9 4"/>',
    pay: '<rect x="3" y="6" width="18" height="12" rx="3"/><path d="M3 10h18M7 14h4"/>',
    perps: '<path d="M4 17l5-5 3 3 7-8"/><path d="M15 7h4v4"/>',
    sub: '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/>',
    guard: '<path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
    breaker: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
    rebal: '<path d="M12 4v16M5 8h14M5 8l-2 6h6zM19 8l-2 6h6z"/>',
    compound: '<path d="M20 12a8 8 0 1 1-3-6.2"/><path d="M20 4v5h-5"/><path d="M12 9v6M9 12h6"/>',
    recur: '<path d="M4 12a8 8 0 0 1 14-5l2 2"/><path d="M20 12a8 8 0 0 1-14 5l-2-2"/><path d="M20 5v4h-4M4 19v-4h4"/>',
    id: '<rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="11" r="2.2"/><path d="M6 16c1-2 5-2 6 0M14 10h4M14 13h3"/>'
  };
  var LIVE = [
    { id: "core", name: "Core", sub: "The vault itself", gc: "#22242b", gi: "#fff", gt: "#ebe9e3", mods: [
      ["vault", "Vault", "A small, non-upgradeable vault contract, cloned for you by an admin-less factory."],
      ["pq", "Post-quantum lock", "Owner commands also need an HSS/LMS signature, checked on chain."],
      ["gate", "The Gate", "One admin-less contract that checks every agent action against your rules."]] },
    { id: "agents", name: "Agents", sub: "Who can act, where, and how much", gc: "#c4b5ff", gi: "#1f1452", gt: "#eee9ff", mods: [
      ["lease", "Agent leases", "Each agent gets its own key with an end date. Revoke it any time."],
      ["list", "Adapter + market allow-lists", "Pick which adapters each agent may use and which pools they may touch."],
      ["cap", "Spend caps", "A limit per agent, per token, per period. Every token that leaves is counted."],
      ["floor", "Price floors", "The worst rate you accept for each pair. Required for every swap."]] },
    { id: "trade", name: "Trade", sub: "Buy and sell on chain", gc: "#2b4cff", gi: "#fff", gt: "#e6eaff", mods: [
      ["swap", "Uniswap swaps", "Exact-input swaps on Uniswap v3 and v4 pools, including Pons pools."],
      ["dca", "DCA", "Buy a set amount on a fixed rhythm. Anyone can trigger a due run."]] },
    { id: "yours", name: "Keep it yours", sub: "Safety you control", gc: "#7fe0c2", gi: "#0e3a2e", gt: "#dcf7ee", mods: [
      ["timelock", "Timelock", "Make every change wait up to 30 days. Exits stay instant."],
      ["pin", "Exit address", "One registered address where exits can always send your funds."],
      ["gas", "Gas tank", "Let anyone relay your signed commands, refunded from the vault within limits."],
      ["exit", "Exit tank", "A separate refund limit just for exits, so getting out is always paid for."],
      ["pause", "Emergency pause + pauser", "Freeze all agent activity. A pauser you pick can stop, never start."]] },
    { id: "build", name: "Build", sub: "Connect agents and code", gc: "#ffd76a", gi: "#3a2c00", gt: "#fff3cf", mods: [
      ["mcp", "MCP server", "Plug any MCP client into your vault with the agent's own key."],
      ["sdk", "TypeScript SDK", "The same reads and actions for your own scripts and bots."]] }
  ];
  var SOON = [
    ["lend", "Lending", "Supply to lending markets you approve."],
    ["yield", "Yield vaults", "Deposit into yield vaults on your allow-list."],
    ["liq", "Liquidity", "Provide liquidity ranges on pools you allow."],
    ["bridge", "Bridges", "Move funds to listed chains."],
    ["pay", "x402 payments", "Let the agent pay for APIs per call, within a budget."],
    ["perps", "Perps", "Trade perps with margin and leverage caps."],
    ["sub", "Sub-vaults", "One vault per agent, each with its own limits."],
    ["guard", "Guardian recovery", "Trusted guardians help you recover after a delay."],
    ["breaker", "Price breaker", "Halt trading when a Chainlink price moves too far."],
    ["rebal", "Rebalance", "Hold target weights and nudge back when they drift."],
    ["compound", "Auto-compound", "Claim rewards and put them back to work."],
    ["recur", "Recurring transfers", "Pay listed addresses on a schedule."],
    ["id", "Agent identity", "Register agents with ERC-8004 identity."]
  ];
  var tabs = $("#modTabs"), tiers = $("#modTiers");
  if (tabs && tiers) {
    var liveCount = LIVE.reduce(function (s, g) { return s + g.mods.length; }, 0);
    var modHtml = function (m, soon) {
      return '<div class="mod' + (soon ? " soon" : "") + '"><span class="mi"><svg viewBox="0 0 24 24" aria-hidden="true">' + IC[m[0]] + "</svg></span><div><h5>" + m[1] +
        "</h5><p>" + m[2] + "</p></div>" + (soon ? '<span class="soon-tag">Soon</span>' : '<span class="notch" aria-hidden="true"></span>') + "</div>";
    };
    var addTab = function (id, label, color, count, pressed) {
      var b = document.createElement("button");
      b.type = "button"; b.setAttribute("data-t", id); b.setAttribute("aria-pressed", pressed ? "true" : "false");
      if (color) b.style.setProperty("--gc", color);
      b.innerHTML = (color ? "<i></i>" : "") + label + ' <span class="ct">' + count + "</span>";
      tabs.appendChild(b);
    };
    addTab("all", "All modules", "", liveCount + SOON.length, true);
    addTab("live", "Live now", "#3fbf98", liveCount, false);
    addTab("soon", "Coming soon", "#d6d2c5", SOON.length, false);

    var live = document.createElement("div");
    live.className = "tier"; live.setAttribute("data-t", "live");
    var lh = '<div class="tier-head rv"><h3>Live now</h3><span class="badge"><span class="led"></span>Live at launch</span>' +
      "<p>Built and tested for launch on Robinhood Chain mainnet.</p></div>";
    LIVE.forEach(function (g) {
      lh += '<div class="group rv" style="--gc:' + g.gc + ";--gi:" + g.gi + ";--gt:" + g.gt + '"><div class="group-head"><h4>' + g.name + "</h4><span>" +
        g.sub.toUpperCase() + " · " + g.mods.length + '</span></div><div class="mods">' + g.mods.map(function (m) { return modHtml(m, false); }).join("") + "</div></div>";
    });
    live.innerHTML = lh;

    var soon = document.createElement("div");
    soon.className = "tier"; soon.setAttribute("data-t", "soon");
    soon.innerHTML = '<div class="tier-head rv"><h3>Coming soon</h3><span class="badge soon">Not live yet</span>' +
      "<p>Planned modules. None of these are deployed, and none can touch a vault today.</p></div>" +
      '<div class="group soon rv"><div class="mods">' + SOON.map(function (m) { return modHtml(m, true); }).join("") + "</div></div>";

    tiers.appendChild(live);
    tiers.appendChild(soon);

    tabs.addEventListener("click", function (e) {
      var b = e.target.closest("button"); if (!b) return;
      var id = b.getAttribute("data-t");
      $$("button", tabs).forEach(function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
      [live, soon].forEach(function (t) {
        var show = id === "all" || t.getAttribute("data-t") === id;
        t.hidden = !show;
        if (show) $$(".rv", t).forEach(function (el) { el.classList.add("in"); });
      });
    });
  }

  /* ---------- fee flow animation ---------- */
  var lines = $$(".flowline"), led = $(".ledsvg"), flow = $("#flowSvg");
  if (!reduce && lines.length && flow) {
    var off = 0, running = false, raf = 0;
    var tick = function (t) {
      off -= 0.6;
      lines.forEach(function (l) { l.setAttribute("stroke-dashoffset", off.toFixed(1)); });
      if (led) led.setAttribute("opacity", (0.55 + 0.45 * Math.sin(t / 300)).toFixed(2));
      raf = requestAnimationFrame(tick);
    };
    var start = function () { if (!running) { running = true; raf = requestAnimationFrame(tick); } };
    var stop = function () { running = false; cancelAnimationFrame(raf); };
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) { entries.forEach(function (en) { if (en.isIntersecting) start(); else stop(); }); }).observe(flow);
    } else start();
  }
})();
