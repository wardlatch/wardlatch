// Wardlatch dApp. Reads go through a JsonRpcProvider on the config RPC; writes go through the injected wallet.
// The pure helpers and the owner-command engine are exported (module.exports in Node, window.WardApp in the
// browser) so they can be tested against a local fork without a DOM.
(function (G, factory) {
  const api = factory(G);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    G.WardApp = api;
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => api.boot());
      else api.boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis, function (G) {
  'use strict';
  const ethers = G.ethers;

  // =====================================================================================================
  // constants
  // =====================================================================================================
  const CHAIN_ID = 4663;
  const CHAIN_HEX = '0x1237';
  const MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
  const ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
  const ZERO = '0x0000000000000000000000000000000000000000';
  const U64_MAX = (1n << 64n) - 1n;
  const U128_MAX = (1n << 128n) - 1n;
  const PQ_CAPACITY = 1 << 20;
  const PQ_RESERVED = 1024;
  const KIND = { run: 1, schedule: 2, cancel: 3, relay: 4 };
  const CALLS_T = ['tuple(address target,uint256 value,bytes data)[]'];
  const DCA_STATE_T = ['tuple(address adapter,bytes data,uint64 interval,uint64 nextAt,uint32 runsLeft)'];
  const V3_T = ['tuple(address tokenIn,address tokenOut,uint24 fee,uint256 amountIn,uint256 minOut)'];
  const V4_T = ['tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,bool zeroForOne,uint128 amountIn,uint128 minOut)'];
  const LOG_CHUNK = 50000;
  const DAY = 86400;

  const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
    'function transfer(address,uint256) returns (bool)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)',
    'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
    'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
    'error SafeERC20FailedOperation(address token)',
  ];
  const PONS_ABI = [
    'function getLaunchedToken(address token) view returns ((address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint24 poolFee, int24 tickSpacing, uint16 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, uint256 sweptAt, bool exists))',
    'function hookOf(address token) view returns (address)',
  ];

  const coder = () => ethers.AbiCoder.defaultAbiCoder();
  const ABI = () => G.WARD_ABI || {};

  // =====================================================================================================
  // interfaces (lazy)
  // =====================================================================================================
  let _I = null;
  function I() {
    if (_I) return _I;
    const A = ABI();
    _I = {
      vault: new ethers.Interface(A.WardVault),
      gate: new ethers.Interface(A.WardGate),
      factory: new ethers.Interface(A.WardFactory),
      adapter: new ethers.Interface(A.UniswapAdapter),
      dca: new ethers.Interface(A.DcaModule),
      router: new ethers.Interface(A.WardDepositRouter),
      erc20: new ethers.Interface(ERC20_ABI),
      pons: new ethers.Interface(PONS_ABI),
    };
    // one interface with every custom error we know, for decoding reverts
    const seen = new Set();
    const errs = [];
    const add = (frag) => {
      const sig = frag.format('sighash');
      if (seen.has(sig)) return;
      seen.add(sig);
      errs.push(frag);
    };
    for (const k of Object.keys(A)) {
      if (!Array.isArray(A[k])) continue;
      try { new ethers.Interface(A[k]).forEachError((f) => add(f)); } catch (_) { /* skip */ }
    }
    _I.erc20.forEachError((f) => add(f));
    _I.errors = new ethers.Interface(errs);
    return _I;
  }

  // =====================================================================================================
  // small pure helpers
  // =====================================================================================================
  const lc = (a) => String(a || '').toLowerCase();
  const sameAddr = (a, b) => !!a && !!b && lc(a) === lc(b);
  const short = (a) => (a && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '—');
  const isEthLike = (t) => sameAddr(t, ETH) || sameAddr(t, ZERO);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtAmt(raw, dec = 18, max = 6) {
    const s = ethers.formatUnits(BigInt(raw), Number(dec));
    let [i, f = ''] = s.split('.');
    const neg = i.startsWith('-');
    if (neg) i = i.slice(1);
    f = f.slice(0, max).replace(/0+$/, '');
    i = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    let out = (neg ? '-' : '') + (f ? i + '.' + f : i);
    if (out === '0' && BigInt(raw) > 0n) out = '< 0.' + '0'.repeat(Math.max(0, max - 1)) + '1';
    return out;
  }

  /// "1.5" -> 1500000000000000000n (for `dec` = 18). Throws a plain-English error.
  function parseAmt(str, dec = 18, what = 'amount') {
    const s = String(str == null ? '' : str).trim().replace(/,/g, '').replace(/_/g, '');
    if (!s) throw new Error('Enter an ' + what + '.');
    if (!/^\d*\.?\d*$/.test(s) || s === '.') throw new Error('"' + str + '" is not a valid ' + what + '.');
    const frac = s.split('.')[1] || '';
    if (frac.length > Number(dec)) throw new Error('Too many decimals in the ' + what + ' (at most ' + dec + ').');
    return ethers.parseUnits(s.startsWith('.') ? '0' + s : s, Number(dec));
  }

  function parseAddr(str, what = 'address', { allowZero = false } = {}) {
    const s = String(str || '').trim();
    if (!ethers.isAddress(s)) throw new Error('Enter a valid ' + what + ' (0x followed by 40 hex characters).');
    const a = ethers.getAddress(s);
    if (!allowZero && a === ZERO) throw new Error('The ' + what + ' cannot be the zero address.');
    return a;
  }

  function fmtDur(sec) {
    sec = Number(sec);
    if (!(sec > 0)) return 'off';
    const d = Math.floor(sec / DAY), h = Math.floor((sec % DAY) / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    const parts = [];
    if (d) parts.push(d + (d === 1 ? ' day' : ' days'));
    if (h) parts.push(h + ' h');
    if (m && !d) parts.push(m + ' min');
    if (s && !d && !h) parts.push(s + ' s');
    return parts.slice(0, 2).join(' ') || '0 s';
  }
  function periodLabel(sec) {
    sec = Number(sec);
    if (sec === 3600) return 'hour';
    if (sec === DAY) return 'day';
    if (sec === 7 * DAY) return '7 days';
    if (sec === 30 * DAY) return '30 days';
    return fmtDur(sec);
  }
  function fmtTime(sec) {
    const n = Number(sec);
    if (!n) return '—';
    try { return new Date(n * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); } catch (_) { return new Date(n * 1000).toISOString(); }
  }

  /// Human floor "at least X tokenOut per 1 tokenIn" -> Gate rate (raw out per 1e36 raw in), rounded down.
  function rateFromHuman(x, decIn, decOut) {
    const v = parseAmt(x, 18, 'price floor');
    if (v === 0n) throw new Error('The price floor must be above zero.');
    const rate = (v * 10n ** BigInt(decOut) * 10n ** 36n) / (10n ** BigInt(decIn) * 10n ** 18n);
    if (rate === 0n) throw new Error('That price floor is too small to express. Use a larger value.');
    return rate;
  }
  function rateToHuman(rate, decIn, decOut) {
    const x18 = (BigInt(rate) * 10n ** BigInt(decIn) * 10n ** 18n) / (10n ** BigInt(decOut) * 10n ** 36n);
    return fmtAmt(x18, 18, 8);
  }

  /// Next post-quantum index: never below the chain's pqNext, never at or below one we used locally.
  function pickPqIndex(pqNext, lastUsed) {
    const n = Number(pqNext);
    if (lastUsed === null || lastUsed === undefined || lastUsed === '' || Number.isNaN(Number(lastUsed))) return n;
    return Math.max(n, Number(lastUsed) + 1);
  }
  function assertIndexOk(idx, rotation) {
    if (idx >= PQ_CAPACITY) throw new Error('This post-quantum key is used up. It cannot sign again.');
    if (idx >= PQ_CAPACITY - PQ_RESERVED && !rotation) {
      throw new Error('Only the last 1,024 signatures of this key are left, and they are kept for rotating the key (or an exit). Rotate your post-quantum key in Safety.');
    }
  }

  function chunkRanges(from, to, size = LOG_CHUNK) {
    const out = [];
    for (let a = Number(from); a <= Number(to); a += size) out.push([a, Math.min(Number(to), a + size - 1)]);
    return out;
  }

  // ---------------------------------------------------------------- calls
  const normCall = (c) => ({ target: ethers.getAddress(c.target), value: BigInt(c.value || 0), data: c.data || '0x' });
  function callsHash(calls) {
    return ethers.keccak256(coder().encode(CALLS_T, [calls.map((c) => [c.target, BigInt(c.value || 0), c.data || '0x'])]));
  }
  const serializeCalls = (calls) => calls.map((c) => ({ target: c.target, value: String(BigInt(c.value || 0)), data: c.data }));
  const deserializeCalls = (arr) => (arr || []).map(normCall);

  const gateCall = (gate, fn, args) => ({ target: gate, value: 0n, data: I().gate.encodeFunctionData(fn, args) });
  const selfCall = (vault, fn, args) => ({ target: vault, value: 0n, data: I().vault.encodeFunctionData(fn, args) });
  const ethSend = (to, amount) => ({ target: to, value: BigInt(amount), data: '0x' });
  const tokenSend = (token, to, amount) => ({ target: token, value: 0n, data: I().erc20.encodeFunctionData('transfer', [to, amount]) });
  const withdrawCall = (token, to, amount) => (sameAddr(token, ETH) ? ethSend(to, amount) : tokenSend(token, to, amount));

  function isRotationBatch(calls, vault) {
    if (!calls || calls.length !== 1 || !sameAddr(calls[0].target, vault)) return false;
    return String(calls[0].data || '').slice(0, 10).toLowerCase() === I().vault.getFunction('setPqKey').selector;
  }

  /// Local mirror of WardVault.isExit (the app always asks the chain too; this is for instant hints).
  function localIsExit(calls, { gate, exitTo }) {
    if (!calls.length) return false;
    const sPause = I().gate.getFunction('pause').selector;
    const sRevoke = I().gate.getFunction('revokeAgent').selector;
    const sTransfer = '0xa9059cbb';
    const hasExit = exitTo && !sameAddr(exitTo, ZERO);
    for (const c of calls) {
      const d = String(c.data || '0x').toLowerCase();
      const sel = d.length >= 10 ? d.slice(0, 10) : '0x00000000';
      if (sameAddr(c.target, gate) && BigInt(c.value || 0) === 0n && (sel === sPause || sel === sRevoke)) continue;
      if (hasExit && sameAddr(c.target, exitTo) && d === '0x') continue;
      if (hasExit && BigInt(c.value || 0) === 0n && d.length === 2 + 68 * 2 && sel === sTransfer && sameAddr('0x' + d.slice(34, 74), exitTo)) continue;
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------- DCA state
  function encodeDcaState(s) {
    return coder().encode(DCA_STATE_T, [[s.adapter, s.data, BigInt(s.interval), BigInt(s.nextAt), BigInt(s.runsLeft)]]);
  }
  function decodeDcaState(state) {
    if (!state || state === '0x') return null;
    const [s] = coder().decode(DCA_STATE_T, state);
    return { adapter: s.adapter, data: s.data, interval: Number(s.interval), nextAt: Number(s.nextAt), runsLeft: Number(s.runsLeft) };
  }
  function encodeV3Data(p) {
    return coder().encode(['uint8', 'bytes'], [0, coder().encode(V3_T, [[p.tokenIn, p.tokenOut, p.fee, BigInt(p.amountIn), BigInt(p.minOut || 0)]])]);
  }
  function encodeV4Data(p) {
    const k = p.key;
    return coder().encode(['uint8', 'bytes'], [1, coder().encode(V4_T, [[[k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks], !!p.zeroForOne, BigInt(p.amountIn), BigInt(p.minOut || 0)]])]);
  }
  /// Adapter swap data -> {kind, tokenIn, tokenOut, amountIn, fee?, key?}
  function decodeSwapData(data) {
    const [kind, params] = coder().decode(['uint8', 'bytes'], data);
    if (Number(kind) === 0) {
      const [p] = coder().decode(V3_T, params);
      return { kind: 'v3', tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: Number(p.fee), amountIn: p.amountIn, minOut: p.minOut };
    }
    const [p] = coder().decode(V4_T, params);
    const key = { currency0: p.key.currency0, currency1: p.key.currency1, fee: Number(p.key.fee), tickSpacing: Number(p.key.tickSpacing), hooks: p.key.hooks };
    const cin = p.zeroForOne ? key.currency0 : key.currency1;
    const cout = p.zeroForOne ? key.currency1 : key.currency0;
    return { kind: 'v4', key, zeroForOne: p.zeroForOne, tokenIn: cin === ZERO ? ETH : cin, tokenOut: cout === ZERO ? ETH : cout, amountIn: p.amountIn, minOut: p.minOut };
  }
  /// Cap for the DCA module: enough for every run that can fall inside one window.
  function dcaCapFor(amountPerRun, interval) {
    const iv = Number(interval);
    const period = iv < DAY ? DAY : iv;
    const runs = Math.ceil(period / iv);
    return { limit: BigInt(amountPerRun) * BigInt(runs), period, runsPerPeriod: runs };
  }

  // ---------------------------------------------------------------- batch builders
  function buildAgentBatch(o) {
    const calls = [];
    const agent = parseAddr(o.agent, 'agent address');
    if (sameAddr(agent, o.vault)) throw new Error('The agent cannot be the vault itself.');
    calls.push(gateCall(o.gate, 'setAgent', [agent, BigInt(o.until)]));
    if (o.useAdapter) calls.push(gateCall(o.gate, 'setAdapter', [agent, o.adapter, true]));
    for (const m of o.markets || []) calls.push(gateCall(o.gate, 'setMarket', [o.adapter, m, true]));
    for (const c of o.caps || []) {
      if (BigInt(c.limit) > U128_MAX) throw new Error('A cap is too large.');
      calls.push(gateCall(o.gate, 'setCap', [agent, c.token, BigInt(c.limit), BigInt(c.period)]));
    }
    for (const f of o.floors || []) calls.push(gateCall(o.gate, 'setMinRate', [f.tokenIn, f.tokenOut, BigInt(f.rate)]));
    return calls;
  }
  function buildDcaBatch(o) {
    return [
      gateCall(o.gate, 'setModule', [o.dca, true, o.state]),
      gateCall(o.gate, 'setAdapter', [o.dca, o.adapter, true]),
      gateCall(o.gate, 'setMarket', [o.adapter, o.market, true]),
      gateCall(o.gate, 'setCap', [o.dca, o.tokenIn, BigInt(o.capLimit), BigInt(o.capPeriod)]),
      gateCall(o.gate, 'setMinRate', [o.tokenIn, o.tokenOut, BigInt(o.rate)]),
    ];
  }

  // ---------------------------------------------------------------- plain-English descriptions
  /// reg: { vault, gate, adapter, dca, exitTo, owner, account, tokens: {lc: {symbol, decimals}}, markets: {id: label} }
  function tokSym(reg, a) {
    if (sameAddr(a, ETH) || sameAddr(a, ZERO)) return 'ETH';
    const t = reg && reg.tokens && reg.tokens[lc(a)];
    return t ? t.symbol : 'token ' + short(a);
  }
  function tokDec(reg, a) {
    if (sameAddr(a, ETH) || sameAddr(a, ZERO)) return 18;
    const t = reg && reg.tokens && reg.tokens[lc(a)];
    return t ? t.decimals : 18;
  }
  function who(reg, a) {
    if (!reg) return a;
    if (sameAddr(a, reg.vault)) return 'this vault';
    if (sameAddr(a, reg.gate)) return 'the Gate';
    if (sameAddr(a, reg.adapter)) return 'the Uniswap adapter';
    if (sameAddr(a, reg.dca)) return 'the DCA module';
    let s = a;
    const tags = [];
    if (reg.exitTo && sameAddr(a, reg.exitTo)) tags.push('your exit address');
    if (reg.account && sameAddr(a, reg.account)) tags.push('your connected wallet');
    if (reg.owner && sameAddr(a, reg.owner) && !(reg.account && sameAddr(a, reg.account))) tags.push('the vault owner');
    if (tags.length) s += ' (' + tags.join(', ') + ')';
    return s;
  }
  function actorName(reg, a) {
    if (reg && sameAddr(a, reg.dca)) return 'the DCA module';
    return 'agent ' + a;
  }
  function marketName(reg, id) {
    const m = reg && reg.markets && reg.markets[lc(id)];
    return m || 'market ' + String(id).slice(0, 10) + '…';
  }
  function describeSwap(reg, sw) {
    return fmtAmt(sw.amountIn, tokDec(reg, sw.tokenIn)) + ' ' + tokSym(reg, sw.tokenIn) + ' → ' + tokSym(reg, sw.tokenOut) +
      (sw.kind === 'v3' ? ' (Uniswap v3, fee ' + sw.fee / 10000 + '%)' : ' (Uniswap v4 pool)');
  }
  function describeDca(reg, state) {
    const s = decodeDcaState(state);
    if (!s) return 'no settings';
    let swap = 'a swap';
    try { swap = describeSwap(reg, decodeSwapData(s.data)); } catch (_) { /* unknown adapter data */ }
    return 'swap ' + swap + ' every ' + fmtDur(s.interval) + ', ' + s.runsLeft + ' run' + (s.runsLeft === 1 ? '' : 's') + ', first run from ' + fmtTime(s.nextAt);
  }

  function describeCall(c, reg) {
    const data = String(c.data || '0x');
    const value = BigInt(c.value || 0);
    try {
      if (reg && sameAddr(c.target, reg.gate) && value === 0n) {
        const p = I().gate.parseTransaction({ data });
        const a = p.args;
        switch (p.name) {
          case 'setAgent': return 'Let ' + actorName(reg, a[0]) + ' act until ' + (BigInt(a[1]) >= U64_MAX ? 'forever (no expiry)' : fmtTime(a[1]));
          case 'revokeAgent': return 'Revoke ' + actorName(reg, a[0]) + ' now';
          case 'setAdapter': return (a[2] ? 'Allow ' : 'Stop ') + actorName(reg, a[0]) + (a[2] ? ' to use ' : ' from using ') + who(reg, a[1]);
          case 'setMarket': return (a[2] ? 'Allow ' : 'Remove ') + marketName(reg, a[1]) + (a[2] ? ' on ' : ' from ') + who(reg, a[0]);
          case 'setCap': {
            const lim = BigInt(a[2]);
            return 'Cap: ' + actorName(reg, a[0]) + (lim === 0n ? ' may not spend any ' + tokSym(reg, a[1]) : ' may spend at most ' + fmtAmt(lim, tokDec(reg, a[1])) + ' ' + tokSym(reg, a[1]) + ' per ' + periodLabel(a[3]));
          }
          case 'setMinRate': {
            const tin = tokSym(reg, a[0]), tout = tokSym(reg, a[1]);
            if (BigInt(a[2]) === 0n) return 'Remove the price floor for ' + tin + ' → ' + tout + ' (swaps in that direction will be refused)';
            return 'Price floor: swapping ' + tin + ' → ' + tout + ' must return at least ' + rateToHuman(a[2], tokDec(reg, a[0]), tokDec(reg, a[1])) + ' ' + tout + ' per 1 ' + tin;
          }
          case 'setModule':
            if (!a[1]) return 'Turn off ' + who(reg, a[0]);
            return 'Turn on ' + who(reg, a[0]) + (reg && sameAddr(a[0], reg.dca) ? ': ' + describeDca(reg, a[2]) : '');
          case 'setPauser': return sameAddr(a[0], ZERO) ? 'Remove the pauser' : 'Set the pauser to ' + who(reg, a[0]) + ' (it can pause, never unpause)';
          case 'pause': return 'Pause the Gate: every agent and automation stops';
          case 'unpause': return 'Unpause the Gate: agents and automations can act again';
          default: break;
        }
      }
      if (reg && sameAddr(c.target, reg.vault) && value === 0n) {
        const p = I().vault.parseTransaction({ data });
        const a = p.args;
        switch (p.name) {
          case 'setOwner': return 'Hand the vault to a new owner: ' + who(reg, a[0]);
          case 'setPqKey': return 'Set a new post-quantum key (id ' + a[0] + ', root ' + String(a[1]).slice(0, 18) + '…). Signing restarts at index 0.';
          case 'unlockPq': return 'Turn the post-quantum lock OFF';
          case 'setDelay': return Number(a[0]) === 0 ? 'Turn the timelock off' : 'Set the timelock to ' + fmtDur(a[0]);
          case 'setExitTo': return sameAddr(a[0], ZERO) ? 'Remove the exit address' : 'Set the exit address to ' + a[0];
          case 'setTank': {
            const name = a[0] ? 'Exit tank' : 'Gas tank';
            if (BigInt(a[1]) === 0n) return name + ': off';
            return name + ': refund up to ' + fmtAmt(a[1]) + ' ETH per command and ' + fmtAmt(a[2]) + ' ETH per day';
          }
          default: break;
        }
      }
    } catch (_) { /* fall through to the generic description */ }
    if (data === '0x') return 'Send ' + fmtAmt(value) + ' ETH to ' + who(reg, c.target);
    if (data.slice(0, 10).toLowerCase() === '0xa9059cbb' && data.length === 138 && value === 0n) {
      const [to, amt] = I().erc20.decodeFunctionData('transfer', data);
      return 'Send ' + fmtAmt(amt, tokDec(reg, c.target)) + ' ' + tokSym(reg, c.target) + ' to ' + who(reg, to);
    }
    return 'Call ' + who(reg, c.target) + (value ? ' with ' + fmtAmt(value) + ' ETH' : '') + ' (raw data ' + data.slice(0, 10) + '…, ' + (data.length - 2) / 2 + ' bytes)';
  }

  // ---------------------------------------------------------------- errors in plain English
  const ERR = {
    // vault
    NotOwner: () => 'Only the vault owner\'s wallet can do this. Switch your wallet to the owner account.',
    NotSelf: () => 'This setting can only be changed by an owner command (a batch run by the vault).',
    NotGate: () => 'Only the Gate can call this.',
    AlreadyInitialized: () => 'This vault was already set up.',
    BadPq: () => 'The post-quantum signature was rejected. Check that the phrase belongs to this vault.',
    PqIndexUsed: () => 'That post-quantum signing index was already used. Try again: the app moves to a fresh index.',
    PqReserved: () => 'The last 1,024 signatures of this key are kept for rotating the key (or an exit). Rotate your post-quantum key now.',
    UnexpectedPq: () => 'This vault has no post-quantum lock, so no post-quantum signature is expected.',
    Timelocked: () => 'The timelock is on and this batch is not an exit, so it has to be scheduled first.',
    NoDelay: () => 'There is no timelock, so nothing needs to be scheduled. Run the batch directly.',
    NotReady: () => 'This batch is not ready to run: it is still inside the timelock, or it was never scheduled, already ran, was cancelled, or was dropped by an owner or key change.',
    BadOwnerSig: () => 'The owner signature does not match.',
    Expired: () => 'The signed command expired.',
    TankOff: () => 'The tank that would pay for this is off.',
    TankLimit: () => 'The refund is above the tank\'s limit.',
    RefundFailed: () => 'The relayer could not be paid (it refused the ETH refund).',
    Busy: () => 'Owner commands cannot run in the middle of an agent action.',
    BadExit: () => 'The exit address cannot be the vault, the Gate or the factory.',
    RootUsed: () => 'That post-quantum key was used on this vault before. Generate a new phrase.',
    BadValue: () => 'A relayed batch can only send ETH to the exit address.',
    CallFailed: (a, reg, depth) => 'Step ' + (Number(a[0]) + 1) + ' of the batch failed: ' + explainRevert(a[1], reg, (depth || 0) + 1),
    // gate
    NotVault: () => 'That address is not a Wardlatch vault.',
    VaultPaused: () => 'The Gate is paused for this vault. Unpause it in Safety first.',
    NotAgent: () => 'This wallet is not an active agent of the vault (no lease, or the lease ended).',
    NotModule: () => 'This automation is not turned on for the vault.',
    NotPauser: () => 'Only the vault\'s pauser can pause it this way.',
    AdapterNotAllowed: (a, reg) => 'The actor is not allowed to use ' + who(reg, a[0]) + '.',
    MarketNotAllowed: (a, reg) => marketName(reg, a[0]) + ' is not allowed for this vault.',
    EmptyPlan: () => 'The adapter planned no calls.',
    DuplicateToken: (a, reg) => 'The plan lists ' + tokSym(reg, a[0]) + ' twice.',
    ForbiddenTarget: (a) => 'The plan tried to call a forbidden address (' + a[0] + ').',
    CallNotAllowed: (a) => 'The plan tried a call the adapter is not allowed to make (' + a[0] + ', ' + a[1] + ').',
    MalformedCall: () => 'A planned call was malformed.',
    UndeclaredEth: () => 'The plan sends ETH without declaring it.',
    UndeclaredToken: (a, reg) => 'The plan touches ' + tokSym(reg, a[0]) + ' without declaring it.',
    NoCap: (a, reg) => 'No spending cap is set for ' + tokSym(reg, a[0]) + ', so the Gate refuses to move it. Add a cap first.',
    CapExceeded: (a, reg) => 'Spending cap reached for ' + tokSym(reg, a[0]) + ': this would use ' + fmtAmt(a[1], tokDec(reg, a[0])) + ' of a ' + fmtAmt(a[2], tokDec(reg, a[0])) + ' limit.',
    InvalidPeriod: () => 'The cap period must be longer than zero.',
    SwapNotSettled: () => 'The swap did not settle (nothing spent or nothing received).',
    NoMinRate: (a, reg) => 'No price floor is set for ' + tokSym(reg, a[0]) + ' → ' + tokSym(reg, a[1]) + ', so the Gate refuses the swap. Add a floor.',
    BelowMinRate: () => 'The price is below your floor, so the Gate refused the swap.',
    AllowanceLeft: (a, reg) => 'An approval for ' + tokSym(reg, a[0]) + ' was left open, so the Gate refused the batch.',
    BadUntil: () => 'The lease end must be in the future.',
    Reentrant: () => 'Re-entry is not allowed.',
    // DCA
    NotDue: (a) => 'Not due yet: the next run can happen from ' + fmtTime(a[0]) + '.',
    Finished: () => 'This DCA has no runs left.',
    // router
    NotAccepted: (a, reg) => tokSym(reg, a[0]) + ' is not accepted by the deposit router.',
    CapReached: (a, reg) => 'The per-vault deposit cap for ' + tokSym(reg, a[0]) + ' would be passed (' + fmtAmt(a[1], tokDec(reg, a[0])) + ' of ' + fmtAmt(a[2], tokDec(reg, a[0])) + '). Deposit less, or send directly.',
    FeeTooHigh: () => 'Fee too high.',
    NotYet: () => 'Not yet.',
    NothingPending: () => 'Nothing pending.',
    // factory / tokens
    FailedDeployment: () => 'The vault could not be created (one with the same settings may already exist). Try again: a new salt is used.',
    InsufficientBalance: () => 'Not enough balance.',
    ERC20InsufficientBalance: () => 'Not enough token balance.',
    ERC20InsufficientAllowance: () => 'The token approval is too small.',
    SafeERC20FailedOperation: () => 'A token transfer failed.',
  };
  const REQUIRE_TEXT = {
    zero: 'The address cannot be the zero address.',
    delay: 'The timelock can be at most 30 days.',
    owner: 'The owner cannot be the zero address.',
    params: 'The swap settings are not valid (amount 0, or the same token twice).',
    'eth send': 'Sending ETH failed.',
    balance: 'Could not read a token balance.',
  };

  function explainRevert(data, reg, depth = 0) {
    const d = String(data || '0x');
    if (d === '0x' || d.length < 10) return 'the call reverted without a reason.';
    if (depth > 4) return 'nested failure.';
    const sel = d.slice(0, 10).toLowerCase();
    if (sel === '0x08c379a0') {
      try {
        const [msg] = coder().decode(['string'], '0x' + d.slice(10));
        return REQUIRE_TEXT[msg] || 'reverted: "' + msg + '"';
      } catch (_) { return 'reverted.'; }
    }
    if (sel === '0x4e487b71') {
      try { const [code] = coder().decode(['uint256'], '0x' + d.slice(10)); return 'arithmetic or internal error (panic 0x' + code.toString(16) + ').'; } catch (_) { return 'internal error.'; }
    }
    try {
      const e = I().errors.parseError(d);
      if (e) {
        const f = ERR[e.name];
        return f ? f(e.args, reg, depth) : e.name + '(' + e.args.map(String).join(', ') + ')';
      }
    } catch (_) { /* unknown */ }
    return 'reverted with unknown error ' + sel + '.';
  }

  function isRejected(err) {
    if (!err) return false;
    if (err.code === 'ACTION_REJECTED' || err.code === 4001) return true;
    if (err.info && err.info.error && err.info.error.code === 4001) return true;
    if (err.error && err.error.code === 4001) return true;
    return /user (rejected|denied)|rejected by user|user cancel/i.test(String(err.message || ''));
  }

  /// Walk an error object looking for revert data (skipping the transaction's own calldata).
  function findRevertData(err) {
    const seen = new Set();
    const skip = new Set(['transaction', 'tx', 'request', 'payload', 'params', 'invocation']);
    const queue = [[err, 0]];
    while (queue.length) {
      const [o, depth] = queue.shift();
      if (!o || typeof o !== 'object' || seen.has(o) || depth > 6) continue;
      seen.add(o);
      if (typeof o.data === 'string' && /^0x[0-9a-fA-F]*$/.test(o.data) && (o.data.length >= 10 || o.data === '0x')) {
        if (o.data.length >= 10) return o.data;
      }
      for (const k of Object.keys(o)) {
        if (skip.has(k)) continue;
        const v = o[k];
        if (v && typeof v === 'object') queue.push([v, depth + 1]);
      }
    }
    // some RPCs only put it in the message
    const m = String((err && (err.message || err.shortMessage)) || '').match(/(0x[0-9a-fA-F]{8,})/);
    if (m && /revert|custom error|execution/i.test(String(err.message || ''))) return m[1];
    return null;
  }

  function errorText(err, reg) {
    if (!err) return 'Something went wrong.';
    if (isRejected(err)) return 'You rejected the request in your wallet. Nothing was sent.';
    const data = findRevertData(err);
    if (data) {
      const t = explainRevert(data, reg);
      return t.charAt(0).toUpperCase() + t.slice(1);
    }
    if (err.code === 'CALL_EXCEPTION') return 'The transaction would fail (it reverted without a readable reason).';
    if (err.code === 'INSUFFICIENT_FUNDS' || /insufficient funds/i.test(String(err.message))) return 'Your wallet does not have enough ETH for this transaction and its gas.';
    if (err.code === 'NETWORK_ERROR' || err.code === 'TIMEOUT' || /failed to fetch|network|ECONNREFUSED/i.test(String(err.message))) return 'Could not reach the network RPC. Check your connection and try again.';
    if (err.code === 'UNKNOWN_ERROR' && err.error && err.error.message) return err.error.message;
    let msg = err.shortMessage || err.reason || err.message || String(err);
    msg = String(msg).replace(/\(action=.*$/s, '').trim();
    return msg.length > 400 ? msg.slice(0, 400) + '…' : msg;
  }

  // ---------------------------------------------------------------- storage (namespaced)
  function makeStore(storage, ns) {
    const k = (key) => 'lw:' + ns + ':' + key;
    return {
      get(key) { try { const v = storage.getItem(k(key)); return v == null ? null : JSON.parse(v); } catch (_) { return null; } },
      set(key, val) { try { storage.setItem(k(key), JSON.stringify(val)); } catch (_) { /* full or blocked */ } },
      del(key) { try { storage.removeItem(k(key)); } catch (_) { /* ignore */ } },
    };
  }
  const pqStoreKey = (vault, root) => 'pq:' + lc(vault) + ':' + lc(root);

  // =====================================================================================================
  // owner-command engine (also used by the Node tests)
  // =====================================================================================================
  /**
   * o.action: 'run' | 'schedule' | 'cancel' | 'runScheduled'
   * o.vault: read Contract (WardVault ABI) on a JSON-RPC provider; o.writer: same address connected to the owner signer
   * o.owner: owner address (for the simulation), o.calls / o.hash, o.value
   * o.pq: { sign(index, digestHex, root, onProgress) -> sigHex } (needed when the vault is locked)
   * o.store: { get(key), set(key, val) } for the last used PQ index (written BEFORE signing/sending)
   * o.onStep(step, info)
   */
  async function ownerCommand(o) {
    const step = (s, info) => { if (o.onStep) o.onStep(s, info || {}); };
    const v = o.vault;
    const vaddr = await v.getAddress();
    const value = BigInt(o.value || 0);
    const calls = o.calls ? o.calls.map(normCall) : null;
    const hash = o.hash || (calls ? callsHash(calls) : null);
    let args;
    let index = null;
    if (o.action === 'runScheduled') {
      args = [calls];
    } else {
      const kind = KIND[o.action];
      if (!kind || kind === KIND.relay) throw new Error('unknown action ' + o.action);
      const [locked, pqNext, nonce, root] = await Promise.all([v.pqLocked(), v.pqNext(), v.nonce(), v.pqRoot()]);
      let pq = '0x';
      if (locked) {
        if (!o.pq) throw new Error('This vault is locked with a post-quantum key: unlock it with your phrase first.');
        const rotation = o.action === 'run' && isRotationBatch(calls, vaddr);
        const key = pqStoreKey(vaddr, root);
        index = pickPqIndex(pqNext, o.store.get(key));
        assertIndexOk(index, rotation);
        o.store.set(key, index); // remember BEFORE anything is signed or sent: never reuse an index
        const d = await v.digest(kind, nonce, hash);
        step('sign', { index });
        pq = await o.pq.sign(index, d, root, (p, stage) => step('sign-progress', { index, progress: p, stage }));
      }
      args = o.action === 'run' ? [calls, pq] : [hash, pq];
    }
    const ov = value ? { value } : {};
    step('simulate');
    await v[o.action].staticCall(...args, Object.assign({ from: o.owner }, ov));
    step('wallet');
    const tx = await o.writer[o.action](...args, ov);
    step('mined', { hash: tx.hash });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error('The transaction failed on chain.');
    step('done', { hash: tx.hash });
    return { tx, receipt, index, hash };
  }

  const helpers = {
    ETH, ZERO, U64_MAX, PQ_CAPACITY, PQ_RESERVED, KIND, CHAIN_ID,
    esc, lc, sameAddr, short, fmtAmt, parseAmt, parseAddr, fmtDur, periodLabel, fmtTime,
    rateFromHuman, rateToHuman, pickPqIndex, assertIndexOk, chunkRanges,
    callsHash, normCall, serializeCalls, deserializeCalls, gateCall, selfCall, ethSend, tokenSend, withdrawCall,
    isRotationBatch, localIsExit, encodeDcaState, decodeDcaState, encodeV3Data, encodeV4Data, decodeSwapData, dcaCapFor,
    buildAgentBatch, buildDcaBatch, describeCall, describeDca, explainRevert, errorText, findRevertData, isRejected,
    makeStore, pqStoreKey, tokSym, tokDec, I,
  };

  // =====================================================================================================
  // browser app
  // =====================================================================================================
  const S = {
    cfg: null, netName: 'mainnet', net: null, deployed: false, ct: null,
    rp: null, C: {}, eth: null, bp: null, account: null, walletChain: null,
    store: null, tokens: {}, markets: [], vault: null, info: null, reg: null,
    phrase: {}, keep: {}, tab: 'overview', busy: false,
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const show = (el, on = true) => { if (typeof el === 'string') el = $(el); if (el) el.classList.toggle('hidden', !on); };
  const explorerTx = (h) => S.cfg.explorer + '/tx/' + h;
  const explorerAddr = (a) => S.cfg.explorer + '/address/' + a;

  function toast(msg, kind = 'info', ms = 5200) {
    const box = $('#toasts');
    if (!box) return;
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.innerHTML = msg;
    box.appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, ms);
  }
  const toastErr = (e) => toast(esc(errorText(e, S.reg)), 'err', 8000);

  // ---------------------------------------------------------------- tokens / markets registry
  function addToken(address, symbol, decimals) {
    S.tokens[lc(address)] = { address, symbol, decimals: Number(decimals) };
  }
  function tokenList() {
    const seen = new Set();
    const out = [];
    for (const t of Object.values(S.tokens)) {
      if (seen.has(lc(t.address))) continue;
      seen.add(lc(t.address));
      out.push(t);
    }
    return out;
  }
  async function ensureToken(addr) {
    if (S.tokens[lc(addr)]) return S.tokens[lc(addr)];
    const c = new ethers.Contract(addr, ERC20_ABI, S.rp);
    const [sym, dec] = await Promise.all([c.symbol().catch(() => 'TOKEN'), c.decimals()]);
    addToken(ethers.getAddress(addr), String(sym).slice(0, 16), Number(dec));
    const custom = S.store.get('tokens') || [];
    if (!custom.find((t) => sameAddr(t.address, addr))) { custom.push(S.tokens[lc(addr)]); S.store.set('tokens', custom); }
    return S.tokens[lc(addr)];
  }
  function buildReg() {
    const c = S.ct || {};
    const m = {};
    for (const x of S.markets) m[lc(x.id)] = x.label;
    const i = S.info || {};
    S.reg = {
      vault: S.vault, gate: c.gate, adapter: c.uniswapAdapter, dca: c.dcaModule, exitTo: i.exitTo,
      owner: i.owner, account: S.account, tokens: S.tokens, markets: m,
    };
    return S.reg;
  }

  // ---------------------------------------------------------------- read provider
  async function withTimeout(p, ms) {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
  }
  async function makeReadProvider() {
    const urls = [S.net.rpc];
    if (S.net.rpcFallback) { try { urls.push(new URL(S.net.rpcFallback, location.origin).href); } catch (_) { /* ignore */ } }
    let lastErr;
    for (const u of urls) {
      try {
        const p = new ethers.JsonRpcProvider(u, CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
        await withTimeout(p.getBlockNumber(), 9000);
        return p;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('no RPC');
  }
  async function chainNow() {
    try { const b = await S.rp.getBlock('latest'); return Number(b.timestamp); } catch (_) { return Math.floor(Date.now() / 1000); }
  }

  // ---------------------------------------------------------------- PQ worker client
  const PQ = {
    w: null, seq: 0, pending: new Map(),
    worker() {
      if (this.w) return this.w;
      this.w = new Worker('js/hss-worker.js');
      this.w.onmessage = (e) => {
        const { id, progress, stage, result, error } = e.data || {};
        const p = this.pending.get(id);
        if (!p) return;
        if (progress !== undefined && result === undefined && error === undefined) { if (p.onProgress) p.onProgress(progress, stage); return; }
        this.pending.delete(id);
        if (error) p.reject(new Error(error)); else p.resolve(result);
      };
      this.w.onerror = (e) => {
        for (const p of this.pending.values()) p.reject(new Error('The post-quantum worker failed: ' + (e.message || 'unknown error')));
        this.pending.clear();
        this.w = null;
      };
      return this.w;
    },
    call(msg, onProgress) {
      const id = ++this.seq;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, onProgress });
        this.worker().postMessage(Object.assign({}, msg, { id }));
      });
    },
    key(phrase, onProgress) { return this.call({ cmd: 'key', phrase }, onProgress); },
    sign(phrase, index, message, root, onProgress) { return this.call({ cmd: 'sign', phrase, index, message, root }, onProgress).then((r) => r.sig); },
    forget() { if (this.w) this.call({ cmd: 'forget' }).catch(() => {}); },
  };

  // ---------------------------------------------------------------- dialogs
  function makeDialog(id) {
    const dlg = $('#' + id);
    const D = {
      dlg, busy: false, _resolve: null,
      open(title) {
        $('h2', dlg).textContent = title;
        D.busy = false;
        if (!dlg.open) dlg.showModal();
        dlg.querySelector('.sheet-in').scrollTop = 0;
        return D;
      },
      body(html) { $('#' + id + '-body', dlg).innerHTML = html; return D; },
      el(sel) { return $(sel, dlg); },
      foot(buttons) {
        const f = $('#' + id + '-foot', dlg);
        f.innerHTML = '';
        return new Promise((resolve) => {
          D._resolve = resolve;
          for (const b of buttons) {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'btn ' + (b.cls || 'light');
            el.textContent = b.label;
            if (b.disabled) el.disabled = true;
            if (b.id) el.id = b.id;
            el.addEventListener('click', () => {
              if (b.check && !b.check()) return;
              D._resolve = null;
              f.innerHTML = '';
              resolve(b.value);
            });
            f.appendChild(el);
          }
        });
      },
      setBusy(on) {
        D.busy = on;
        dlg.classList.toggle('busy', on);
        $('#' + id + '-foot', dlg).innerHTML = on ? '<span class="muted small">Working… keep this window open.</span>' : '';
      },
      close() {
        if (D._resolve) { const r = D._resolve; D._resolve = null; r(null); }
        D.busy = false;
        dlg.classList.remove('busy');
        if (dlg.open) dlg.close();
      },
    };
    $$('[data-close]', dlg).forEach((b) => b.addEventListener('click', () => { if (!D.busy) D.close(); }));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (!D.busy) D.close(); });
    return D;
  }
  let Sheet = null;
  let KeyDlg = null;

  function stepsHtml(steps) {
    return '<ol class="prog">' + steps.map((s) => '<li data-step="' + s.key + '" class="st-wait"><span class="dot"></span><span class="st-l">' + esc(s.label) + '</span><span class="st-x"></span></li>').join('') +
      '</ol><div class="bar hidden" id="prog-bar"><i></i></div><p class="small muted" id="prog-stage"></p><div id="prog-result"></div>';
  }
  function setStep(key, state, extra) {
    const li = Sheet.el('[data-step="' + key + '"]');
    if (!li) return;
    li.className = 'st-' + state;
    if (extra !== undefined) $('.st-x', li).innerHTML = extra;
  }
  function setBar(p, stage) {
    const bar = Sheet.el('#prog-bar');
    if (!bar) return;
    show(bar, p !== null);
    if (p !== null) $('i', bar).style.width = Math.round(p * 100) + '%';
    const st = Sheet.el('#prog-stage');
    if (st) st.textContent = stage || '';
  }

  // =====================================================================================================
  // wallet
  // =====================================================================================================
  async function connectWallet() {
    if (!S.eth) {
      toast('No browser wallet found. Install a wallet such as MetaMask or Rabby, then reload.', 'err', 8000);
      return false;
    }
    try {
      const accs = await S.eth.request({ method: 'eth_requestAccounts' });
      await onAccounts(accs);
      return !!S.account;
    } catch (e) { toastErr(e); return false; }
  }
  async function onAccounts(accs) {
    const a = accs && accs[0] ? ethers.getAddress(accs[0]) : null;
    const changed = !sameAddr(a, S.account);
    S.account = a;
    S.bp = S.eth ? new ethers.BrowserProvider(S.eth, 'any') : null;
    try { S.walletChain = parseInt(await S.eth.request({ method: 'eth_chainId' }), 16); } catch (_) { S.walletChain = null; }
    renderWallet();
    if (changed) {
      $('#create-owner').textContent = a || 'Connect your wallet';
      await refreshVaultList();
      if (S.vault) await loadVault(S.vault);
      updatePredicted();
    }
  }
  function renderWallet() {
    const b = $('#wallet-btn');
    b.textContent = S.account ? short(S.account) : 'Connect wallet';
    b.title = S.account || 'Connect wallet';
    b.classList.toggle('light', !!S.account);
    b.classList.toggle('blue', !S.account);
    const wrong = S.account && S.walletChain && S.walletChain !== CHAIN_ID;
    const ban = $('#banner-chain');
    if (wrong) {
      ban.innerHTML = '<b>Wrong network.</b> Your wallet is on chain ' + esc(S.walletChain) + '. Wardlatch runs on Robinhood Chain (4663). <button class="btn sm ink" type="button" id="switch-btn">Switch network</button>';
      $('#switch-btn').addEventListener('click', () => ensureChain().catch(toastErr));
    }
    show(ban, !!wrong);
  }
  async function ensureChain() {
    if (!S.eth) throw new Error('No browser wallet found.');
    let id = parseInt(await S.eth.request({ method: 'eth_chainId' }), 16);
    if (id !== CHAIN_ID) {
      try {
        await S.eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
      } catch (e) {
        const code = e && (e.code || (e.data && e.data.originalError && e.data.originalError.code));
        if (code === 4902 || /unrecognized|not added|unknown chain|wallet_addEthereumChain/i.test(String(e && e.message))) {
          await S.eth.request({
            method: 'wallet_addEthereumChain',
            params: [{
              chainId: CHAIN_HEX, chainName: S.netName === 'local' ? 'Robinhood Chain (local fork)' : 'Robinhood Chain',
              nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
              rpcUrls: [S.netName === 'local' ? S.net.rpc : MAINNET_RPC], blockExplorerUrls: [S.cfg.explorer],
            }],
          });
        } else throw e;
      }
      id = parseInt(await S.eth.request({ method: 'eth_chainId' }), 16);
      if (id !== CHAIN_ID) throw new Error('Please switch your wallet to Robinhood Chain (chain id 4663).');
    }
    S.walletChain = id;
    S.bp = new ethers.BrowserProvider(S.eth, 'any');
    renderWallet();
  }
  async function getSigner() {
    if (!S.account && !(await connectWallet())) throw new Error('Connect your wallet first.');
    await ensureChain();
    return S.bp.getSigner(S.account);
  }

  // =====================================================================================================
  // log scanning (chunked, cached per filter)
  // =====================================================================================================
  async function getLogsChunked(filter, from, to) {
    const ranges = chunkRanges(from, to);
    const out = [];
    const run = async ([a, b]) => {
      try {
        return await S.rp.getLogs(Object.assign({}, filter, { fromBlock: a, toBlock: b }));
      } catch (e) {
        if (b - a < 2000) throw e;
        const mid = Math.floor((a + b) / 2);
        return (await run([a, mid])).concat(await run([mid + 1, b]));
      }
    };
    for (let i = 0; i < ranges.length; i += 4) {
      const res = await Promise.all(ranges.slice(i, i + 4).map(run));
      for (const r of res) out.push(...r);
    }
    return out;
  }
  const slim = (iface, l) => {
    const p = iface.parseLog({ topics: l.topics, data: l.data });
    if (!p) return null;
    return { b: l.blockNumber, t: l.transactionHash, i: l.index, n: p.name, a: p.args.toArray().map((x) => (typeof x === 'bigint' ? 'n' + x.toString() : x)) };
  };
  const argOf = (x) => (typeof x === 'string' && /^n-?\d+$/.test(x) ? BigInt(x.slice(1)) : x);
  async function scanCached(cacheKey, filter, iface) {
    const start = Number(S.ct.startBlock || 0);
    const c = S.store.get(cacheKey) || { to: start, logs: [] };
    const head = await S.rp.getBlockNumber();
    if (c.to <= head) {
      const logs = await getLogsChunked(filter, c.to, head);
      for (const l of logs) { const s = slim(iface, l); if (s) c.logs.push(s); }
      c.to = head + 1;
      if (c.logs.length > 1500) c.logs = c.logs.slice(-1500);
      S.store.set(cacheKey, c);
    }
    return c.logs.map((l) => Object.assign({}, l, { a: l.a.map(argOf) }));
  }
  function gateScan(vault) {
    const g = I().gate;
    const names = ['AgentSet', 'ActionRun', 'Paused', 'Unpaused', 'CapSet', 'ModuleSet', 'PauserSet'];
    return scanCached('glogs:' + lc(vault), { address: S.ct.gate, topics: [names.map((n) => g.getEvent(n).topicHash), ethers.zeroPadValue(vault, 32)] }, g);
  }
  function vaultScan(vault) {
    const v = I().vault;
    const names = ['Ran', 'Scheduled', 'Cancelled', 'PqKeySet', 'DelaySet', 'ExitToSet', 'TankSet', 'OwnerChanged'];
    return scanCached('vlogs:' + lc(vault), { address: vault, topics: [names.map((n) => v.getEvent(n).topicHash)] }, v);
  }

  // =====================================================================================================
  // vault list
  // =====================================================================================================
  function knownVaults() {
    const mine = S.account ? S.store.get('vaults:' + lc(S.account)) || [] : [];
    const added = S.store.get('vaults:added') || [];
    const out = [];
    for (const a of mine.concat(added)) if (!out.find((x) => sameAddr(x, a))) out.push(a);
    return out;
  }
  function rememberVault(addr, mine) {
    const key = mine && S.account ? 'vaults:' + lc(S.account) : 'vaults:added';
    const arr = S.store.get(key) || [];
    if (!arr.find((x) => sameAddr(x, addr))) { arr.push(ethers.getAddress(addr)); S.store.set(key, arr); }
  }
  async function scanMyVaults() {
    if (!S.account || !S.deployed) return;
    const key = 'scan:' + lc(S.account);
    const from = S.store.get(key) || Number(S.ct.startBlock || 0);
    const head = await S.rp.getBlockNumber();
    if (from > head) return;
    const f = I().factory;
    const logs = await getLogsChunked({ address: S.ct.factory, topics: [f.getEvent('VaultCreated').topicHash, null, ethers.zeroPadValue(S.account, 32)] }, from, head);
    for (const l of logs) rememberVault(ethers.getAddress(ethers.dataSlice(l.topics[1], 12)), true);
    S.store.set(key, head + 1);
  }
  async function refreshVaultList({ rescan = true } = {}) {
    const ul = $('#vault-list');
    const note = $('#vault-list-note');
    if (!S.deployed) {
      note.textContent = 'Contracts not deployed yet on this network.';
      ul.innerHTML = '';
      return;
    }
    if (!S.account) note.textContent = 'Connect your wallet to find the vaults you own. Vaults you add by address show here too.';
    if (rescan && S.account) {
      note.textContent = 'Searching for your vaults…';
      try { await scanMyVaults(); } catch (e) { toast('Could not search every block for your vaults (' + esc(errorText(e)) + '). Showing the vaults this browser remembers.', 'warn', 8000); }
    }
    const list = knownVaults();
    if (!list.length) {
      note.textContent = S.account ? 'No vaults yet. Create one, or add one by address.' : note.textContent;
      ul.innerHTML = '';
      return;
    }
    note.textContent = list.length + (list.length === 1 ? ' vault' : ' vaults');
    ul.innerHTML = list.map((a) => '<li><button type="button" class="vault-item' + (sameAddr(a, S.vault) ? ' on' : '') + '" data-vault="' + esc(a) + '"><span class="vi-addr">' + esc(short(a)) + '</span><span class="vi-meta" data-meta="' + esc(lc(a)) + '">…</span></button></li>').join('');
    $$('.vault-item', ul).forEach((b) => b.addEventListener('click', () => selectVault(b.dataset.vault)));
    // light details per vault
    await Promise.all(list.map(async (a) => {
      const el = ul.querySelector('[data-meta="' + lc(a) + '"]');
      try {
        const v = new ethers.Contract(a, ABI().WardVault, S.rp);
        const [owner, locked, bal] = await Promise.all([v.owner(), v.pqLocked(), S.rp.getBalance(a)]);
        const mine = S.account && sameAddr(owner, S.account);
        el.innerHTML = fmtAmt(bal, 18, 4) + ' ETH' + (locked ? ' · <b class="t-pq">PQ</b>' : '') + (mine ? '' : ' · <span class="t-warn">not yours</span>');
      } catch (_) { el.textContent = 'could not read'; }
    }));
  }

  // =====================================================================================================
  // vault view
  // =====================================================================================================
  const vaultRead = (a) => new ethers.Contract(a, ABI().WardVault, S.rp);
  const isOwner = () => !!(S.info && S.account && sameAddr(S.info.owner, S.account));

  function setView(name) {
    for (const v of ['welcome', 'create', 'vault']) show('#view-' + v, v === name);
  }
  function setHash() {
    const q = new URLSearchParams(location.search);
    const h = S.vault ? '#v=' + S.vault + '&t=' + S.tab : '';
    try { history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q.toString() : '') + h); } catch (_) { /* ignore */ }
  }

  async function selectVault(addr) {
    if (!S.deployed) { toast('Contracts not deployed yet.', 'warn'); return; }
    S.vault = ethers.getAddress(addr);
    setView('vault');
    $$('.vault-item').forEach((b) => b.classList.toggle('on', sameAddr(b.dataset.vault, S.vault)));
    selectTab(S.tab || 'overview', false);
    await loadVault(S.vault);
  }

  async function readVaultInfo(addr) {
    const v = vaultRead(addr);
    const g = S.C.gate;
    const toks = tokenList().filter((t) => !sameAddr(t.address, ETH));
    const [owner, pqLocked, pqId, pqRoot, pqNext, nonce, delay, exitTo, gasTank, exitTank, eth, paused, pauser, ...bals] = await Promise.all([
      v.owner(), v.pqLocked(), v.pqId(), v.pqRoot(), v.pqNext(), v.nonce(), v.delay(), v.exitTo(), v.gasTank(), v.exitTank(),
      S.rp.getBalance(addr), g.paused(addr), g.pauser(addr),
      ...toks.map((t) => new ethers.Contract(t.address, ERC20_ABI, S.rp).balanceOf(addr).catch(() => null)),
    ]);
    const balances = [{ token: ETH, symbol: 'ETH', decimals: 18, amount: eth }];
    toks.forEach((t, i) => { if (bals[i] !== null) balances.push({ token: t.address, symbol: t.symbol, decimals: t.decimals, amount: bals[i] }); });
    const tank = (t) => ({ perOp: t[0], perDay: t[1], spent: t[2], day: Number(t[3]) });
    return {
      owner, pqLocked, pqId, pqRoot, pqNext: Number(pqNext), nonce: Number(nonce), delay: Number(delay),
      exitTo: sameAddr(exitTo, ZERO) ? null : exitTo, gasTank: tank(gasTank), exitTank: tank(exitTank), paused, pauser: sameAddr(pauser, ZERO) ? null : pauser, balances,
    };
  }

  async function loadVault(addr) {
    if (!addr) return;
    try {
      const ok = await S.C.factory.isVault(addr);
      if (!ok) { toast(esc(addr) + ' is not a Wardlatch vault on this network.', 'err'); return; }
      S.info = await readVaultInfo(addr);
    } catch (e) { toastErr(e); return; }
    buildReg();
    renderVaultHead();
    renderOverview();
    renderSession();
    setHash();
    // keep the sidebar line for this vault in step with fresh balances
    const meta = document.querySelector('#vault-list [data-meta="' + lc(addr) + '"]');
    const ethBal = S.info.balances.find((b) => b.symbol === 'ETH');
    if (meta && ethBal) {
      const mine = S.account && sameAddr(S.info.owner, S.account);
      meta.innerHTML = fmtAmt(ethBal.amount, 18, 4) + ' ETH' + (S.info.pqLocked ? ' · <b class="t-pq">PQ</b>' : '') + (mine ? '' : ' · <span class="t-warn">not yours</span>');
    }
    // re-render the open tab with fresh data
    if (S.tab !== 'overview') renderTab(S.tab);
  }

  function badge(text, cls, title) { return '<span class="badge ' + cls + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + text + '</span>'; }
  function renderVaultHead() {
    const i = S.info;
    $('#vh-addr').textContent = S.vault;
    $('#vh-explorer').href = explorerAddr(S.vault);
    const b = [];
    b.push(i.pqLocked ? badge('<span class="led"></span>Post-quantum lock on', 'mint') : badge('Post-quantum lock off', 'butter', 'Turn it on in Safety'));
    b.push(i.paused ? badge('Gate paused', 'coral') : badge('Gate active', 'plain'));
    b.push(i.delay ? badge('Timelock ' + esc(fmtDur(i.delay)), 'cobalt') : badge('No timelock', 'plain'));
    if (i.pqLocked) {
      const unlocked = !!S.phrase[lc(S.vault)];
      b.push('<button class="btn sm ' + (unlocked ? 'light' : 'ink') + '" type="button" id="vh-unlock">' + (unlocked ? 'Unlocked' : 'Unlock with phrase') + '</button>');
    }
    $('#vh-badges').innerHTML = b.join('');
    const u = $('#vh-unlock');
    if (u) u.addEventListener('click', () => getPhrase(true).then(() => { renderVaultHead(); renderSession(); }).catch((e) => { if (e) toastErr(e); }));
    show('#vh-notowner', !!S.account && !isOwner());
    if (!S.account) { $('#vh-notowner').textContent = 'Connect the owner wallet to run owner commands.'; show('#vh-notowner', true); }
    else $('#vh-notowner').textContent = 'The connected wallet is not this vault\'s owner. You can read it, but owner commands will fail.';
  }
  function renderSession() {
    const unlocked = S.vault && S.phrase[lc(S.vault)];
    show('#session-card', !!unlocked);
    if (unlocked) $('#session-text').textContent = S.keep[lc(S.vault)] ? 'Unlocked for this tab (kept in memory only, never stored).' : 'Unlocked for the next command only.';
  }

  function stat(title, body, cls) { return '<div class="card stat ' + (cls || '') + '"><span class="mono-label">' + esc(title) + '</span>' + body + '</div>'; }
  function tankHtml(t) {
    if (BigInt(t.perOp) === 0n) return '<b class="big">Off</b>';
    const today = Math.floor(Date.now() / 1000 / DAY);
    const spent = t.day === today ? t.spent : 0n;
    return '<b class="big">' + fmtAmt(t.perOp) + ' ETH</b><span class="small muted">per command · ' + fmtAmt(t.perDay) + ' ETH per day · ' + fmtAmt(spent) + ' spent today</span>';
  }
  function renderOverview() {
    const i = S.info;
    if (!i) return;
    const used = i.pqNext;
    const bal = i.balances.map((b) => '<div class="bal"><span>' + esc(b.symbol) + '</span><b>' + fmtAmt(b.amount, b.decimals) + '</b></div>').join('');
    const cards = [
      stat('Balances', '<div class="bals">' + bal + '</div>', 'wide'),
      stat('Owner', '<code class="addr">' + esc(i.owner) + '</code>' + (isOwner() ? '<span class="tag mint">You</span>' : '')),
      stat('Post-quantum lock', i.pqLocked
        ? '<b class="big">On</b><span class="small muted">' + used.toLocaleString() + ' of 1,048,576 commands used · next index ' + used.toLocaleString() + '</span>' + (used >= PQ_CAPACITY - PQ_RESERVED - 5000 ? '<span class="small t-warn">Running low: rotate the key soon.</span>' : '')
        : '<b class="big">Off</b><span class="small muted">Your wallet alone runs this vault.</span>'),
      stat('Owner commands run', '<b class="big">' + i.nonce.toLocaleString() + '</b><span class="small muted">nonce</span>'),
      stat('Timelock', '<b class="big">' + esc(i.delay ? fmtDur(i.delay) : 'Off') + '</b><span class="small muted">' + (i.delay ? 'Everything except exits waits this long.' : 'Owner commands run at once.') + '</span>'),
      stat('Exit address', i.exitTo ? '<code class="addr">' + esc(i.exitTo) + '</code>' : '<b class="big">Not set</b><span class="small t-warn">Set one in Safety so you can always exit fast.</span>'),
      stat('Gas tank', tankHtml(i.gasTank)),
      stat('Exit tank', tankHtml(i.exitTank)),
      stat('Gate', '<b class="big ' + (i.paused ? 't-coral' : '') + '">' + (i.paused ? 'Paused' : 'Active') + '</b><span class="small muted">Pauser: ' + (i.pauser ? '<code>' + esc(short(i.pauser)) + '</code>' : 'none') + '</span>'),
    ];
    $('#ov-stats').innerHTML = cards.join('');
    renderScheduled().catch(() => {});
  }

  // ---------------------------------------------------------------- scheduled batches
  const schedKey = () => 'sched:' + lc(S.vault);
  async function renderScheduled() {
    const box = $('#ov-sched');
    const list = S.store.get(schedKey()) || [];
    if (!list.length) { box.innerHTML = '<p class="empty">Nothing scheduled.</p>'; return; }
    const v = vaultRead(S.vault);
    const states = await Promise.all(list.map((e) => v.readyAt(e.hash).then(Number).catch(() => null)));
    const now = await chainNow();
    box.innerHTML = list.map((e, k) => {
      const at = states[k];
      let status;
      if (at === null) status = '<span class="muted">Could not read</span>';
      else if (at === 0) status = '<span class="muted">Ran or cancelled</span>';
      else if (at > now) status = '<span class="t-cobalt" data-ready="' + at + '">Ready in ' + esc(fmtDur(at - now)) + '</span>';
      else status = '<b class="t-mint">Ready to run</b>';
      const calls = deserializeCalls(e.calls);
      return '<div class="sched"><div class="sched-top"><b>' + esc(e.title) + '</b>' + status + '</div>' +
        '<ul class="calls small">' + calls.map((c) => '<li>' + esc(describeCall(c, S.reg)) + '</li>').join('') + '</ul>' +
        '<div class="btn-row">' +
        (at && at <= now ? '<button class="btn blue sm" data-srun="' + k + '">Run now</button>' : '') +
        (at ? '<button class="btn light sm" data-scancel="' + k + '">Cancel</button>' : '') +
        (!at ? '<button class="btn light sm" data-sforget="' + k + '">Remove from list</button>' : '') +
        '<span class="small muted mono">' + esc(short(e.hash)) + (at ? ' · runs from ' + esc(fmtTime(at)) : '') + '</span></div></div>';
    }).join('');
    $$('[data-srun]', box).forEach((b) => b.addEventListener('click', () => runScheduledFlow(list[b.dataset.srun])));
    $$('[data-scancel]', box).forEach((b) => b.addEventListener('click', () => cancelFlow(list[b.dataset.scancel])));
    $$('[data-sforget]', box).forEach((b) => b.addEventListener('click', () => {
      const l = S.store.get(schedKey()) || [];
      l.splice(Number(b.dataset.sforget), 1);
      S.store.set(schedKey(), l);
      renderScheduled();
    }));
  }
  function saveScheduled(entry) {
    const l = S.store.get(schedKey()) || [];
    if (!l.find((x) => x.hash === entry.hash)) l.push(entry);
    S.store.set(schedKey(), l);
  }

  // =====================================================================================================
  // phrase (unlock) and key generation
  // =====================================================================================================
  /// Returns the phrase for the current vault, asking for it if needed. Rejects with null if the user closes.
  async function getPhrase(force) {
    const k = lc(S.vault);
    if (S.phrase[k] && !force) return S.phrase[k];
    if (S.phrase[k] && force) return S.phrase[k];
    const D = KeyDlg.open('Unlock with your phrase');
    D.body(
      '<p>This vault is locked with a post-quantum key. Enter its 24-word phrase to sign owner commands.</p>' +
      '<label class="fld"><span class="lbl">Phrase</span><textarea id="ul-phrase" class="inp phrase-inp" rows="4" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="word1 word2 … word24"></textarea></label>' +
      '<label class="chk"><input type="checkbox" id="ul-keep"> Keep it unlocked in this tab (memory only; gone when you close or reload the tab)</label>' +
      '<p class="note small">The phrase never leaves this browser and is never saved. It is used to build your key in a background worker.</p>' +
      '<div id="ul-prog"></div><p class="err-text" id="ul-err"></p>'
    );
    for (;;) {
      const r = await D.foot([{ label: 'Cancel', value: null }, { label: 'Unlock', cls: 'blue', value: 'go' }]);
      if (!r) { D.close(); throw null; } // eslint-disable-line no-throw-literal
      const phrase = normPhrase(D.el('#ul-phrase').value);
      const keep = D.el('#ul-keep').checked;
      D.el('#ul-err').textContent = '';
      if (phrase.split(' ').length < 12) { D.el('#ul-err').textContent = 'Enter the whole phrase (24 words).'; continue; }
      D.setBusy(true);
      D.el('#ul-prog').innerHTML = '<div class="bar"><i style="width:0%"></i></div><p class="small muted" id="ul-stage">Building your key (this takes a few seconds)…</p>';
      try {
        const res = await PQ.key(phrase, (p, stage) => { const i = D.el('#ul-prog .bar i'); if (i) i.style.width = Math.round(p * 100) + '%'; D.el('#ul-stage').textContent = (stage || 'Building your key') + ' · ' + Math.round(p * 100) + '%'; });
        D.setBusy(false);
        D.el('#ul-prog').innerHTML = '';
        if (lc(res.root) !== lc(S.info.pqRoot) || lc(res.id) !== lc(S.info.pqId)) {
          PQ.forget();
          D.el('#ul-err').textContent = 'This phrase does not match the vault\'s post-quantum key. Check the words and their order.';
          continue;
        }
        S.phrase[k] = phrase;
        S.keep[k] = keep;
        D.close();
        renderSession();
        return phrase;
      } catch (e) {
        D.setBusy(false);
        D.el('#ul-prog').innerHTML = '';
        D.el('#ul-err').textContent = errorText(e);
      }
    }
  }
  function normPhrase(s) { return String(s || '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' '); }
  function lockNow() {
    S.phrase = {};
    S.keep = {};
    PQ.forget();
    renderSession();
    if (S.vault && S.info) renderVaultHead();
    toast('Phrase forgotten. You will be asked for it again.', 'info');
  }

  /// Key wizard: generate (show once, confirm, re-type 3 words) or import. Resolves {phrase, id, root} or null.
  async function keyWizard(mode) {
    const D = KeyDlg.open(mode === 'import' ? 'Use an existing phrase' : 'Your new 24-word phrase');
    let phrase;
    if (mode === 'import') {
      D.body(
        '<p>Enter the phrase you already have. It must be the exact words, in order.</p>' +
        '<label class="fld"><span class="lbl">Phrase</span><textarea id="kw-phrase" class="inp phrase-inp" rows="4" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea></label><p class="err-text" id="kw-err"></p>'
      );
      for (;;) {
        const r = await D.foot([{ label: 'Cancel', value: null }, { label: 'Continue', cls: 'blue', value: 'go' }]);
        if (!r) { D.close(); return null; }
        phrase = normPhrase(D.el('#kw-phrase').value);
        const n = phrase ? phrase.split(' ').length : 0;
        if (n < 12) { D.el('#kw-err').textContent = 'Enter the whole phrase (24 words).'; continue; }
        if (!ethers.Mnemonic.isValidMnemonic(phrase)) {
          D.el('#kw-err').textContent = 'Warning: this is not a standard 24-word phrase (a word or the checksum is off). Press Continue again to use it anyway.';
          const again = await D.foot([{ label: 'Cancel', value: null }, { label: 'Use it anyway', cls: 'coral', value: 'go' }]);
          if (!again) { D.close(); return null; }
        }
        break;
      }
    } else {
      phrase = ethers.Mnemonic.entropyToPhrase(ethers.randomBytes(32));
      const words = phrase.split(' ');
      D.body(
        '<div class="callout coral"><b>Write these 24 words on paper, in order.</b> They are shown once. Anyone with this phrase <i>and</i> your wallet key controls the vault. Without the phrase, the vault can never run an owner command again: there is no reset.</div>' +
        '<ol class="words">' + words.map((w) => '<li><span>' + esc(w) + '</span></li>').join('') + '</ol>' +
        '<div class="btn-row"><button class="btn light sm" type="button" id="kw-copy">Copy</button><span class="small muted">Copying puts the phrase on your clipboard; clear it afterwards.</span></div>' +
        '<label class="chk"><input type="checkbox" id="kw-wrote"> I wrote the 24 words down and will keep them safe</label><p class="err-text" id="kw-err"></p>'
      );
      D.el('#kw-copy').addEventListener('click', () => navigator.clipboard && navigator.clipboard.writeText(phrase).then(() => toast('Phrase copied. Paste it somewhere safe, then clear your clipboard.', 'warn')));
      const r = await D.foot([{ label: 'Cancel', value: null }, { label: 'Next', cls: 'blue', value: 'go', check: () => { const ok = D.el('#kw-wrote').checked; if (!ok) D.el('#kw-err').textContent = 'Confirm that you wrote the words down.'; return ok; } }]);
      if (!r) { D.close(); return null; }
      // re-type 3 random words
      const pos = [];
      while (pos.length < 3) { const p = ethers.randomBytes(1)[0] % 24; if (!pos.includes(p)) pos.push(p); }
      pos.sort((a, b) => a - b);
      D.body('<p>Check: type these words from your paper copy.</p>' + pos.map((p) => '<label class="fld"><span class="lbl">Word #' + (p + 1) + '</span><input class="inp" data-pos="' + p + '" autocomplete="off" autocapitalize="off" spellcheck="false"></label>').join('') + '<p class="err-text" id="kw-err"></p>');
      for (;;) {
        const r2 = await D.foot([{ label: 'Cancel', value: null }, { label: 'Check', cls: 'blue', value: 'go' }]);
        if (!r2) { D.close(); return null; }
        const bad = $$('[data-pos]', D.dlg).filter((el) => normPhrase(el.value) !== words[Number(el.dataset.pos)]);
        if (bad.length) { D.el('#kw-err').textContent = 'Word #' + (Number(bad[0].dataset.pos) + 1) + ' does not match. Check your paper copy.'; continue; }
        break;
      }
    }
    D.body('<p>Building your post-quantum key. This takes a few seconds; keep this tab open.</p><div class="bar"><i style="width:0%"></i></div><p class="small muted" id="kw-stage"></p><p class="err-text" id="kw-err"></p>');
    D.setBusy(true);
    try {
      const res = await PQ.key(phrase, (p, stage) => { D.el('.bar i').style.width = Math.round(p * 100) + '%'; D.el('#kw-stage').textContent = (stage || 'Building') + ' · ' + Math.round(p * 100) + '%'; });
      D.setBusy(false);
      D.close();
      return { phrase, id: res.id, root: res.root };
    } catch (e) {
      D.setBusy(false);
      D.el('#kw-err').textContent = errorText(e);
      await D.foot([{ label: 'Close', value: null }]);
      D.close();
      return null;
    }
  }

  // =====================================================================================================
  // review sheet + owner action flow
  // =====================================================================================================
  function callsListHtml(calls) {
    return '<ol class="calls">' + calls.map((c) => '<li>' + esc(describeCall(c, S.reg)) + '</li>').join('') + '</ol>' +
      '<details class="raw"><summary>Show the raw calls</summary><pre>' + esc(calls.map((c, k) => '#' + (k + 1) + ' to ' + c.target + '\n   value ' + String(c.value) + ' wei\n   data ' + c.data).join('\n')) + '</pre></details>';
  }
  function flag(label, val, cls) { return '<div class="flag ' + (cls || '') + '"><span>' + esc(label) + '</span><b>' + val + '</b></div>'; }

  const OWNER_STEPS = (locked) => [
    ...(locked ? [{ key: 'sign', label: 'Post-quantum signature' }] : []),
    { key: 'simulate', label: 'Check the batch (simulation)' },
    { key: 'wallet', label: 'Confirm in your wallet' },
    { key: 'mined', label: 'Wait for the block' },
  ];

  /// Review + sign + send an owner batch. opts: { title, calls, intro?, after?(res) }
  async function ownerAction(opts) {
    if (S.busy) { toast('Another action is in progress.', 'warn'); return null; }
    if (!S.deployed || !S.vault) { toast('Contracts not deployed yet.', 'warn'); return null; }
    const calls = opts.calls.map(normCall);
    try { S.info = await readVaultInfo(S.vault); buildReg(); } catch (e) { toastErr(e); return null; }
    const i = S.info;
    let exit = false;
    try { exit = await vaultRead(S.vault).isExit(calls); } catch (_) { exit = localIsExit(calls, { gate: S.ct.gate, exitTo: i.exitTo }); }
    const mode = i.delay > 0 && !exit ? 'schedule' : 'run';
    const index = i.pqLocked ? pickPqIndex(i.pqNext, S.store.get(pqStoreKey(S.vault, i.pqRoot))) : null;
    const owner = isOwner();

    const D = Sheet.open(opts.title);
    D.body(
      (opts.intro ? '<p>' + opts.intro + '</p>' : '') +
      '<h3 class="h-xs">What this batch does</h3>' + callsListHtml(calls) +
      '<div class="flags">' +
      flag('Exit', exit ? 'Yes: it only narrows what can happen' : 'No', exit ? 'mint' : '') +
      flag('Timelock', i.delay === 0 ? 'Off: runs now' : exit ? 'Skipped (exits are never delayed)' : 'Applies: it is scheduled now and can run after ' + esc(fmtDur(i.delay)), mode === 'schedule' ? 'cobalt' : '') +
      flag('Post-quantum signature', i.pqLocked ? 'Yes, index ' + index.toLocaleString() + ' (each index is used once)' : 'Not used (lock off)', i.pqLocked ? 'mint' : 'butter') +
      flag('Sent from', S.account ? esc(short(S.account)) + (owner ? ' (owner)' : ' (NOT the owner)') : 'Connect your wallet', owner ? '' : 'coral') +
      '</div>' +
      (owner ? '' : '<div class="callout coral">The connected wallet is not this vault\'s owner, so this would fail. Switch to the owner wallet.</div>') +
      '<p class="small muted">Unaudited contracts. Read every line above before you sign.</p>'
    );
    const choice = await D.foot([
      { label: 'Cancel', value: null },
      { label: mode === 'schedule' ? 'Sign and schedule' : 'Sign and run', cls: 'blue', value: mode, disabled: !owner && !!S.account },
    ]);
    if (!choice) { D.close(); return null; }
    return execOwner({ action: mode, calls, title: opts.title, after: opts.after });
  }

  /// Executes run / schedule / cancel / runScheduled with progress in the sheet.
  async function execOwner({ action, calls, hash, title, after }) {
    const D = Sheet;
    S.busy = true;
    const vk = lc(S.vault);
    let signer;
    try {
      signer = await getSigner();
    } catch (e) {
      S.busy = false;
      D.body('<p class="err-text">' + esc(errorText(e)) + '</p>');
      await D.foot([{ label: 'Close', value: null }]);
      D.close();
      return null;
    }
    const locked = action !== 'runScheduled' && S.info.pqLocked;
    let phrase = null;
    if (locked) {
      try { phrase = await getPhrase(); } catch (e) { S.busy = false; if (e) toastErr(e); D.close(); return null; }
      if (!D.dlg.open) D.open(title);
    }
    D.body(stepsHtml(OWNER_STEPS(locked)));
    D.setBusy(true);
    const order = OWNER_STEPS(locked).map((s) => s.key);
    let cur = null;
    const advance = (k) => {
      if (cur) setStep(cur, 'done');
      cur = k;
      setStep(k, 'active');
    };
    try {
      const res = await ownerCommand({
        action, calls, hash, owner: S.account,
        vault: vaultRead(S.vault),
        writer: new ethers.Contract(S.vault, ABI().WardVault, signer),
        store: S.store,
        pq: locked ? { sign: (idx, d, root, onP) => PQ.sign(phrase, idx, d, root, onP) } : null,
        onStep: (s, info) => {
          if (s === 'sign') { advance('sign'); setStep('sign', 'active', 'index ' + info.index.toLocaleString()); setBar(0, 'Signing…'); }
          else if (s === 'sign-progress') setBar(info.progress, (info.stage || 'Signing') + ' · ' + Math.round(info.progress * 100) + '%');
          else if (s === 'simulate') { setBar(null); advance('simulate'); }
          else if (s === 'wallet') advance('wallet');
          else if (s === 'mined') { advance('mined'); setStep('mined', 'active', '<a href="' + explorerTx(info.hash) + '" target="_blank" rel="noopener">view tx ↗</a>'); }
          else if (s === 'done') { setStep('mined', 'done'); cur = null; }
        },
      });
      if (!S.keep[vk] && locked) { delete S.phrase[vk]; PQ.forget(); }
      if (action === 'schedule') {
        const at = Number(await vaultRead(S.vault).readyAt(res.hash));
        saveScheduled({ hash: res.hash, title, calls: serializeCalls(calls), readyAt: at, at: Date.now() });
      }
      D.setBusy(false);
      S.busy = false;
      const msg = action === 'schedule' ? 'Scheduled. It can run from ' + fmtTime(await vaultRead(S.vault).readyAt(res.hash)) + '. Find it under Overview → Scheduled batches.'
        : action === 'cancel' ? 'Cancelled.' : 'Done.';
      D.el('#prog-result').innerHTML = '<div class="callout mint"><b>' + esc(msg) + '</b> <a href="' + explorerTx(res.tx.hash) + '" target="_blank" rel="noopener">View transaction ↗</a></div>';
      toast(esc(title) + ': ' + esc(msg), 'ok');
      if (after) { try { await after(res); } catch (_) { /* ignore */ } }
      await loadVault(S.vault);
      await D.foot([{ label: 'Close', cls: 'blue', value: null }]);
      D.close();
      return res;
    } catch (e) {
      if (!S.keep[vk] && locked) { delete S.phrase[vk]; PQ.forget(); }
      if (cur) setStep(cur, 'err');
      setBar(null);
      D.setBusy(false);
      S.busy = false;
      D.el('#prog-result').innerHTML = '<div class="callout coral"><b>Not done.</b> ' + esc(errorText(e, S.reg)) + '</div>' +
        (order.includes('sign') && cur === 'simulate' ? '<p class="small muted">The signing index was set aside and will not be used again; the next try uses a fresh one.</p>' : '');
      renderSession();
      await D.foot([{ label: 'Close', value: null }]);
      D.close();
      return null;
    }
  }

  async function runScheduledFlow(entry) {
    if (S.busy) return;
    const calls = deserializeCalls(entry.calls);
    const D = Sheet.open('Run scheduled batch');
    D.body('<p><b>' + esc(entry.title) + '</b></p>' + callsListHtml(calls) + '<div class="flags">' + flag('Post-quantum signature', 'Not needed (it was signed when scheduled)') + flag('Sent from', S.account ? esc(short(S.account)) : 'Connect your wallet', isOwner() ? '' : 'coral') + '</div>');
    const r = await D.foot([{ label: 'Cancel', value: null }, { label: 'Run it', cls: 'blue', value: 'go' }]);
    if (!r) { D.close(); return; }
    const res = await execOwner({ action: 'runScheduled', calls, title: entry.title });
    if (res) dropScheduled(entry.hash);
    renderScheduled();
  }
  async function cancelFlow(entry) {
    if (S.busy) return;
    const calls = deserializeCalls(entry.calls);
    const D = Sheet.open('Cancel scheduled batch');
    D.body('<p>Cancel <b>' + esc(entry.title) + '</b>? It will never run.</p>' + callsListHtml(calls) + '<div class="flags">' + flag('Post-quantum signature', S.info.pqLocked ? 'Yes' : 'Not used (lock off)') + '</div>');
    const r = await D.foot([{ label: 'Keep it', value: null }, { label: 'Sign and cancel', cls: 'coral', value: 'go' }]);
    if (!r) { D.close(); return; }
    const res = await execOwner({ action: 'cancel', hash: entry.hash, calls, title: 'Cancel: ' + entry.title });
    if (res) dropScheduled(entry.hash);
    renderScheduled();
  }
  function dropScheduled(hash) {
    S.store.set(schedKey(), (S.store.get(schedKey()) || []).filter((x) => x.hash !== hash));
  }

  /// Plain transaction (not an owner command): deposit, create vault, trigger.
  async function simpleTx({ title, lines, notes, steps }) {
    if (S.busy) { toast('Another action is in progress.', 'warn'); return null; }
    const D = Sheet.open(title);
    D.body('<ol class="calls">' + lines.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ol>' + (notes || ''));
    const r = await D.foot([{ label: 'Cancel', value: null }, { label: 'Confirm', cls: 'blue', value: 'go' }]);
    if (!r) { D.close(); return null; }
    S.busy = true;
    let signer;
    try { signer = await getSigner(); } catch (e) { S.busy = false; D.body('<p class="err-text">' + esc(errorText(e)) + '</p>'); await D.foot([{ label: 'Close', value: null }]); D.close(); return null; }
    const st = [];
    steps.forEach((s, k) => { st.push({ key: 's' + k + 'w', label: s.label + ': confirm in wallet' }, { key: 's' + k + 'm', label: s.label + ': wait for the block' }); });
    D.body(stepsHtml(st));
    D.setBusy(true);
    let cur = null;
    const results = [];
    try {
      for (let k = 0; k < steps.length; k++) {
        if (steps[k].skip && (await steps[k].skip())) { setStep('s' + k + 'w', 'done', 'not needed'); setStep('s' + k + 'm', 'done'); continue; }
        cur = 's' + k + 'w'; setStep(cur, 'active');
        if (steps[k].simulate) await steps[k].simulate();
        const tx = await steps[k].send(signer);
        setStep(cur, 'done');
        cur = 's' + k + 'm'; setStep(cur, 'active', '<a href="' + explorerTx(tx.hash) + '" target="_blank" rel="noopener">view tx ↗</a>');
        const rc = await tx.wait();
        if (!rc || rc.status !== 1) throw new Error('The transaction failed on chain.');
        setStep(cur, 'done');
        results.push(rc);
      }
      D.setBusy(false);
      S.busy = false;
      D.el('#prog-result').innerHTML = '<div class="callout mint"><b>Done.</b></div>';
      toast(esc(title) + ': done.', 'ok');
      return { D, results };
    } catch (e) {
      if (cur) setStep(cur, 'err');
      D.setBusy(false);
      S.busy = false;
      D.el('#prog-result').innerHTML = '<div class="callout coral"><b>Not done.</b> ' + esc(errorText(e, S.reg)) + '</div>';
      await D.foot([{ label: 'Close', value: null }]);
      D.close();
      return null;
    }
  }
  async function finishSimple(res) {
    if (!res) return;
    await res.D.foot([{ label: 'Close', cls: 'blue', value: null }]);
    res.D.close();
  }

  // =====================================================================================================
  // create vault
  // =====================================================================================================
  const CREATE = { key: null, salt: null };
  function lockChoice() { const r = $('input[name="lock"]:checked'); return r ? r.value : 'pq'; }
  async function updatePredicted() {
    const el = $('#create-predicted');
    if (!el) return;
    show('#create-key-box', lockChoice() === 'pq');
    $('#create-key-status').innerHTML = CREATE.key ? '<b class="t-mint">Ready</b> · id <code>' + esc(CREATE.key.id) + '</code>' : 'No key yet';
    if (!S.deployed) { el.textContent = 'Contracts not deployed yet'; return; }
    if (!S.account) { el.textContent = 'Connect your wallet'; return; }
    if (lockChoice() === 'pq' && !CREATE.key) { el.textContent = 'Set up the key first'; return; }
    if (!CREATE.salt) CREATE.salt = ethers.hexlify(ethers.randomBytes(32));
    const [id, root] = createIdRoot();
    try { el.textContent = await S.C.factory.predictVault(S.account, id, root, CREATE.salt); } catch (e) { el.textContent = 'Could not compute: ' + errorText(e); }
  }
  function createIdRoot() {
    if (lockChoice() === 'pq' && CREATE.key) return [CREATE.key.id, CREATE.key.root];
    return ['0x' + '00'.repeat(16), ethers.ZeroHash];
  }
  async function createFlow() {
    if (!S.deployed) { toast('Contracts not deployed yet on this network.', 'warn'); return; }
    if (!S.account && !(await connectWallet())) return;
    const locked = lockChoice() === 'pq';
    if (locked && !CREATE.key) { toast('Set up the post-quantum key first (generate a phrase or use one you have).', 'warn'); return; }
    if (!CREATE.salt) CREATE.salt = ethers.hexlify(ethers.randomBytes(32));
    const [id, root] = createIdRoot();
    const salt = CREATE.salt;
    let predicted;
    try { predicted = await S.C.factory.predictVault(S.account, id, root, salt); } catch (e) { toastErr(e); return; }
    const res = await simpleTx({
      title: 'Create a vault',
      lines: [
        'Create a vault owned by ' + S.account + ' (your connected wallet)',
        locked ? 'Lock it with your post-quantum key (id ' + id + '): every owner command will need your phrase' : 'No post-quantum lock (you can turn it on later)',
        'Vault address: ' + predicted,
      ],
      notes: '<p class="small muted">This is a plain transaction from your wallet. No funds move. Unaudited contracts.</p>',
      steps: [{
        label: 'Create vault',
        simulate: () => S.C.factory.createVault.staticCall(S.account, id, root, salt, { from: S.account }),
        send: (signer) => new ethers.Contract(S.ct.factory, ABI().WardFactory, signer).createVault(S.account, id, root, salt),
      }],
    });
    if (!res) return;
    rememberVault(predicted, true);
    if (locked && CREATE.key.phrase) { S.phrase[lc(predicted)] = CREATE.key.phrase; S.keep[lc(predicted)] = false; }
    CREATE.key = null;
    CREATE.salt = null;
    await finishSimple(res);
    await refreshVaultList({ rescan: false });
    await selectVault(predicted);
    toast('Vault created. Next: set an exit address in Safety, then deposit.', 'ok', 9000);
  }

  // =====================================================================================================
  // tabs
  // =====================================================================================================
  function selectTab(t, render = true) {
    if (!['overview', 'deposit', 'agents', 'automation', 'safety', 'activity'].includes(t)) t = 'overview';
    S.tab = t;
    $$('.tab').forEach((b) => {
      const on = b.dataset.tab === t;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      // on narrow screens the tab strip scrolls sideways: keep the chosen tab in view
      if (on && b.parentElement.scrollWidth > b.parentElement.clientWidth) {
        const p = b.parentElement;
        p.scrollTo({ left: p.scrollLeft + b.getBoundingClientRect().left - p.getBoundingClientRect().left - (p.clientWidth - b.offsetWidth) / 2 });
      }
    });
    $$('.panel').forEach((p) => show(p, p.dataset.panel === t));
    setHash();
    if (render) renderTab(t);
  }
  function renderTab(t) {
    if (!S.info) return;
    const f = { overview: renderOverview, deposit: renderDeposit, agents: renderAgents, automation: renderDca, safety: renderSafety, activity: renderActivity }[t];
    if (f) Promise.resolve(f()).catch(toastErr);
  }
  function tokenOptions(sel, { includeEth = true, other = false } = {}) {
    const opts = tokenList().filter((t) => includeEth || !sameAddr(t.address, ETH)).map((t) => '<option value="' + esc(t.address) + '">' + esc(t.symbol) + '</option>');
    if (other) opts.push('<option value="other">Other token…</option>');
    const prev = sel.value;
    sel.innerHTML = opts.join('');
    if (prev && $$('option', sel).some((o) => o.value === prev)) sel.value = prev;
  }

  // ---------------------------------------------------------------- deposit
  async function renderDeposit() {
    const sel = $('#dep-asset');
    tokenOptions(sel);
    await depositQuote();
  }
  async function depositQuote() {
    const box = $('#dep-quote');
    const token = $('#dep-asset').value;
    const t = S.tokens[lc(token)];
    if (!t || !S.C.router) { box.innerHTML = ''; return null; }
    try {
      const [bps, cap, dep] = await Promise.all([S.C.router.feeBps(), S.C.router.capPerVault(token), S.C.router.deposited(S.vault, token)]);
      let walletBal = null;
      if (S.account) walletBal = sameAddr(token, ETH) ? await S.rp.getBalance(S.account) : await new ethers.Contract(token, ERC20_ABI, S.rp).balanceOf(S.account);
      const left = cap > dep ? cap - dep : 0n;
      let amt = null;
      try { amt = parseAmt($('#dep-amt').value, t.decimals); } catch (_) { amt = null; }
      const fee = amt ? (amt * BigInt(bps)) / 10000n : 0n;
      box.innerHTML =
        '<div class="kv"><span>Router fee</span><b>' + (Number(bps) / 100) + '%</b></div>' +
        (amt ? '<div class="kv"><span>Fee on this deposit</span><b>' + fmtAmt(fee, t.decimals) + ' ' + esc(t.symbol) + '</b></div><div class="kv"><span>The vault receives</span><b>' + fmtAmt(amt - fee, t.decimals) + ' ' + esc(t.symbol) + '</b></div>' : '') +
        (cap === 0n ? '<div class="kv"><span>Cap</span><b class="t-coral">' + esc(t.symbol) + ' is not accepted by the router</b></div>'
          : '<div class="kv"><span>Room left under this vault\'s cap</span><b>' + fmtAmt(left, t.decimals) + ' of ' + fmtAmt(cap, t.decimals) + ' ' + esc(t.symbol) + '</b></div>') +
        (walletBal !== null ? '<div class="kv"><span>Your wallet</span><b>' + fmtAmt(walletBal, t.decimals) + ' ' + esc(t.symbol) + '</b></div>' : '') +
        (amt && amt > left ? '<p class="err-text">That is more than the room left under the cap.</p>' : '');
      return { bps, cap, dep, left, t };
    } catch (e) { box.innerHTML = '<p class="err-text">' + esc(errorText(e)) + '</p>'; return null; }
  }
  async function depositFlow(ev) {
    ev.preventDefault();
    if (!S.deployed) return;
    const token = $('#dep-asset').value;
    const t = S.tokens[lc(token)];
    let amt;
    try { amt = parseAmt($('#dep-amt').value, t.decimals); if (amt === 0n) throw new Error('Enter an amount above zero.'); } catch (e) { toast(esc(e.message), 'err'); return; }
    if (!S.account && !(await connectWallet())) return;
    const q = await depositQuote();
    if (!q) return;
    if (q.cap === 0n) { toast(esc(t.symbol) + ' is not accepted by the router. Send it directly instead.', 'err'); return; }
    if (amt > q.left) { toast('That is more than the room left under this vault\'s cap.', 'err'); return; }
    const fee = (amt * BigInt(q.bps)) / 10000n;
    const router = S.ct.depositRouter;
    const isEth = sameAddr(token, ETH);
    const lines = [
      'Deposit ' + fmtAmt(amt, t.decimals) + ' ' + t.symbol + ' into vault ' + S.vault + ' through the deposit router',
      'Router fee ' + Number(q.bps) / 100 + '%: ' + fmtAmt(fee, t.decimals) + ' ' + t.symbol + '; the vault receives ' + fmtAmt(amt - fee, t.decimals) + ' ' + t.symbol,
    ];
    if (!isEth) lines.unshift('Approve the router to take exactly ' + fmtAmt(amt, t.decimals) + ' ' + t.symbol + ' from your wallet (skipped if already approved)');
    const steps = isEth
      ? [{ label: 'Deposit', simulate: () => S.C.router.depositETH.staticCall(S.vault, { from: S.account, value: amt }), send: (s) => new ethers.Contract(router, ABI().WardDepositRouter, s).depositETH(S.vault, { value: amt }) }]
      : [
        { label: 'Approve', skip: async () => (await new ethers.Contract(token, ERC20_ABI, S.rp).allowance(S.account, router)) >= amt, send: (s) => new ethers.Contract(token, ERC20_ABI, s).approve(router, amt) },
        { label: 'Deposit', simulate: () => S.C.router.deposit.staticCall(S.vault, token, amt, { from: S.account }), send: (s) => new ethers.Contract(router, ABI().WardDepositRouter, s).deposit(S.vault, token, amt) },
      ];
    const res = await simpleTx({ title: 'Deposit', lines, steps, notes: '<p class="small muted">Sending to the vault address directly also works and skips the fee and the cap.</p>' });
    if (res) { $('#dep-amt').value = ''; await finishSimple(res); await loadVault(S.vault); }
  }

  // ---------------------------------------------------------------- agents
  async function renderAgents() {
    renderAgentForm();
    const box = $('#ag-list');
    box.innerHTML = '<p class="muted small">Loading agents…</p>';
    let logs;
    try { logs = await gateScan(S.vault); } catch (e) { box.innerHTML = '<p class="err-text">Could not load agents: ' + esc(errorText(e)) + '</p>'; return; }
    const agents = [];
    for (const l of logs) if (l.n === 'AgentSet' && !agents.find((a) => sameAddr(a, l.a[1]))) agents.push(l.a[1]);
    if (!agents.length) { box.innerHTML = '<p class="empty">No agents yet. Add one below.</p>'; return; }
    const g = S.C.gate;
    const now = await chainNow();
    const rows = await Promise.all(agents.map(async (a) => {
      const tokens = [];
      for (const l of logs) if (l.n === 'CapSet' && sameAddr(l.a[1], a) && !tokens.find((t) => sameAddr(t, l.a[2]))) tokens.push(l.a[2]);
      for (const t of tokens) { if (!S.tokens[lc(t)] && !sameAddr(t, ETH)) await ensureToken(t).catch(() => {}); }
      const [until, uni, caps] = await Promise.all([
        g.agentUntil(S.vault, a), g.canUse(S.vault, a, S.ct.uniswapAdapter),
        Promise.all(tokens.map((t) => g.capOf(S.vault, a, t).then((c) => ({ token: t, c })))),
      ]);
      return { a, until: BigInt(until), uni, caps };
    }));
    box.innerHTML = rows.map((r) => {
      const u = r.until;
      const status = u === 0n ? badge('Revoked', 'plain') : u <= BigInt(now) ? badge('Lease ended ' + esc(fmtTime(u)), 'butter') : badge(u >= U64_MAX ? 'Active, no expiry' : 'Active until ' + esc(fmtTime(u)), 'mint');
      const caps = r.caps.filter((x) => Number(x.c[2]) > 0).map((x) => {
        const d = tokDec(S.reg, x.token), s = tokSym(S.reg, x.token);
        return '<li>' + esc(s) + ': used ' + fmtAmt(x.c[1], d) + ' of ' + fmtAmt(x.c[0], d) + ' per ' + esc(periodLabel(x.c[2])) + ' · <b>' + fmtAmt(x.c[4], d) + ' left</b></li>';
      }).join('');
      const live = u > BigInt(now);
      return '<div class="agent"><div class="agent-top"><code class="addr">' + esc(r.a) + '</code>' + status + '</div>' +
        '<div class="small muted">Uniswap adapter: ' + (r.uni ? 'allowed' : 'not allowed') + '</div>' +
        (caps ? '<ul class="caps small">' + caps + '</ul>' : '<div class="small muted">No caps set</div>') +
        '<div class="btn-row">' +
        '<select class="inp sm-inp" data-renew-sel="' + esc(r.a) + '"><option value="86400">1 day</option><option value="604800" selected>7 days</option><option value="2592000">30 days</option></select>' +
        '<button class="btn light sm" data-renew="' + esc(r.a) + '">' + (live ? 'Renew lease' : 'Give a new lease') + '</button>' +
        (live ? '<button class="btn coral sm" data-revoke="' + esc(r.a) + '">Revoke now</button>' : '') +
        '</div></div>';
    }).join('');
    $$('[data-revoke]', box).forEach((b) => b.addEventListener('click', () => ownerAction({
      title: 'Revoke agent', calls: [gateCall(S.ct.gate, 'revokeAgent', [b.dataset.revoke])],
      intro: 'Revoking is an exit: it takes effect at once, even with a timelock.', after: renderAgents,
    })));
    $$('[data-renew]', box).forEach((b) => b.addEventListener('click', async () => {
      const secs = Number($('[data-renew-sel="' + b.dataset.renew + '"]', box).value);
      const until = (await chainNow()) + secs;
      ownerAction({ title: 'Renew agent lease', calls: [gateCall(S.ct.gate, 'setAgent', [b.dataset.renew, until])], after: renderAgents });
    }));
  }

  function marketPairs(m) {
    const a = m.tokenA, b = m.tokenB;
    return [[a, b], [b, a]];
  }
  function renderAgentForm() {
    const box = $('#ag-markets');
    const checked = new Set($$('input[data-market]', box).filter((x) => x.checked).map((x) => x.dataset.market));
    const first = !box.dataset.init;
    box.dataset.init = '1';
    box.innerHTML = S.markets.map((m) => '<label class="chk"><input type="checkbox" data-market="' + esc(m.id) + '"' + (first || checked.has(m.id) || m.fresh ? ' checked' : '') + '> ' + esc(m.label) + '</label>').join('') || '<p class="small muted">No markets configured.</p>';
    S.markets.forEach((m) => { delete m.fresh; });
    $$('input[data-market]', box).forEach((x) => x.addEventListener('change', syncFloorRows));
    if (!$('#ag-caps').children.length) addCapRow(ETH, '0.1', 86400);
    $$('#ag-caps select[data-tok]').forEach((s) => { const v = s.value; tokenOptions(s, { other: true }); s.value = v; });
    $$('#ag-floors select').forEach((s) => { const v = s.value; tokenOptions(s); s.value = v; });
    syncFloorRows();
  }
  function addCapRow(token, amount, period) {
    const row = document.createElement('div');
    row.className = 'frow';
    row.innerHTML = '<select class="inp" data-tok></select><input class="inp mono-inp hidden" data-other placeholder="token 0x…" spellcheck="false"><input class="inp" data-amt inputmode="decimal" placeholder="amount"><span class="small muted">per</span><select class="inp" data-per><option value="3600">hour</option><option value="86400">day</option><option value="604800">7 days</option></select><button type="button" class="icon-btn sm" data-del aria-label="Remove">&#10005;</button>';
    tokenOptions($('[data-tok]', row), { other: true });
    if (token) $('[data-tok]', row).value = token;
    if (amount) $('[data-amt]', row).value = amount;
    if (period) $('[data-per]', row).value = String(period);
    $('[data-tok]', row).addEventListener('change', (e) => show($('[data-other]', row), e.target.value === 'other'));
    $('[data-del]', row).addEventListener('click', () => row.remove());
    $('#ag-caps').appendChild(row);
  }
  function addFloorRow(tin, tout, x) {
    const row = document.createElement('div');
    row.className = 'frow floor';
    row.innerHTML = '<span class="small">At least</span><input class="inp" data-x inputmode="decimal" placeholder="amount"><select class="inp" data-out></select><span class="small">per 1</span><select class="inp" data-in></select><button type="button" class="icon-btn sm" data-del aria-label="Remove">&#10005;</button>';
    tokenOptions($('[data-in]', row));
    tokenOptions($('[data-out]', row));
    if (tin) $('[data-in]', row).value = tin;
    if (tout) $('[data-out]', row).value = tout;
    if (x) $('[data-x]', row).value = x;
    $('[data-del]', row).addEventListener('click', () => row.remove());
    $('#ag-floors').appendChild(row);
  }
  function syncFloorRows() {
    const have = $$('#ag-floors .frow').map((r) => lc($('[data-in]', r).value) + '>' + lc($('[data-out]', r).value));
    for (const m of S.markets) {
      const cb = $('input[data-market="' + m.id + '"]');
      if (!cb || !cb.checked) continue;
      for (const [a, b] of marketPairs(m)) if (!have.includes(lc(a) + '>' + lc(b))) { addFloorRow(a, b, ''); have.push(lc(a) + '>' + lc(b)); }
    }
  }
  async function ponsLookup() {
    const info = $('#ag-pons-info');
    let token;
    try { token = parseAddr($('#ag-pons').value, 'token address'); } catch (e) { info.innerHTML = '<span class="err-text">' + esc(e.message) + '</span>'; return null; }
    info.textContent = 'Looking up…';
    try {
      const pons = new ethers.Contract(S.cfg.external.ponsFactory, PONS_ABI, S.rp);
      const L = await pons.getLaunchedToken(token);
      if (!L.exists) throw new Error('This token was not launched on Pons.');
      if (!sameAddr(L.pairToken, ZERO)) throw new Error('This Pons token is not paired with ETH; only ETH pairs are supported here.');
      const hooks = await pons.hookOf(token);
      const key = { currency0: ZERO, currency1: token, fee: Number(L.poolFee), tickSpacing: Number(L.tickSpacing), hooks };
      const id = await S.C.adapter.marketV4(key);
      const t = await ensureToken(token);
      if (!S.markets.find((m) => m.id === id)) S.markets.push({ id, kind: 'v4', label: 'ETH / ' + t.symbol + ' (Pons, Uniswap v4)', tokenA: ETH, tokenB: t.address, key, fresh: true });
      buildReg();
      info.innerHTML = '<span class="t-mint">Found ' + esc(t.symbol) + '</span> · fee ' + key.fee + ' · tick spacing ' + key.tickSpacing + ' · hook <code>' + esc(short(hooks)) + '</code>' + (Number(L.phase) !== undefined ? ' · phase ' + esc(String(L.phase)) : '');
      renderAgentForm();
      if (S.tab === 'automation') renderDcaForm();
      return id;
    } catch (e) { info.innerHTML = '<span class="err-text">' + esc(errorText(e)) + '</span>'; return null; }
  }
  async function agentFlow(ev) {
    ev.preventDefault();
    try {
      const agent = parseAddr($('#ag-addr').value, 'agent address');
      let secs = $('#ag-lease').value;
      if (secs === 'custom') {
        const days = Number($('#ag-lease-custom').value);
        if (!(days > 0) || days > 3650) throw new Error('Enter a lease of 1 to 3,650 days.');
        secs = Math.round(days * DAY);
      }
      const until = (await chainNow()) + Number(secs);
      const markets = $$('#ag-markets input[data-market]').filter((x) => x.checked).map((x) => x.dataset.market);
      const caps = [];
      for (const r of $$('#ag-caps .frow')) {
        let tok = $('[data-tok]', r).value;
        if (tok === 'other') tok = parseAddr($('[data-other]', r).value, 'token address');
        const t = sameAddr(tok, ETH) ? { decimals: 18 } : await ensureToken(tok);
        const limit = parseAmt($('[data-amt]', r).value, t.decimals, 'cap amount');
        caps.push({ token: tok, limit, period: Number($('[data-per]', r).value) });
      }
      const floors = [];
      for (const r of $$('#ag-floors .frow')) {
        const tin = $('[data-in]', r).value, tout = $('[data-out]', r).value;
        if (sameAddr(tin, tout)) throw new Error('A price floor needs two different tokens.');
        const xv = $('[data-x]', r).value.trim();
        if (!xv) throw new Error('Enter a price floor for ' + tokSym(S.reg, tin) + ' → ' + tokSym(S.reg, tout) + ', or remove that row.');
        floors.push({ tokenIn: tin, tokenOut: tout, rate: rateFromHuman(xv, tokDec(S.reg, tin), tokDec(S.reg, tout)) });
      }
      if (!markets.length) throw new Error('Pick at least one market.');
      if (!caps.length) throw new Error('Add at least one spending cap (the Gate refuses to move a token without one).');
      const calls = buildAgentBatch({ vault: S.vault, gate: S.ct.gate, adapter: S.ct.uniswapAdapter, agent, until, useAdapter: $('#ag-uni').checked, markets, caps, floors });
      await ownerAction({ title: 'Set up agent', calls, intro: 'The agent can act only inside these limits. You can revoke it at any time (revoking is an exit).', after: renderAgents });
    } catch (e) { toast(esc(errorText(e, S.reg)), 'err', 8000); }
  }

  // ---------------------------------------------------------------- automation (DCA)
  async function renderDca() {
    renderDcaForm();
    const box = $('#dca-status');
    box.innerHTML = '<p class="muted small">Loading…</p>';
    try {
      const g = S.C.gate, dca = S.ct.dcaModule;
      const [on, state] = await Promise.all([g.isModule(S.vault, dca), g.moduleState(S.vault, dca)]);
      const s = decodeDcaState(state);
      if (!on || !s) { box.innerHTML = '<p class="empty">No DCA running.</p>'; return; }
      let sw = null;
      try { sw = decodeSwapData(s.data); } catch (_) { /* unknown */ }
      if (sw && !sameAddr(sw.tokenOut, ETH) && !S.tokens[lc(sw.tokenOut)]) await ensureToken(sw.tokenOut).catch(() => {});
      if (sw && !sameAddr(sw.tokenIn, ETH) && !S.tokens[lc(sw.tokenIn)]) await ensureToken(sw.tokenIn).catch(() => {});
      const now = await chainNow();
      const [cap, rate] = sw ? await Promise.all([g.capOf(S.vault, dca, sw.tokenIn), g.minRate(S.vault, sw.tokenIn, sw.tokenOut)]) : [null, 0n];
      const due = s.runsLeft > 0 && now >= s.nextAt;
      box.innerHTML =
        '<div class="kv"><span>Status</span><b>' + (s.runsLeft === 0 ? 'Finished' : due ? '<span class="t-mint">Due now</span>' : 'Waiting') + '</b></div>' +
        (sw ? '<div class="kv"><span>Each run</span><b>' + esc(describeSwap(S.reg, sw)) + '</b></div>' : '') +
        '<div class="kv"><span>Every</span><b>' + esc(fmtDur(s.interval)) + '</b></div>' +
        '<div class="kv"><span>Runs left</span><b>' + s.runsLeft + '</b></div>' +
        '<div class="kv"><span>Next run</span><b>' + (s.runsLeft ? esc(fmtTime(s.nextAt)) + (s.nextAt > now ? ' (in ' + esc(fmtDur(s.nextAt - now)) + ')' : '') : '—') + '</b></div>' +
        (cap ? '<div class="kv"><span>Cap left</span><b>' + fmtAmt(cap[4], tokDec(S.reg, sw.tokenIn)) + ' ' + esc(tokSym(S.reg, sw.tokenIn)) + ' this ' + esc(periodLabel(cap[2])) + '</b></div>' : '') +
        (sw ? '<div class="kv"><span>Price floor</span><b>' + (BigInt(rate) ? 'at least ' + rateToHuman(rate, tokDec(S.reg, sw.tokenIn), tokDec(S.reg, sw.tokenOut)) + ' ' + esc(tokSym(S.reg, sw.tokenOut)) + ' per 1 ' + esc(tokSym(S.reg, sw.tokenIn)) : '<span class="t-coral">none: runs will fail</span>') + '</b></div>' : '') +
        (S.info.paused ? '<p class="err-text">The Gate is paused: runs will fail until you unpause.</p>' : '') +
        '<div class="btn-row"><button class="btn blue sm" id="dca-trigger"' + (due && !S.info.paused ? '' : ' disabled') + '>Run now (if due)</button><button class="btn light sm" id="dca-stop">Stop DCA</button></div>' +
        '<p class="small muted">Anyone can trigger a due run (a keeper, or you). Triggering costs only gas and can do nothing but this swap, inside its cap and floor.</p>';
      $('#dca-trigger').addEventListener('click', dcaTrigger);
      $('#dca-stop').addEventListener('click', () => ownerAction({ title: 'Stop DCA', calls: [gateCall(S.ct.gate, 'setModule', [dca, false, '0x'])], after: renderDca }));
    } catch (e) { box.innerHTML = '<p class="err-text">' + esc(errorText(e)) + '</p>'; }
  }
  async function dcaTrigger() {
    const res = await simpleTx({
      title: 'Run DCA now',
      lines: ['Ask the Gate to run the DCA module for vault ' + S.vault + ' (only works if a run is due)'],
      notes: '<p class="small muted">You pay the gas. The swap itself uses the vault\'s funds, within its cap and price floor.</p>',
      steps: [{
        label: 'Trigger',
        simulate: () => S.C.gate.trigger.staticCall(S.vault, S.ct.dcaModule, { from: S.account }),
        send: (s) => new ethers.Contract(S.ct.gate, ABI().WardGate, s).trigger(S.vault, S.ct.dcaModule),
      }],
    });
    if (res) { await finishSimple(res); await loadVault(S.vault); renderDca(); }
  }
  /// Markets that can swap tokenIn -> tokenOut (ETH and WETH are the same on v3).
  function marketsFor(tin, tout) {
    const norm = (t, m) => (m.kind === 'v3' && S.cfg.external && sameAddr(t, S.cfg.external.weth) ? ETH : t);
    return S.markets.filter((m) => {
      const a = norm(tin, m), b = norm(tout, m);
      if (sameAddr(a, b)) return false;
      if (m.kind === 'v4' && (sameAddr(tin, S.cfg.external.weth) || sameAddr(tout, S.cfg.external.weth))) return false;
      return (sameAddr(a, m.tokenA) && sameAddr(b, m.tokenB)) || (sameAddr(a, m.tokenB) && sameAddr(b, m.tokenA));
    });
  }
  function renderDcaForm() {
    const tin = $('#dca-in'), tout = $('#dca-out');
    tokenOptions(tin);
    tokenOptions(tout);
    if (!tin.dataset.init) {
      tin.dataset.init = '1';
      tin.value = S.cfg.external.usdg;
      tout.value = ETH;
      if (!tin.value) tin.selectedIndex = 0;
    }
    dcaUpdate();
  }
  function dcaUpdate() {
    const tin = $('#dca-in').value, tout = $('#dca-out').value;
    const ms = marketsFor(tin, tout);
    const sel = $('#dca-market');
    const prev = sel.value;
    sel.innerHTML = ms.length ? ms.map((m) => '<option value="' + esc(m.id) + '">' + esc(m.label) + '</option>').join('') : '<option value="">No market for this pair</option>';
    if (prev && ms.find((m) => m.id === prev)) sel.value = prev;
    $('#dca-floor-lbl').textContent = 'Price floor: at least … ' + tokSym(S.reg, tout) + ' per 1 ' + tokSym(S.reg, tin);
    const q = $('#dca-quote');
    try {
      const amt = parseAmt($('#dca-amt').value, tokDec(S.reg, tin));
      const runs = parseInt($('#dca-runs').value, 10);
      const iv = Number($('#dca-int').value);
      const cap = dcaCapFor(amt, iv);
      q.innerHTML = '<div class="kv"><span>Total over all runs</span><b>' + fmtAmt(amt * BigInt(runs || 0), tokDec(S.reg, tin)) + ' ' + esc(tokSym(S.reg, tin)) + '</b></div>' +
        '<div class="kv"><span>Cap for the module</span><b>' + fmtAmt(cap.limit, tokDec(S.reg, tin)) + ' ' + esc(tokSym(S.reg, tin)) + ' per ' + esc(periodLabel(cap.period)) + '</b></div>';
    } catch (_) { q.innerHTML = ''; }
  }
  async function dcaFlow(ev) {
    ev.preventDefault();
    try {
      const tin = $('#dca-in').value, tout = $('#dca-out').value;
      if (sameAddr(tin, tout)) throw new Error('Pick two different tokens.');
      const m = S.markets.find((x) => x.id === $('#dca-market').value);
      if (!m) throw new Error('There is no market for this pair. Pick other tokens (or look up a Pons token under Agents).');
      const decIn = tokDec(S.reg, tin), decOut = tokDec(S.reg, tout);
      const amt = parseAmt($('#dca-amt').value, decIn, 'amount per run');
      if (amt === 0n) throw new Error('The amount per run must be above zero.');
      const runs = parseInt($('#dca-runs').value, 10);
      if (!(runs >= 1 && runs <= 100000)) throw new Error('Enter a number of runs from 1 to 100,000.');
      const iv = Number($('#dca-int').value);
      const floorX = $('#dca-floor').value.trim();
      if (!floorX) throw new Error('Set a price floor. Without one, the Gate refuses every swap.');
      const rate = rateFromHuman(floorX, decIn, decOut);
      const now = await chainNow();
      const nextAt = $('#dca-first').value === 'now' ? now : now + iv;
      const adapter = S.C.adapter;
      let data;
      if (m.kind === 'v3') {
        data = await adapter.encodeV3({ tokenIn: tin, tokenOut: tout, fee: m.fee, amountIn: amt, minOut: 0 });
      } else {
        if (amt >= 1n << 128n) throw new Error('Amount too large.');
        data = await adapter.encodeV4({ key: m.key, zeroForOne: sameAddr(tin, ETH), amountIn: amt, minOut: 0 });
      }
      const state = await S.C.dca.encodeState({ adapter: S.ct.uniswapAdapter, data, interval: iv, nextAt, runsLeft: runs });
      const cap = dcaCapFor(amt, iv);
      const calls = buildDcaBatch({ gate: S.ct.gate, dca: S.ct.dcaModule, adapter: S.ct.uniswapAdapter, state, market: m.id, tokenIn: tin, tokenOut: tout, capLimit: cap.limit, capPeriod: cap.period, rate });
      await ownerAction({ title: 'Set up DCA', calls, intro: 'Each run swaps a fixed amount through the Gate. Your cap and price floor apply to every run.', after: renderDca });
    } catch (e) { toast(esc(errorText(e, S.reg)), 'err', 8000); }
  }

  // ---------------------------------------------------------------- safety
  function renderSafety() {
    const i = S.info;
    $('#sf-paused').innerHTML = i.paused ? '<b class="t-coral">Paused</b>' : '<b>Active</b>';
    $('#sf-pauser').value = i.pauser || '';
    $('#sf-exit-now').textContent = i.exitTo || 'Not set';
    $('#sf-delay-now').textContent = i.delay ? fmtDur(i.delay) : 'Off';
    const opt = $$('#sf-delay option').find((o) => Number(o.value) === i.delay);
    if (opt) $('#sf-delay').value = opt.value;
    const fe = (x) => (BigInt(x) === 0n ? '0' : ethers.formatEther(x));
    $('#sf-gas-op').value = fe(i.gasTank.perOp); $('#sf-gas-day').value = fe(i.gasTank.perDay);
    $('#sf-exit-op').value = fe(i.exitTank.perOp); $('#sf-exit-day').value = fe(i.exitTank.perDay);
    tokenOptions($('#sf-wd-asset'));
    if (!$('#sf-wd-to').value && i.exitTo) $('#sf-wd-to').value = i.exitTo;
    wdQuote();
    const pq = $('#sf-pq');
    if (i.pqLocked) {
      pq.innerHTML = '<div class="kv"><span>Status</span><b class="t-mint">On</b></div><div class="kv"><span>Key id</span><code>' + esc(i.pqId) + '</code></div>' +
        '<div class="kv"><span>Used</span><b>' + i.pqNext.toLocaleString() + ' of 1,048,576</b></div>' +
        '<p class="small muted">Rotating sets a new phrase. The current phrase signs the change; afterwards only the new phrase works.</p>' +
        '<div class="btn-row"><button class="btn light sm" id="sf-rotate">Rotate to a new phrase</button><button class="btn light sm" id="sf-rotate-imp">Rotate to a phrase I have</button></div>';
      $('#sf-rotate').addEventListener('click', () => pqKeyFlow('new', true));
      $('#sf-rotate-imp').addEventListener('click', () => pqKeyFlow('import', true));
    } else {
      pq.innerHTML = '<div class="kv"><span>Status</span><b class="t-coral">Off</b></div><p class="small muted">Turn it on so every owner command also needs a signature from a 24-word phrase. A stolen wallet key alone then cannot move funds.</p>' +
        '<div class="btn-row"><button class="btn blue sm" id="sf-lock">Turn on with a new phrase</button><button class="btn light sm" id="sf-lock-imp">Use a phrase I have</button></div>';
      $('#sf-lock').addEventListener('click', () => pqKeyFlow('new', false));
      $('#sf-lock-imp').addEventListener('click', () => pqKeyFlow('import', false));
    }
  }
  async function pqKeyFlow(mode, rotate) {
    const k = await keyWizard(mode);
    if (!k) return;
    const res = await ownerAction({
      title: rotate ? 'Rotate the post-quantum key' : 'Turn on the post-quantum lock',
      calls: [selfCall(S.vault, 'setPqKey', [k.id, k.root])],
      intro: rotate ? 'Signed with your current phrase. Afterwards, only the new phrase works.' : 'After this, every owner command needs your phrase.',
    });
    if (res) {
      S.phrase[lc(S.vault)] = k.phrase; // the user just made it; memory only
      S.keep[lc(S.vault)] = false;
      renderSession();
      renderVaultHead();
    }
  }
  async function wdQuote() {
    const q = $('#sf-wd-quote');
    const tok = $('#sf-wd-asset').value;
    const bal = (S.info.balances.find((b) => sameAddr(b.token, tok)) || {}).amount;
    let to = null;
    try { to = parseAddr($('#sf-wd-to').value, 'address'); } catch (_) { to = null; }
    const isExit = !!(to && S.info.exitTo && sameAddr(to, S.info.exitTo));
    q.innerHTML = (bal !== undefined ? '<div class="kv"><span>Vault balance</span><b>' + fmtAmt(bal, tokDec(S.reg, tok)) + ' ' + esc(tokSym(S.reg, tok)) + '</b></div>' : '') +
      (to ? '<div class="kv"><span>Type</span><b>' + (isExit ? '<span class="t-mint">Exit: runs now, no timelock</span>' : S.info.delay ? '<span class="t-cobalt">Not an exit: scheduled, runs after ' + esc(fmtDur(S.info.delay)) + '</span>' : 'Regular transfer') + '</b></div>' : '');
  }
  async function withdrawFlow(ev) {
    ev.preventDefault();
    try {
      const tok = $('#sf-wd-asset').value;
      const to = parseAddr($('#sf-wd-to').value, 'recipient address');
      const amt = parseAmt($('#sf-wd-amt').value, tokDec(S.reg, tok));
      if (amt === 0n) throw new Error('Enter an amount above zero.');
      const bal = (S.info.balances.find((b) => sameAddr(b.token, tok)) || {}).amount;
      if (bal !== undefined && amt > bal) throw new Error('The vault holds only ' + fmtAmt(bal, tokDec(S.reg, tok)) + ' ' + tokSym(S.reg, tok) + '.');
      await ownerAction({ title: 'Withdraw', calls: [withdrawCall(tok, to, amt)] });
    } catch (e) { toast(esc(errorText(e, S.reg)), 'err'); }
  }
  function tankFlow(ev) {
    ev.preventDefault();
    try {
      const v = (id) => parseAmt($(id).value || '0', 18, 'ETH amount');
      const gOp = v('#sf-gas-op'), gDay = v('#sf-gas-day'), eOp = v('#sf-exit-op'), eDay = v('#sf-exit-day');
      if ((gOp && gDay < gOp) || (eOp && eDay < eOp)) throw new Error('The per-day limit must be at least the per-command limit.');
      const calls = [];
      const i = S.info;
      if (BigInt(i.gasTank.perOp) !== gOp || BigInt(i.gasTank.perDay) !== gDay) calls.push(selfCall(S.vault, 'setTank', [false, gOp, gDay]));
      if (BigInt(i.exitTank.perOp) !== eOp || BigInt(i.exitTank.perDay) !== eDay) calls.push(selfCall(S.vault, 'setTank', [true, eOp, eDay]));
      if (!calls.length) throw new Error('Nothing changed.');
      ownerAction({ title: 'Set tank limits', calls });
    } catch (e) { toast(esc(e.message), 'err'); }
  }

  // ---------------------------------------------------------------- activity
  async function renderActivity() {
    const box = $('#act-list');
    box.innerHTML = '<p class="muted small">Loading activity…</p>';
    try {
      const [v, g] = await Promise.all([vaultScan(S.vault), gateScan(S.vault)]);
      const keep = new Set(['Ran', 'Scheduled', 'Cancelled', 'PqKeySet', 'DelaySet', 'ExitToSet', 'OwnerChanged', 'ActionRun', 'AgentSet', 'Paused', 'Unpaused', 'ModuleSet', 'PauserSet']);
      const all = v.concat(g).filter((l) => keep.has(l.n)).sort((a, b) => b.b - a.b || b.i - a.i).slice(0, 80);
      if (!all.length) { box.innerHTML = '<p class="empty">No activity yet.</p>'; return; }
      const blocks = [...new Set(all.slice(0, 40).map((l) => l.b))];
      const ts = {};
      await Promise.all(blocks.map((b) => S.rp.getBlock(b).then((x) => { ts[b] = x && x.timestamp; }).catch(() => {})));
      box.innerHTML = all.map((l) => '<div class="act"><span class="act-kind k-' + esc(l.n) + '">' + esc(l.n) + '</span><span class="act-text">' + esc(activityText(l)) + '</span><span class="act-when small muted">' + (ts[l.b] ? esc(fmtTime(ts[l.b])) : 'block ' + l.b) + ' · <a href="' + explorerTx(l.t) + '" target="_blank" rel="noopener">tx ↗</a></span></div>').join('');
    } catch (e) { box.innerHTML = '<p class="err-text">Could not load activity: ' + esc(errorText(e)) + '</p>'; }
  }
  function activityText(l) {
    const a = l.a;
    switch (l.n) {
      case 'Ran': return 'Owner command #' + (Number(a[0]) + 1) + ' ran' + (a[2] ? ' (exit)' : '') + ' · batch ' + short(a[1]);
      case 'Scheduled': return 'Batch ' + short(a[0]) + ' scheduled; can run from ' + fmtTime(a[1]);
      case 'Cancelled': return 'Scheduled batch ' + short(a[0]) + ' cancelled';
      case 'PqKeySet': return 'Post-quantum key set (id ' + a[0] + ')';
      case 'DelaySet': return Number(a[0]) ? 'Timelock set to ' + fmtDur(a[0]) : 'Timelock turned off';
      case 'ExitToSet': return 'Exit address set to ' + a[0];
      case 'OwnerChanged': return 'Owner is ' + a[0];
      case 'ActionRun': {
        const base = actorName(S.reg, a[1]) + ' ran an action on ' + marketName(S.reg, a[3]);
        if (sameAddr(a[4], ZERO) && sameAddr(a[5], ZERO)) return base;
        return actorName(S.reg, a[1]) + ' swapped ' + fmtAmt(a[6], tokDec(S.reg, a[4])) + ' ' + tokSym(S.reg, a[4]) + ' for ' +
          fmtAmt(a[7], tokDec(S.reg, a[5])) + ' ' + tokSym(S.reg, a[5]) + ' on ' + marketName(S.reg, a[3]);
      }
      case 'AgentSet': return BigInt(a[2]) === 0n ? 'Agent ' + a[1] + ' revoked' : 'Agent ' + a[1] + ' may act until ' + (BigInt(a[2]) >= U64_MAX ? 'forever' : fmtTime(a[2]));
      case 'Paused': return 'Gate paused by ' + (sameAddr(a[1], S.vault) ? 'the owner' : 'the pauser ' + a[1]);
      case 'Unpaused': return 'Gate unpaused';
      case 'ModuleSet': return (a[2] ? 'Turned on ' : 'Turned off ') + who(S.reg, a[1]);
      case 'PauserSet': return sameAddr(a[1], ZERO) ? 'Pauser removed' : 'Pauser set to ' + a[1];
      default: return l.n;
    }
  }

  // =====================================================================================================
  // boot
  // =====================================================================================================
  async function boot() {
    S.cfg = G.WARD_CONFIG;
    if (!S.cfg || !G.WARD_ABI || !ethers) { document.body.insertAdjacentHTML('afterbegin', '<div class="banner coral"><b>Could not load the app files.</b> Reload the page.</div>'); return; }
    const q = new URLSearchParams(location.search);
    S.netName = q.get('net') && S.cfg.networks[q.get('net')] ? q.get('net') : 'mainnet';
    S.net = S.cfg.networks[S.netName];
    S.ct = S.net.contracts;
    S.deployed = !!(S.ct && S.ct.factory);
    S.store = makeStore(G.localStorage, S.netName);
    S.eth = G.ethereum || null;
    Sheet = makeDialog('sheet');
    KeyDlg = makeDialog('keydlg');

    for (const t of S.cfg.tokens || []) addToken(t.address, t.symbol, t.decimals);
    for (const t of S.store.get('tokens') || []) if (t && t.address) addToken(t.address, t.symbol, t.decimals);

    $('#net-badge').textContent = S.net.label + (S.netName === 'local' ? '' : '');
    $('#net-badge').classList.toggle('local', S.netName === 'local');
    $('#net-badge').title = 'Reads from ' + S.net.rpc;
    if (S.netName === 'local') {
      const b = $('#banner-rpc');
      b.className = 'banner butter';
      b.innerHTML = '<b>Local fork mode.</b> Reads come from ' + esc(S.net.rpc) + '. Point your wallet\'s Robinhood Chain (4663) network at the same RPC to send transactions here.';
    }
    show('#banner-nodeploy', !S.deployed);
    document.body.classList.toggle('no-contracts', !S.deployed);

    wireUi();

    if (S.deployed) {
      try {
        S.rp = await makeReadProvider();
      } catch (e) {
        const b = $('#banner-rpc');
        b.className = 'banner coral';
        b.innerHTML = '<b>Cannot reach the network.</b> The RPC at ' + esc(S.net.rpc) + ' did not answer. Check your connection and reload.';
        show(b, true);
        S.deployed = false;
      }
    }
    if (S.netName === 'local') show('#banner-rpc', true);
    if (S.deployed) {
      const A = ABI();
      S.C = {
        factory: new ethers.Contract(S.ct.factory, A.WardFactory, S.rp),
        gate: new ethers.Contract(S.ct.gate, A.WardGate, S.rp),
        adapter: new ethers.Contract(S.ct.uniswapAdapter, A.UniswapAdapter, S.rp),
        dca: new ethers.Contract(S.ct.dcaModule, A.DcaModule, S.rp),
        router: S.ct.depositRouter ? new ethers.Contract(S.ct.depositRouter, A.WardDepositRouter, S.rp) : null,
      };
      try {
        S.markets = await Promise.all((S.cfg.markets || []).filter((m) => m.kind === 'v3').map(async (m) => {
          const a = m.tokenA === 'ETH' ? ETH : m.tokenA, b = m.tokenB === 'ETH' ? ETH : m.tokenB;
          return { id: await S.C.adapter.marketV3(a, b, m.fee), kind: 'v3', label: m.label, tokenA: a, tokenB: b, fee: m.fee };
        }));
      } catch (e) { toast('Could not load markets: ' + esc(errorText(e)), 'warn'); }
    }
    buildReg();

    if (S.eth) {
      S.eth.on && S.eth.on('accountsChanged', (a) => onAccounts(a));
      S.eth.on && S.eth.on('chainChanged', (c) => { S.walletChain = parseInt(c, 16); S.bp = new ethers.BrowserProvider(S.eth, 'any'); renderWallet(); });
      try { const accs = await S.eth.request({ method: 'eth_accounts' }); if (accs && accs.length) await onAccounts(accs); else await refreshVaultList(); } catch (_) { await refreshVaultList(); }
    } else {
      await refreshVaultList();
    }

    // route
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('t')) S.tab = h.get('t');
    if (h.get('v') && ethers.isAddress(h.get('v')) && S.deployed) await selectVault(h.get('v'));
    else if (location.hash === '#create') { setView('create'); updatePredicted(); }

    setInterval(tick, 1000);
  }
  async function tick() {
    const now = Math.floor(Date.now() / 1000);
    $$('[data-ready]').forEach((el) => {
      const at = Number(el.dataset.ready);
      el.textContent = at > now ? 'Ready in ' + fmtDur(at - now) : 'Ready to run (refresh)';
    });
  }

  function wireUi() {
    $('#wallet-btn').addEventListener('click', () => { if (!S.account) connectWallet(); else window.open(explorerAddr(S.account), '_blank', 'noopener'); });
    $$('[data-act="connect"]').forEach((b) => b.addEventListener('click', connectWallet));
    $$('[data-act="create"]').forEach((b) => b.addEventListener('click', () => { setView('create'); updatePredicted(); }));
    $('#create-btn').addEventListener('click', () => { setView('create'); S.vault = null; $$('.vault-item').forEach((b) => b.classList.remove('on')); updatePredicted(); try { history.replaceState(null, '', location.pathname + location.search + '#create'); } catch (_) { /* ignore */ } });
    $$('[data-act="back"]').forEach((b) => b.addEventListener('click', () => { if (S.vault) setView('vault'); else setView('welcome'); }));
    $('#rescan-btn').addEventListener('click', () => { if (S.account) S.store.del('scan:' + lc(S.account)); refreshVaultList(); });
    $('#add-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!S.deployed) { toast('Contracts not deployed yet.', 'warn'); return; }
      try {
        const a = parseAddr($('#add-addr').value, 'vault address');
        if (!(await S.C.factory.isVault(a))) throw new Error('That address is not a Wardlatch vault on this network.');
        rememberVault(a, false);
        $('#add-addr').value = '';
        await refreshVaultList({ rescan: false });
        await selectVault(a);
      } catch (err) { toast(esc(errorText(err)), 'err'); }
    });
    $('#lock-btn').addEventListener('click', lockNow);
    $('#vh-copy').addEventListener('click', () => navigator.clipboard && navigator.clipboard.writeText(S.vault).then(() => toast('Address copied.', 'ok', 2000)));
    $$('.tab').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)));
    $('#ov-refresh').addEventListener('click', () => loadVault(S.vault));

    // create
    $$('input[name="lock"]').forEach((r) => r.addEventListener('change', () => { CREATE.salt = null; updatePredicted(); }));
    $('#create-gen-btn').addEventListener('click', async () => { const k = await keyWizard('new'); if (k) { CREATE.key = k; CREATE.salt = null; updatePredicted(); } });
    $('#create-import-btn').addEventListener('click', async () => { const k = await keyWizard('import'); if (k) { CREATE.key = k; CREATE.salt = null; updatePredicted(); } });
    $('#create-go').addEventListener('click', createFlow);

    // deposit
    $('#dep-asset').addEventListener('change', depositQuote);
    $('#dep-amt').addEventListener('input', debounce(depositQuote, 350));
    $('#dep-form').addEventListener('submit', depositFlow);

    // agents
    $('#ag-lease').addEventListener('change', (e) => show('#ag-lease-custom-w', e.target.value === 'custom'));
    $('#ag-cap-add').addEventListener('click', () => addCapRow(null, '', 86400));
    $('#ag-floor-add').addEventListener('click', () => addFloorRow(null, null, ''));
    $('#ag-pons-look').addEventListener('click', ponsLookup);
    $('#ag-form').addEventListener('submit', agentFlow);
    $('#ag-refresh').addEventListener('click', renderAgents);

    // automation
    ['#dca-in', '#dca-out', '#dca-int'].forEach((s) => $(s).addEventListener('change', dcaUpdate));
    ['#dca-amt', '#dca-runs'].forEach((s) => $(s).addEventListener('input', debounce(dcaUpdate, 250)));
    $('#dca-form').addEventListener('submit', dcaFlow);
    $('#dca-refresh').addEventListener('click', renderDca);

    // safety
    $('#sf-pause').addEventListener('click', () => ownerAction({ title: 'Pause the Gate', calls: [gateCall(S.ct.gate, 'pause', [])], intro: 'Pausing is an exit: it takes effect at once, even with a timelock.' }));
    $('#sf-unpause').addEventListener('click', () => ownerAction({ title: 'Unpause the Gate', calls: [gateCall(S.ct.gate, 'unpause', [])] }));
    $('#sf-pauser-form').addEventListener('submit', (e) => {
      e.preventDefault();
      try {
        const v = $('#sf-pauser').value.trim();
        const p = v ? parseAddr(v, 'pauser address') : ZERO;
        ownerAction({ title: 'Set the pauser', calls: [gateCall(S.ct.gate, 'setPauser', [p])] });
      } catch (err) { toast(esc(err.message), 'err'); }
    });
    $('#sf-exit-form').addEventListener('submit', (e) => {
      e.preventDefault();
      try {
        const a = parseAddr($('#sf-exit').value, 'exit address');
        if (sameAddr(a, S.vault)) throw new Error('The exit address cannot be the vault itself.');
        const x = S.cfg.external || {};
        const bad = [[S.ct.gate, 'the Gate'], [S.ct.factory, 'the factory'], [x.router, 'the Uniswap router'], [x.permit2, 'Permit2'], [x.weth, 'the WETH contract'], [S.ct.depositRouter, 'the deposit router'], [S.ct.uniswapAdapter, 'the Uniswap adapter'], [S.ct.dcaModule, 'the DCA module']];
        for (const [addr, name] of bad) if (addr && sameAddr(a, addr)) throw new Error('The exit address cannot be ' + name + '. Use a wallet you control.');
        ownerAction({ title: 'Set the exit address', calls: [selfCall(S.vault, 'setExitTo', [a])], intro: 'Funds sent to this address will count as exits and skip the timelock. Double-check every character.' });
      } catch (err) { toast(esc(err.message), 'err'); }
    });
    $('#sf-delay-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const d = Number($('#sf-delay').value);
      if (d === S.info.delay) { toast('That is already the timelock.', 'warn'); return; }
      ownerAction({ title: 'Set the timelock', calls: [selfCall(S.vault, 'setDelay', [d])], intro: d ? 'After this, every owner command except exits waits ' + esc(fmtDur(d)) + '. Set an exit address first so you can always leave fast.' : '' });
    });
    $('#sf-tank-form').addEventListener('submit', tankFlow);
    $('#sf-wd-form').addEventListener('submit', withdrawFlow);
    ['#sf-wd-asset', '#sf-wd-to'].forEach((s) => $(s).addEventListener('change', wdQuote));
    $('#sf-wd-to').addEventListener('input', debounce(wdQuote, 250));

    // activity
    $('#act-refresh').addEventListener('click', renderActivity);
  }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

  return { helpers, ownerCommand, boot, state: S, ERR };
});
