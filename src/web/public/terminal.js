/*
 * The /terminal page: four live columns side by side on a wide screen, one at a
 * time on a phone (picked in a small tab bar, remembered per visitor):
 * Signals (on-chain pass with a GitHub builder and no red flag, newest first),
 * Trending (launches running right now, see TRENDING_RULE in src/web/data.ts),
 * Safe (signals with a confirmed builder of score 70+) and Hyperliquid perps
 * (the calls, signal only or traded). Each card is a short line that opens for
 * the details. A slim line in the sticky header shows the status, the wallet,
 * the open positions and the last scan. Everything else (holdings and trades,
 * the launch feed, the perps account and record, decisions, the Builders List,
 * the wallet and its rules) sits in closed sections under the columns, loaded
 * when opened; a link to #feed, #wallet, #trades and so on opens its section.
 * Unknown stays "unknown". Refreshes every 12 seconds: the state and Trending
 * each time, the other columns and the open sections every third time.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const HOUR = 3600;
  let state = null;
  let tick = 0;
  let backoff = 0;
  let tab = 'all';
  let query = '';
  /** The chain filter of the launch feed: 'all', 'elysium' (Montra) or 'hyperliquid' (HyperEVM and HyperCore spot, signals only). */
  let chain = 'all';
  let expanded = false;
  const FIRST_ROWS = 20;
  const feeds = { all: null, signal: null, pass: null };

  function s(tag, attrs) {
    const el = document.createElementNS(SVG, tag);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, String(attrs[k]));
    return el;
  }

  /** Joins the parts that are present with a middle dot. */
  function dots(...parts) {
    const out = [];
    for (const p of parts) {
      if (p === null || p === undefined || p === false || p === '') continue;
      if (out.length) out.push(h('span', { class: 'dot', 'aria-hidden': 'true', text: ' · ' }));
      out.push(p);
    }
    return out;
  }

  /** One compact panel row: title and a muted line left, a number and a muted line right. */
  function item(title, sub, value, valueSub, links) {
    const linkList = (links || []).filter(Boolean);
    return h(
      'div',
      { class: 'li' },
      h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, title), sub ? h('div', { class: 'li-sub' }, sub) : null),
      value || valueSub ? h('div', { class: 'li-side' }, value ? h('div', { class: 'li-value num' }, value) : null, valueSub ? h('div', { class: 'li-sub' }, valueSub) : null) : null,
      linkList.length ? h('div', { class: 'li-links' }, linkList) : null,
    );
  }

  function empty(box, text) {
    box.appendChild(h('p', { class: 'p-empty', text }));
  }

  const mcap = E.mcap;

  /** Short age: 4m, 3h, 2d. */
  function age(sec) {
    if (E.isUnknown(sec)) return E.UNKNOWN;
    const d = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
    if (d < 60) return 'now';
    if (d < HOUR) return Math.floor(d / 60) + 'm';
    if (d < 86400) return Math.floor(d / HOUR) + 'h';
    return Math.floor(d / 86400) + 'd';
  }

  function scoreTone(n) {
    if (typeof n !== 'number') return 'tone-muted';
    if (n >= 80) return 'tone-good';
    if (n >= 70) return 'tone-accent';
    if (n >= 40) return '';
    return 'tone-muted';
  }

  function ticker(x) {
    if (x.symbol) return '$' + x.symbol;
    if (x.name) return x.name;
    return E.shortHex(x.token, 6, 4);
  }

  // ---- chains: Elysium (Montra, traded by the agent) and Hyperliquid (signals only)

  const isHl = (x) => x && (x.chain === 'hyperevm' || x.chain === 'hypercore');
  const HL_TITLE = 'Hyperliquid: signal only, the agent does not trade this';

  /** A small chain label next to a ticker: only Hyperliquid rows carry one (Elysium is the default). */
  function chainTag(x) {
    if (!isHl(x)) return null;
    return h('span', { class: 'chain-tag', title: (x.chainLabel || 'Hyperliquid') + '. Signal only, the agent does not trade this.', text: x.chain === 'hypercore' ? 'HL spot' : 'HyperEVM' });
  }

  function inChain(x) {
    if (chain === 'hyperliquid') return isHl(x);
    if (chain === 'elysium') return !isHl(x);
    return true;
  }

  /** The count line of the chosen chain (both chains added up for "all"). */
  function countsFor(d) {
    if (!d) return null;
    const cc = d.chainCounts;
    if (!cc) return d.counts || null;
    if (chain === 'elysium') return cc.elysium;
    if (chain === 'hyperliquid') return cc.hyperliquid;
    const out = {};
    for (const k of Object.keys(cc.elysium || {})) out[k] = (Number(cc.elysium[k]) || 0) + (Number((cc.hyperliquid || {})[k]) || 0);
    return out;
  }

  // ---- header counts, status, pulse

  function headCount(value, label, cls) {
    return h('div', { class: 'hc' }, h('dt', { text: label }), h('dd', { class: 'num' + (cls ? ' ' + cls : ''), text: value }));
  }

  function renderCounts(c) {
    const box = E.clear($('head-counts'));
    if (!c) return;
    box.appendChild(headCount(E.int(c.scanned), 'launches scanned'));
    box.appendChild(headCount(E.int(c.passed), 'passed on chain'));
    box.appendChild(headCount(E.int(c.signals), c.signals === 1 ? 'signal' : 'signals', 'tone-accent'));
  }

  /** Hours the 24 hour numbers really cover: a day, or since the watcher started. */
  function windowHours(p) {
    return typeof p.windowSec === 'number' && p.windowSec > 0 ? Math.min(24, p.windowSec / HOUR) : 24;
  }

  /** "in 24 hours", or "in the last 9.5 hours" while the watcher is younger than a day. */
  function windowLabel(p) {
    const hrs = windowHours(p);
    if (hrs >= 23.95) return 'in 24 hours';
    const r = hrs < 10 ? Math.round(hrs * 10) / 10 : Math.round(hrs);
    return 'in the last ' + r + (r === 1 ? ' hour' : ' hours') + ' (since the watcher started)';
  }

  function heat(p) {
    const avg = p.launches24h / Math.max(1, windowHours(p));
    if (p.launches1h >= Math.max(3, avg * 1.4)) return { label: 'Busy', cls: 'busy' };
    if (p.launches1h >= avg * 0.6 && p.launches1h > 0) return { label: 'Steady', cls: 'steady' };
    return { label: 'Quiet', cls: 'quiet' };
  }

  function renderPulse(p) {
    const bars = E.clear($('pulse-bars'));
    const facts = E.clear($('pulse-facts'));
    if (!p || !Array.isArray(p.hourly)) return;
    const ht = heat(p);
    $('pulse-1h').textContent = E.int(p.launches1h);
    $('pulse-heat').textContent = ht.label;
    $('pulse-heat').className = 't-heat ' + ht.cls;
    $('pulse-dot').className = 'heat ' + ht.cls;
    const win = windowLabel(p);
    facts.appendChild(headCount(E.int(p.launches24h), win));
    facts.appendChild(headCount(E.int(p.passed24h), 'passed on chain ' + win));
    facts.appendChild(headCount(E.isUnknown(p.lastLaunchAt) ? E.UNKNOWN : E.ago(p.lastLaunchAt), 'last launch'));

    // One bar per hour, drawn as SVG (the CSP allows no inline styles).
    const n = p.hourly.length;
    const W = 480;
    const H = 44;
    const gap = 3;
    const bw = (W - gap * (n - 1)) / n;
    const max = Math.max(1, ...p.hourly.map((x) => (typeof x.launches === 'number' ? x.launches : 0)));
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'New launches per hour, last 24 hours' });
    p.hourly.forEach((x, i) => {
      const hour = new Date(x.start * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const t = s('title', {});
      if (typeof x.launches !== 'number') {
        // Before the watcher started: not known, so not drawn as a zero bar.
        const u = s('rect', { x: (i * (bw + gap) + 0.5).toFixed(2), y: H - 3.5, width: Math.max(1, bw - 1).toFixed(2), height: 3, rx: 1.5, class: 'bar unknown' });
        t.textContent = hour + ', unknown: before the watcher started';
        u.appendChild(t);
        svg.appendChild(u);
        return;
      }
      const bh = Math.max(2, Math.round((x.launches / max) * H));
      const r = s('rect', { x: (i * (bw + gap)).toFixed(2), y: H - bh, width: bw.toFixed(2), height: bh, rx: 1.5, class: i === n - 1 ? 'bar now' : x.launches === max && max > 1 ? 'bar peak' : 'bar' });
      t.textContent = hour + ', ' + E.plural(x.launches, 'launch', 'launches');
      r.appendChild(t);
      svg.appendChild(r);
    });
    bars.appendChild(svg);
    bars.appendChild(h('div', { class: 't-bars-axis' }, h('span', { text: '24 hours ago' }), h('span', { text: '12 hours ago' }), h('span', { text: 'now' })));
  }

  // ---- the summary bar

  const known = (v) => !E.isUnknown(v);

  /** "$1,234.50" for a USD amount, always two decimals; "unknown" when not known. */
  function dollars(v) {
    const n = Number(v);
    if (!known(v) || !Number.isFinite(n)) return E.UNKNOWN;
    return (n < 0 ? '-' : '') + '$' + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** "+$4.10" / "-$4.10" with its tone; "unknown" when not known. */
  function signedUsd(v) {
    if (!known(v) || !Number.isFinite(Number(v))) return { text: E.UNKNOWN, cls: 'tone-muted' };
    const n = Number(v);
    if (Math.abs(n) < 0.005) return { text: '$0.00', cls: 'tone-muted' };
    return { text: (n > 0 ? '+' : '') + dollars(n), cls: n > 0 ? 'pos' : 'neg' };
  }

  /** "+21.4%" / "-6%"; null when not known. */
  function signedPct(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const r = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
    return { text: (r > 0 ? '+' : '') + String(r) + '%', cls: r > 0.05 ? 'pos' : r < -0.05 ? 'neg' : 'tone-muted' };
  }

  function tile(label, value, note, cls) {
    return h('div', { class: 'sum-tile' }, h('dt', { text: label }), h('dd', { class: 'sum-value num' + (cls ? ' ' + cls : '') }, value), note ? h('dd', { class: 'sum-note' }, note) : null);
  }

  function renderSummary(st) {
    const sm = st.summary || {};
    const main = E.clear($('sum-main'));
    const held = (sm.openCount || 0) + (sm.parkedCount || 0);
    main.appendChild(h('p', { class: 'sum-label', text: 'Open trades right now' }));
    if (!held) {
      main.appendChild(h('p', { class: 'sum-big small tone-muted', text: 'Nothing open' }));
      main.appendChild(h('p', { class: 'sum-line', text: 'The agent buys fresh on-chain passes, small and within hard limits.' }));
    } else {
      const r = signedUsd(sm.unrealizedPnlUsd);
      const pct = signedPct(sm.unrealizedPnlPct);
      main.appendChild(h('p', { class: 'sum-big num ' + r.cls }, r.text, pct ? h('span', { class: 'sum-pct ' + pct.cls, text: pct.text }) : null));
      const about = sm.valueEstimated ? 'about ' : '';
      main.appendChild(
        h(
          'p',
          { class: 'sum-line num' },
          h('span', { text: 'Invested ' + (known(sm.investedUsd) ? dollars(sm.investedUsd) : E.hype(sm.investedHype, 3)) }),
          h('span', { class: 'arrow', 'aria-hidden': 'true', text: ' \u2192 ' }),
          h('span', { text: 'worth ' + (known(sm.valueUsd) ? about + dollars(sm.valueUsd) : known(sm.valueHype) ? about + E.hype(sm.valueHype, 3) : 'unknown') }),
        ),
      );
      const counts = [E.plural(sm.openCount || 0, 'open position')];
      if (sm.parkedCount) counts.push(sm.parkedCount + ' parked');
      let note = counts.join(', ');
      if (!known(sm.valueHype) && typeof sm.valuedCount === 'number') note += '. No price right now for ' + (held - sm.valuedCount) + ' of them';
      else if (sm.valueEstimated) note += '. Some values estimated from the market cap';
      main.appendChild(h('p', { class: 'sum-note', text: note + '.' }));
    }

    const box = E.clear($('kpis'));
    const wallet = known(sm.walletHype) ? E.hype(sm.walletHype, 3) : E.UNKNOWN;
    box.appendChild(tile(sm.walletSimulated ? 'Test wallet' : 'Wallet', wallet, (known(sm.walletUsd) ? dollars(sm.walletUsd) : 'USD unknown') + (sm.walletSimulated ? ', simulated' : '')));
    if (sm.closedCount) {
      const rr = signedUsd(sm.realizedPnlUsd);
      box.appendChild(tile('Closed trades', rr.text, E.plural(sm.closedCount, 'closed trade') + ', ' + (sm.wins || 0) + ' in profit', rr.cls));
    } else box.appendChild(tile('Closed trades', 'None yet', 'Counted once a trade is sold', 'tone-muted small'));
    box.appendChild(tile('Positions', String(held), [(sm.openCount || 0) + ' open', sm.parkedCount + ' parked'].join(', ')));
    if (sm.moonbagCount) box.appendChild(tile('Moonbags', E.plural(sm.moonbagCount, 'token'), 'Kept after 3x, worth ' + (known(sm.moonbagValueUsd) ? dollars(sm.moonbagValueUsd) : known(sm.moonbagValueHype) ? E.hype(sm.moonbagValueHype, 3) : 'unknown')));
    else box.appendChild(tile('Moonbags', 'None yet', 'Kept after a 3x take-profit', 'tone-muted small'));
  }

  // ---- holdings: one card per token held

  const STATUS = {
    open: { text: 'Open', cls: 'pill-open' },
    parked: { text: 'Parked', cls: 'pill-parked' },
    moonbag: { text: 'Profit taken + moonbag', cls: 'pill-moon' },
    closed: { text: 'Closed', cls: 'pill-closed' },
  };

  function pill(status, partly) {
    const s0 = STATUS[status] || STATUS.open;
    return h('span', { class: 'pill ' + s0.cls, text: s0.text + (partly ? ', partly sold' : '') });
  }

  /** The progress bar to the take-profit: 0x to the target, a tick at 1x (the entry price). */
  function progressBar(tp) {
    const target = typeof tp.targetMultiple === 'number' ? tp.targetMultiple : 3;
    const m = typeof tp.multiple === 'number' ? tp.multiple : null;
    const W = 300;
    const H = 10;
    const fill = tp.reached ? W : m === null ? 0 : Math.max(0, Math.min(W, (m / target) * W));
    const tone = tp.reached || (m !== null && m >= target) ? 'good' : m === null ? 'none' : m < 1 ? 'bad' : 'mid';
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', class: 'tp-bar', role: 'img', 'aria-label': tp.reached ? 'Take-profit reached' : m === null ? 'Distance to the take-profit unknown' : m.toFixed(2) + 'x of ' + target + 'x' });
    svg.appendChild(s('rect', { x: 0, y: 0, width: W, height: H, rx: 5, class: 'tp-track' }));
    if (fill > 0) svg.appendChild(s('rect', { x: 0, y: 0, width: Math.max(H, fill).toFixed(1), height: H, rx: 5, class: 'tp-fill ' + tone }));
    const one = (1 / target) * W;
    svg.appendChild(s('line', { x1: one.toFixed(1), x2: one.toFixed(1), y1: 0, y2: H, class: 'tp-tick' }));
    return svg;
  }

  function progressText(tp) {
    const target = typeof tp.targetMultiple === 'number' ? tp.targetMultiple + 'x' : 'the target';
    if (tp.reached) return h('span', { class: 'pos', text: 'Took profit at ' + target });
    if (typeof tp.multiple !== 'number') return h('span', { class: 'tone-muted', text: 'Distance to the ' + target + ' take-profit unknown' });
    const m = tp.multiple >= 10 ? tp.multiple.toFixed(1) : tp.multiple.toFixed(2);
    return h('span', null, h('b', { class: 'num', text: m + 'x' }), ' of the ' + target + ' take-profit' + (tp.basis === 'market_cap' ? ' (about, from the market cap)' : ''));
  }

  /** "$5.0k" for a market cap, "unknown" otherwise. */
  const capText = (v) => mcap(v) || E.UNKNOWN;

  function mcapBlock(p) {
    const mult = E.multiple(p.multipleFromCall);
    const fromScan = !mult && p.multipleBase === 'scan' ? E.multiple(p.multiple) : null;
    const x = mult
      ? h('span', { class: 'hc-s' }, h('b', { class: 'hc-x ' + mult.cls, text: mult.text }), ' since the call')
      : fromScan
        ? h('span', { class: 'hc-s' }, h('b', { class: 'hc-x ' + fromScan.cls, text: fromScan.text }), ' since the scan')
        : h('span', { class: 'hc-s', text: known(p.mcapNowUsd) ? 'move unknown' : 'no fresh value right now' });
    return h(
      'div',
      { class: 'hc-row hc-caps' },
      h('div', { class: 'hc-cell' }, h('span', { class: 'hc-k', text: 'Bought at' }), h('span', { class: 'hc-v num', title: 'Market cap when Elyscope posted the call', text: capText(p.callMcapUsd) + ' MCap' }), h('span', { class: 'hc-s', text: 'at the call' })),
      h('span', { class: 'hc-arrow', 'aria-hidden': 'true', text: '\u2192' }),
      h('div', { class: 'hc-cell' }, h('span', { class: 'hc-k', text: 'Now' }), h('span', { class: 'hc-v num', title: known(p.mcapNowUsd) ? 'Market cap now, refreshed about every minute' : 'No fresh market cap right now', text: capText(p.mcapNowUsd) + ' MCap' }), x),
    );
  }

  function moneyBlock(p) {
    const about = p.valueEstimated;
    return h(
      'div',
      { class: 'hc-row hc-money' },
      h('div', { class: 'hc-cell' }, h('span', { class: 'hc-k', text: 'Invested' }), h('span', { class: 'hc-v num', text: E.hype(p.investedHype, 3) }), h('span', { class: 'hc-s num', text: known(p.investedUsd) ? dollars(p.investedUsd) : '' })),
      h(
        'div',
        { class: 'hc-cell' },
        h('span', { class: 'hc-k', text: (p.status === 'moonbag' ? 'Moonbag worth' : 'Worth now') + (about ? ', about' : '') }),
        h('span', { class: 'hc-v num', title: about ? 'No price from the pool right now: estimated from the market cap' : null, text: known(p.valueHype) ? E.hype(p.valueHype, 3) : E.UNKNOWN }),
        h('span', { class: 'hc-s num', text: known(p.valueUsd) ? dollars(p.valueUsd) + (about ? ', estimated' : '') : known(p.valueHype) ? '' : 'no price right now' }),
      ),
    );
  }

  function resultBlock(p) {
    const r = signedUsd(p.pnlUsd);
    const pct = signedPct(p.pnlPct);
    const hypeR = known(p.pnlHype) ? E.signedHype(p.pnlHype).text : null;
    return h(
      'div',
      { class: 'hc-result' },
      h('span', { class: 'hc-k', text: p.valueEstimated && known(p.pnlUsd) ? 'Result, about' : 'Result' }),
      h('span', { class: 'hc-big num ' + r.cls, title: hypeR ? hypeR + (p.status === 'moonbag' ? ', the part sold and the moonbag together' : '') : null }, r.text, pct ? h('span', { class: 'hc-pct ' + pct.cls, text: pct.text }) : null),
    );
  }

  function holdingCard(p) {
    const tone = typeof p.pnlPct === 'number' ? (p.pnlPct > 0.05 ? 'up' : p.pnlPct < -0.05 ? 'down' : 'flat') : 'flat';
    const name = h('div', { class: 'hc-name' }, h('span', { class: 'hc-sym', text: p.symbol ? '$' + p.symbol : p.name || E.shortHex(p.token, 6, 4) }), p.name && p.symbol && p.name !== p.symbol ? h('span', { class: 'hc-full', text: p.name }) : null);
    name.setAttribute('title', p.token);
    const when = 'bought ' + E.ago(p.openedAt);
    const notes = [];
    if (p.status === 'parked') notes.push(h('p', { class: 'hc-note tone-warn', text: 'Parked, waits for 3x. It takes no slot and is never sold at a loss.' }));
    if (p.builderStatus === 'removed' || p.builderStatus === 'flagged') {
      const why = p.builderStatusReason ? ': ' + E.plain(p.builderStatusReason) : '';
      const head = p.builderStatus === 'removed' ? 'Builder removed from the Builders List' : 'Builder flagged on the Builders List';
      notes.push(h('p', { class: 'hc-note ' + (p.builderStatus === 'removed' ? 'tone-bad' : 'tone-warn'), text: E.WARN_SIGN + ' ' + head + why + '. Not sold for it: the agent never sells at a loss and still waits for 3x.' }));
    }
    if (p.status === 'moonbag') {
      notes.push(h('p', { class: 'hc-note', text: 'Sold enough at 3x to take out the initial + 10%' + (known(p.proceedsHype) ? ' (' + E.hype(p.proceedsHype, 3) + ' back)' : '') + '. Kept ' + E.fmtDec(p.tokensLeft, 0) + ' tokens.' }));
    }
    if (typeof p.copyWallets === 'number' && p.copyWallets > 0) notes.push(h('p', { class: 'hc-note', text: 'Copy buy: following ' + p.copyWallets + ' top wallet' + (p.copyWallets === 1 ? '' : 's') + '.' }));
    if (p.partlySold) notes.push(h('p', { class: 'hc-note', text: 'Partly sold already: ' + E.hype(p.proceedsHype, 3) + ' back, counted in the result.' }));
    const links = [E.ext(p.dexscreenerUrl, 'DexScreener'), E.ext(p.montraUrl, 'Montra'), E.ext(p.buyTxUrl, 'Buy tx'), p.status === 'moonbag' ? E.ext(p.sellTxUrl, 'Sale tx') : null].filter(Boolean);
    return h(
      'article',
      { class: 'hcard ' + tone + (p.status === 'parked' ? ' parked' : '') },
      h('div', { class: 'hc-top' }, name, resultBlock(p)),
      h('div', { class: 'hc-meta' }, pill(p.status, p.partlySold), h('span', { class: 'hc-when', title: E.when(p.openedAt), text: when })),
      mcapBlock(p),
      moneyBlock(p),
      h('div', { class: 'hc-tp' }, progressBar(p.takeProfitProgress || {}), h('div', { class: 'hc-tp-text' }, progressText(p.takeProfitProgress || {}))),
      notes,
      links.length ? h('div', { class: 'hc-links' }, links) : null,
    );
  }

  function renderHoldings(st) {
    const box = E.clear($('positions'));
    const held = (st.positions && st.positions.held) || [];
    $('pos-count').textContent = held.length ? String(held.length) : '';
    if (!held.length) {
      box.appendChild(h('p', { class: 'p-empty hold-empty', text: 'The agent holds nothing right now. It buys only tokens with a verified real builder (score 70+, repo matches the project, account 30+ days), $10 each, never without GitHub and never with a builder red flag.' }));
      return;
    }
    for (const p of held) box.appendChild(holdingCard(p));
  }

  // ---- closed trades

  function closedRow(p) {
    const realizedUsd = signedUsd(p.realizedPnlUsd);
    const pct = signedPct(p.realizedPnlPct);
    const name = h('span', { class: 'cl-sym', title: p.token, text: E.tokenLabel(null, p.symbol, p.token) });
    const sold = known(p.soldMcapUsd) ? capText(p.soldMcapUsd) : null;
    const caps = h('span', { class: 'cl-caps' }, 'Bought at ' + capText(p.callMcapUsd), sold ? h('span', { 'aria-hidden': 'true', text: ' \u2192 ' }) : null, sold ? 'sold at ' + sold : null, ' MCap');
    const moon = p.status === 'moonbag' ? h('span', { class: 'cl-moon', text: 'moonbag worth ' + (known(p.valueUsd) ? dollars(p.valueUsd) : known(p.valueHype) ? E.hype(p.valueHype, 3) : 'unknown') }) : null;
    const date = p.closedAt ? new Date(p.closedAt * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : E.UNKNOWN;
    const links = [E.ext(p.sellTxUrl, 'Sale tx'), E.ext(p.dexscreenerUrl, 'DexScreener')].filter(Boolean);
    return h(
      'div',
      { class: 'cl' },
      h('div', { class: 'cl-main' }, name, caps),
      h('div', { class: 'cl-res num ' + realizedUsd.cls }, realizedUsd.text, pct ? h('span', { class: 'cl-pct ' + pct.cls, text: pct.text }) : null),
      h('div', { class: 'cl-why' }, h('span', { class: p.oldRules ? 'old-rules' : null, text: p.exitReason || 'Sold' }), moon ? [' \u00b7 ', moon] : null),
      h('div', { class: 'cl-date' }, h('time', { datetime: p.closedAt ? new Date(p.closedAt * 1000).toISOString() : null, text: date }), links.length ? [' \u00b7 ', links.map((a, i) => (i ? [' ', a] : a))] : null),
    );
  }

  function renderClosed(st) {
    const box = E.clear($('closed'));
    const list = (st.positions && st.positions.closed) || [];
    const sm = st.summary || {};
    $('closed-count').textContent = list.length ? (typeof sm.closedCount === 'number' && sm.closedCount > list.length ? 'latest ' + list.length + ' of ' + sm.closedCount : String(list.length)) : '';
    if (!list.length) return empty(box, 'Nothing sold yet. The agent never sells at a loss and takes profit at 3x.');
    for (const p of list) box.appendChild(closedRow(p));
  }

  // ---- launch feed

  function scanStatus(sg) {
    const st = sg.onchain && sg.onchain.status;
    const v = sg.builder && sg.builder.verdict;
    if (sg.isSignal && v === 'ok' && sg.builder.confirmation === 'unconfirmed') return { text: 'Signal, not confirmed', cls: 'st-warn' };
    if (sg.isSignal) return { text: 'Signal', cls: 'st-signal' };
    if (st === 'pass') {
      if (sg.builder && sg.builder.listStatus === 'removed') return { text: 'Passed, builder removed since', cls: 'st-bad' };
      if (v === 'red_flag') return { text: 'Builder red flag', cls: 'st-bad' };
      if (!v) return { text: 'Passed, builder pending', cls: 'st-pass' };
      return { text: 'Passed, no GitHub', cls: 'st-pass' };
    }
    if (st === 'refused') return { text: 'Refused', cls: 'st-bad' };
    if (st === 'skip') return { text: 'Skipped', cls: 'st-muted' };
    return { text: 'Status unknown', cls: 'st-muted' };
  }

  function builderCell(sg) {
    const b = sg.builder || {};
    const st = sg.onchain && sg.onchain.status;
    if (!b.verdict && st !== 'pass') return h('span', { class: 'tone-muted', text: 'not checked' });
    return h('span', { class: 'tone-' + E.builderTone(b), text: E.builderText(b).replace(/^Builder /, '') });
  }

  /** The project's X profile as a short "X" link. */
  function xLink(url) {
    const a = E.ext(url, 'X');
    if (a) a.setAttribute('title', E.X_TITLE);
    return a;
  }

  function feedRow(sg) {
    const st = scanStatus(sg);
    const onchain = sg.onchain || {};
    const score = typeof onchain.score === 'number' ? onchain.score : null;
    const launched = E.isUnknown(sg.launchedAt) ? null : Number(sg.launchedAt);
    const fresh = launched !== null && Date.now() / 1000 - launched < HOUR;
    const n = sg.numbers || {};
    const cap = mcap(n.marketCapUsd);
    const capNow = mcap(n.marketCapNowUsd);
    const mult = E.multiple(n.multiple);
    const live = liveMarket();
    const name = h('div', { class: 'tk' }, h('span', { class: 'tk-sym', text: ticker(sg) }), chainTag(sg), sg.symbol && sg.name && sg.name !== sg.symbol ? h('span', { class: 'tk-name', text: sg.name }) : null);
    name.setAttribute('title', isHl(sg) ? sg.token + ' (' + HL_TITLE + ')' : sg.token);
    const links = [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(sg.builder && sg.builder.githubUrl, 'GitHub'), xLink(sg.xUrl)].filter(Boolean);
    const why = sg.why && sg.why !== E.UNKNOWN ? sg.why : null;
    return h(
      'tr',
      { class: fresh ? 'fresh' : null },
      h('td', { class: 'c-tok' }, name),
      h('td', { class: 'c-age num', 'data-label': 'Age', title: launched ? 'Launched ' + E.when(launched) : 'Launch time unknown' }, launched ? age(launched) : E.UNKNOWN),
      h('td', { class: 'c-cap num r', 'data-label': 'MCap at scan', title: 'Market cap when Elyscope scanned it' }, cap || E.UNKNOWN),
      h('td', { class: 'c-now num r', 'data-label': 'MCap now', title: capNow ? 'Market cap now, read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now' }, capNow || E.UNKNOWN),
      h('td', { class: 'c-mult num r ' + (mult ? mult.cls : 'tone-muted'), 'data-label': 'Multiple', title: E.multipleTitle(n, live) }, mult ? mult.text : E.UNKNOWN),
      h('td', { class: 'c-score num r ' + scoreTone(score), 'data-label': 'Score', title: 'On-chain score, 0 to 100' }, score === null ? E.UNKNOWN : String(score)),
      h('td', { class: 'c-bld', 'data-label': 'Builder' }, builderCell(sg)),
      h('td', { class: 'c-st' }, h('span', { class: 'st ' + st.cls, text: st.text }), why ? h('span', { class: 'c-why', text: why }) : null),
      h('td', { class: 'c-links r' }, links.length ? h('div', { class: 'c-links-in' }, links) : h('span', { class: 'tone-muted', text: 'no links yet' })),
    );
  }

  /** The live market note of whichever launch list is loaded. */
  function liveMarket() {
    const f = feeds.all || feeds.signal || feeds.pass;
    return f ? f.liveMarket : null;
  }

  function currentList() {
    const src = tab === 'signal' ? feeds.signal : tab === 'pass' ? feeds.pass : feeds.all;
    if (!src) return null;
    let list = (src.signals || []).filter(inChain);
    if (tab === 'refused') list = list.filter((x) => x.onchain && x.onchain.status === 'refused');
    if (tab === 'skip') list = list.filter((x) => x.onchain && x.onchain.status === 'skip');
    if (query) {
      const q = query.toLowerCase();
      list = list.filter((x) => [x.name, x.symbol, x.token].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
    }
    return list;
  }

  const EMPTY = {
    all: 'Nothing scanned yet. Elyscope is watching for the next launch.',
    signal: 'No signals yet. A signal needs the on-chain checks and a real GitHub repo.',
    pass: 'No launch has passed the on-chain checks yet.',
    refused: 'No refused launches among the latest 100.',
    skip: 'No skipped launches among the latest 100.',
  };

  function renderFeed() {
    const body = E.clear($('feed'));
    const list = currentList();
    const note = $('feed-note');
    const all = feeds.all;
    const counts = countsFor(all);
    if (counts) renderCounts(counts);
    if (!list) {
      note.textContent = 'Loading';
      return;
    }
    const total = counts ? counts.scanned : null;
    const shown = all ? (all.signals || []).filter(inChain).length : 0;
    const where = chain === 'hyperliquid' ? ' Hyperliquid tokens are signals only, the agent does not trade them.' : '';
    $('feed-count').textContent = list.length ? String(list.length) : '';
    if (tab === 'all' || tab === 'refused' || tab === 'skip') note.textContent = 'Latest ' + shown + (typeof total === 'number' ? ' of ' + E.int(total) + ' scanned launches' : ' scanned launches') + (query ? ', matching your search' : '') + '.' + where;
    else note.textContent = (tab === 'signal' ? 'Launches with every check passed and a GitHub repo.' : 'Every launch that passed the on-chain checks.') + (query ? ' Matching your search.' : '') + where;
    if (!list.length) {
      body.appendChild(h('tr', { class: 'none' }, h('td', { colspan: '9', text: query ? 'Nothing matches your search.' : EMPTY[tab] })));
      return;
    }
    const shownRows = expanded || query ? list : list.slice(0, FIRST_ROWS);
    for (const sg of shownRows) body.appendChild(feedRow(sg));
    if (shownRows.length < list.length) {
      const more = h('button', { type: 'button', class: 't-more', text: 'Show all ' + list.length + ' launches' });
      more.addEventListener('click', () => {
        expanded = true;
        renderFeed();
      });
      body.appendChild(h('tr', { class: 'more' }, h('td', { colspan: '9' }, more)));
    }
  }

  function loadFeed(which) {
    const status = which === 'signal' ? 'signal' : which === 'pass' ? 'pass' : 'all';
    return E.getJson('/signals.json?status=' + status + '&limit=100').then((d) => {
      feeds[status] = d;
      renderFeed();
      if (status === 'signal') renderCol('signals');
    });
  }

  // ---- the four columns

  const COLS = ['signals', 'trending', 'safe', 'perps'];
  const COL_ROWS = { signals: 30, trending: 20, safe: 20 };
  const PAST_CALLS = 12;
  /** Trending and Safe (their own /signals.json lists) and the perps calls; Signals come from feeds.signal. */
  const lists = { trending: null, safe: null, perps: null };
  /** Cards the visitor opened, kept open across refreshes. */
  const openCards = new Set();

  /** One small "label value" number of a card. */
  function sgNum(label, value, cls, title) {
    return h('div', { class: 'sg-n' }, h('span', { class: 'sg-k', text: label }), h('span', { class: 'sg-v num' + (cls ? ' ' + cls : ''), title, text: value }));
  }

  function heldTokens() {
    const pos = (state && state.positions) || {};
    return new Set((pos.held || []).map((p) => String(p.token || '').toLowerCase()));
  }

  /** A card: the short line is the summary, the details open on a tap. */
  function card(key, cls, top, meta, side, body) {
    const d = h(
      'details',
      { class: 'cc' + (cls ? ' ' + cls : '') },
      h('summary', { class: 'cc-sum' }, h('div', { class: 'cc-main' }, top, h('div', { class: 'cc-meta' }, meta)), side),
      h('div', { class: 'cc-body' }, body),
    );
    if (openCards.has(key)) d.open = true;
    d.addEventListener('toggle', () => {
      if (d.open) openCards.add(key);
      else openCards.delete(key);
    });
    return d;
  }

  /** The big number on the right of a card and what it is measured from. */
  function sideNum(text, cls, label, title) {
    return h('div', { class: 'cc-side' }, h('span', { class: 'cc-x num ' + (cls || ''), title, text }), h('span', { class: 'cc-xk', text: label }));
  }

  const tag = (text, cls, title) => h('span', { class: 'tag ' + (cls || ''), title, text });

  /** Where a scanned launch stands, in one or two words, for the Trending cards. */
  function stage(sg) {
    const st = sg.onchain && sg.onchain.status;
    if (sg.isSignal) return tag('Signal', 'tag-good', 'Passed on chain with a GitHub builder and no red flag');
    if (st === 'pass') return tag('Passed', 'tag-eye', 'Passed the on-chain checks, no GitHub builder');
    if (st === 'refused') return tag('Refused', 'tag-bad', 'Did not pass the on-chain checks' + (sg.why ? ': ' + E.plain(sg.why) : ''));
    if (st === 'skip') return tag('Skipped', 'tag-muted', 'Not checked yet' + (sg.why ? ': ' + E.plain(sg.why) : ''));
    return null;
  }

  function tokenCard(col, sg, held, live) {
    const n = sg.numbers || {};
    const b = sg.builder || {};
    const onchain = sg.onchain || {};
    const score = typeof onchain.score === 'number' ? onchain.score : null;
    const launched = E.isUnknown(sg.launchedAt) ? null : Number(sg.launchedAt);
    const mult = E.multiple(n.multiple);
    const peak = E.multiple(n.peakMultiple);
    const capNow = mcap(n.marketCapNowUsd);
    const isHeld = sg.token && held.has(String(sg.token).toLowerCase());
    const name = h('div', { class: 'cc-name', title: isHl(sg) ? sg.token + ' (' + HL_TITLE + ')' : sg.token }, h('span', { class: 'cc-sym', text: ticker(sg) }), chainTag(sg), sg.symbol && sg.name && sg.name !== sg.symbol ? h('span', { class: 'cc-full', text: sg.name }) : null);
    const bld = col !== 'trending' && (b.verdict || onchain.status === 'pass') ? tag(E.builderText(b), 'tag-' + E.builderTone(b)) : null;
    const meta = [
      h('span', { class: 'cc-age num', title: launched ? 'Launched ' + E.when(launched) : 'Launch time unknown', text: launched ? age(launched) : E.UNKNOWN }),
      h('span', { class: 'cc-cap num', title: capNow ? 'Market cap now, read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now', text: 'MCap ' + (capNow || E.UNKNOWN) }),
      col === 'trending' ? stage(sg) : null,
      bld,
      isHeld ? tag('Held', 'tag-eye', 'The agent holds this token') : null,
    ];
    const base = n.multipleBase === 'call' ? 'since call' : n.multipleBase === 'scan' ? 'since scan' : 'move';
    const side = sideNum(mult ? mult.text : E.UNKNOWN, mult ? mult.cls : 'tone-muted', base, E.multipleTitle(n, live));
    const why = sg.why && sg.why !== E.UNKNOWN ? sg.why : null;
    // The confirmation line says it in full: no second reason next to the builder then.
    const reason = b.verdict && b.verdict !== 'none' && !b.confirmText ? (b.reasons || [])[0] : null;
    const confirm = b.confirmText ? h('p', { class: 'sg-why muted', text: E.plain(b.confirmText) }) : null;
    const removed = b.listStatus === 'removed' || b.listStatus === 'flagged' ? h('p', { class: 'sg-why tone-' + (b.listStatus === 'removed' ? 'bad' : 'warn'), text: E.WARN_SIGN + ' ' + (b.listStatus === 'removed' ? 'Builder removed from the Builders List' : 'Builder flagged on the Builders List') + (b.listStatusReason ? ': ' + E.plain(b.listStatusReason) : '') }) : null;
    const links = [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(b.githubUrl, 'GitHub'), xLink(sg.xUrl), sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null, sg.post && sg.post.xUrl ? E.ext(sg.post.xUrl, 'X post') : null].filter(Boolean);
    const body = [
      h(
        'div',
        { class: 'sg-nums' },
        sgNum(n.multipleBase === 'call' ? 'At call' : 'At scan', mcap(n.multipleBase === 'call' ? n.callMarketCapUsd : n.marketCapUsd) || E.UNKNOWN, null, n.multipleBase === 'call' ? 'Lowest market cap at an Elyscope call' : 'Market cap when Elyscope scanned it'),
        sgNum('Now', capNow || E.UNKNOWN, null, capNow ? 'Market cap now, read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now'),
        sgNum('Peak', peak ? peak.text : E.UNKNOWN, peak ? peak.cls : 'tone-muted', 'Highest multiple seen'),
        sgNum('On-chain', score === null ? E.UNKNOWN : String(score), scoreTone(score), 'On-chain score, 0 to 100'),
      ),
      b.verdict || onchain.status === 'pass' ? h('p', { class: 'sg-why' }, h('span', { class: 'sg-bld tone-' + E.builderTone(b), text: E.builderText(b) }), reason ? ': ' + E.plain(reason) : null) : null,
      !sg.isSignal && why ? h('p', { class: 'sg-why muted', text: 'On chain: ' + E.plain(why) }) : null,
      confirm,
      removed,
      links.length ? h('div', { class: 'sg-links' }, links) : null,
    ];
    const fresh = launched !== null && Date.now() / 1000 - launched < HOUR;
    return card(col + ':' + sg.token, fresh ? 'fresh' : null, name, meta, side, body);
  }

  /** A friendly empty column: the eye, a title and what would show up here. */
  function emptyCol(box, title, text) {
    box.appendChild(h('div', { class: 'sg-empty' }, h('i', { class: 'mati pulse', 'aria-hidden': 'true' }), h('div', null, h('p', { class: 'sg-empty-title', text: title }), h('p', { class: 'sg-empty-text', text }))));
  }

  const COL_EMPTY = {
    signals: ['No signals yet', 'Elyscope checks every new launch. A launch becomes a signal when it passes the on-chain checks and the GitHub check finds a builder with no red flag.'],
    trending: ['Nothing is running right now', 'A launch of the last 24 hours shows here once its market cap is at least 1.05x the market cap at the call or the scan, and it is still close to its high.'],
    safe: ['No confirmed builder right now', 'A token shows here once it passes the on-chain checks, its builder scores 70 or more on GitHub with no red flag, and the project itself confirms the token in its repo or on its website. Rare on purpose: these are the strictest picks.'],
    perps: ['No perps call in the last 24 hours', 'Every hour Elyscope scores the 30 largest perps on Hyperliquid. A high score with a clear direction becomes a long or short call.'],
  };

  function setCount(k, n) {
    const text = typeof n === 'number' && n > 0 ? String(n) : '';
    $('cnt-' + k).textContent = text;
    $('ccnt-' + k).textContent = text;
  }

  function renderCol(k) {
    if (k === 'perps') return renderPerpsCol();
    const src = k === 'signals' ? feeds.signal : lists[k];
    if (!src) return;
    const box = E.clear($('list-' + k));
    const list = src.signals || [];
    setCount(k, list.length);
    if (!list.length) return emptyCol(box, COL_EMPTY[k][0], COL_EMPTY[k][1]);
    const held = heldTokens();
    for (const sg of list.slice(0, COL_ROWS[k])) box.appendChild(tokenCard(k, sg, held, src.liveMarket));
    if (k === 'signals' && list.length > COL_ROWS[k]) box.appendChild(h('p', { class: 'p-more' }, h('a', { href: '/signals', text: 'All ' + list.length + ' signals' })));
  }

  // ---- the perps column: calls of the last 24 hours, then the finished ones

  const P = () => window.ElyPerps || {};

  function perpsCard(c, done) {
    const pp = P();
    const move = pp.move || ((v) => ({ text: E.isUnknown(v) ? E.UNKNOWN : String(v), cls: '' }));
    const px = pp.px || ((v) => String(v));
    const side = pp.sideTag ? pp.sideTag(c.side) : h('span', { text: c.side });
    const m = move(done ? c.move24hPct : c.moveNowPct);
    const name = h('div', { class: 'cc-name' }, h('span', { class: 'cc-sym', text: c.coin }), side);
    const meta = [
      h('span', { class: 'cc-age num', title: 'Called ' + E.when(c.entryAt), text: age(c.entryAt) }),
      h('span', { class: 'cc-cap num', title: 'Perps score, 0 to 100' + (c.band ? ', band ' + c.band : ''), text: typeof c.score === 'number' ? 'Score ' + c.score : 'Score ' + E.UNKNOWN }),
      c.traded ? tag('Traded', 'tag-eye', 'The perps account trades this call') : tag('Signal only', 'tag-muted', 'Posted as a call, not traded'),
      done ? (c.hit === true ? tag('Hit +5%', 'tag-good') : c.hit === false ? tag('No hit', 'tag-muted') : null) : null,
    ];
    const sideBox = sideNum(m.text, m.cls, done ? 'after 24 h' : 'since call', 'Move in the direction of the call');
    const nums = done
      ? [sgNum('Entry', px(c.entryPx), null, 'Mark price at the call'), sgNum('+1 h', move(c.move1hPct).text, move(c.move1hPct).cls), sgNum('+4 h', move(c.move4hPct).text, move(c.move4hPct).cls), sgNum('+24 h', m.text, m.cls)]
      : [sgNum('Entry', px(c.entryPx), null, 'Mark price at the call'), sgNum('Now', px(c.markNow), null, 'Mark price now'), sgNum('Best', move(c.bestPct).text, move(c.bestPct).cls, 'Best move since the call'), sgNum('Worst', move(c.worstPct).text, move(c.worstPct).cls, 'Worst move since the call')];
    const reasons = (c.reasons || []).slice(0, 6);
    const body = [
      h('div', { class: 'sg-nums' }, nums),
      done ? h('p', { class: 'sg-why muted', text: 'Best ' + move(c.bestPct).text + ', worst ' + move(c.worstPct).text + ' within 24 hours.' }) : null,
      reasons.length ? h('ul', { class: 'pp-reasons' }, reasons.map((r) => h('li', { text: E.plain(r) }))) : null,
    ];
    return card('perps:' + c.id + ':' + c.coin, null, name, meta, sideBox, body);
  }

  /** "longs 50-59, shorts 60-69" from the rules, or null. */
  function bands(x) {
    if (!x) return null;
    const parts = [];
    if ((x.long || []).length) parts.push('longs ' + x.long.join(', '));
    if ((x.short || []).length) parts.push('shorts ' + x.short.join(', '));
    return parts.length ? parts.join(', ') : 'none';
  }

  function renderPerpsCol() {
    const d = lists.perps;
    if (!d) return;
    const box = E.clear($('list-perps'));
    const open = d.openCalls || [];
    const past = (d.pastCalls || []).slice(0, PAST_CALLS);
    setCount('perps', open.length);
    const r = d.rules || {};
    const svc = d.service || {};
    const head = $('col-head-perps');
    const tip = ['Every hour Elyscope scores the 30 largest perpetual futures on Hyperliquid. A high score with a clear direction becomes a call.'];
    if (r.posted) tip.push('Posted: ' + bands(r.posted) + '.');
    if (r.traded) tip.push('Traded: ' + bands(r.traded) + (typeof r.marginUsd === 'number' ? ', $' + r.marginUsd + ' margin at ' + r.leverage + 'x' : '') + '.');
    tip.push(svc.orders === 'live' ? 'Orders are live.' : svc.orders === 'simulated' ? 'Orders are simulated, no real order is sent.' : '');
    head.setAttribute('title', tip.filter(Boolean).join(' '));
    if (!open.length) emptyCol(box, COL_EMPTY.perps[0], COL_EMPTY.perps[1]);
    for (const c of open) box.appendChild(perpsCard(c, false));
    if (past.length) {
      box.appendChild(h('h3', { class: 'col-mini', text: 'Finished calls' }));
      for (const c of past) box.appendChild(perpsCard(c, true));
    }
    box.appendChild(h('p', { class: 'col-note', text: (svc.orders === 'live' ? 'Traded calls use live orders.' : 'Traded calls are simulated for now.') + ' Not financial advice.' }));
  }

  // ---- the line in the header: status, wallet, open positions and the last scan

  function renderKpiLine(st) {
    const sm = st.summary || {};
    $('kpi-wallet').textContent = known(sm.walletHype) ? E.hype(sm.walletHype, 3) : E.UNKNOWN;
    $('kpi-wallet-usd').textContent = known(sm.walletUsd) ? ' ' + dollars(sm.walletUsd) + (sm.walletSimulated ? ', simulated' : '') : '';
    const open = typeof sm.openCount === 'number' ? sm.openCount : null;
    $('kpi-open').textContent = open === null ? E.UNKNOWN : String(open);
    $('kpi-open-label').textContent = (open === 1 ? 'open position' : 'open positions') + (sm.parkedCount ? ', ' + sm.parkedCount + ' parked' : '');
    const scan = st.status && st.status.scanner;
    const last = scan && !E.isUnknown(scan.lastScanAt) ? scan.lastScanAt : null;
    $('kpi-scan').textContent = last ? E.ago(last) : E.UNKNOWN;
    if (last) $('kpi-scan').setAttribute('title', E.when(last));
  }

  // ---- phone: one column at a time

  const C_KEY = 'elyscope.terminal.col';
  let col = 'signals';
  const cButtons = Array.from(document.querySelectorAll('.c-tab'));

  function savedCol() {
    try {
      const v = window.localStorage.getItem(C_KEY);
      return COLS.includes(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  function setCol(next, save) {
    col = COLS.includes(next) ? next : 'signals';
    for (const b of cButtons) {
      const on = b.getAttribute('data-col') === col;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
    for (const c of document.querySelectorAll('.col')) c.classList.toggle('on', c.getAttribute('data-col') === col);
    if (save) {
      try {
        window.localStorage.setItem(C_KEY, col);
      } catch (e) {
        /* private mode or blocked storage: the column is simply not remembered */
      }
    }
  }

  for (const b of cButtons) {
    b.addEventListener('click', () => setCol(b.getAttribute('data-col'), true));
    b.addEventListener('keydown', (ev) => {
      const i = cButtons.indexOf(b);
      let j = null;
      if (ev.key === 'ArrowRight') j = (i + 1) % cButtons.length;
      else if (ev.key === 'ArrowLeft') j = (i - 1 + cButtons.length) % cButtons.length;
      else if (ev.key === 'Home') j = 0;
      else if (ev.key === 'End') j = cButtons.length - 1;
      if (j === null) return;
      ev.preventDefault();
      cButtons[j].focus();
      cButtons[j].click();
    });
  }

  // ---- the closed sections under the columns: loaded when opened, a link opens one

  const SECTIONS = ['holdings', 'feed', 'perps', 'decisions', 'builders', 'wallet', 'about'];
  /** Other names a link may use for a section (the older tab names among them). */
  const SEC_ALIAS = { rules: 'wallet', 'wallet-rules': 'wallet', contracts: 'wallet', settlements: 'wallet', burns: 'wallet', capital: 'wallet', journal: 'decisions', pulse: 'feed', launches: 'feed', liquidations: 'perps', backtest: 'perps', whales: 'perps' };
  /** Names that pick a column. */
  const COL_ALIAS = { signals: 'signals', trending: 'trending', safe: 'safe', perps: 'perps', 'hyperliquid-perps': 'perps' };
  const secEl = (k) => $('sec-' + k);
  const isOpen = (k) => Boolean(secEl(k) && secEl(k).open);

  function hashName() {
    try {
      return decodeURIComponent((location.hash || '').replace(/^#/, ''));
    } catch (e) {
      return '';
    }
  }

  /** Follows the hash: picks a column, or opens the section it names (or the one holding that element) and scrolls to it. */
  function followHash(scroll) {
    const v = hashName();
    if (!v) return;
    const low = v.toLowerCase();
    if (COL_ALIAS[low]) {
      setCol(COL_ALIAS[low], true);
      if (scroll) setTimeout(() => $('c-tabs').scrollIntoView({ block: 'start' }), 0);
      return;
    }
    const k = SECTIONS.includes(low) ? low : SEC_ALIAS[low];
    const target = k ? secEl(k) : document.getElementById(v);
    if (!target) return;
    const d = target.matches && target.matches('details.more') ? target : target.closest ? target.closest('details.more') : null;
    if (d && !d.open) d.open = true;
    if (scroll) {
      setTimeout(() => target.scrollIntoView({ block: 'start' }), 0);
      scrollTarget = target;
    }
  }

  let scrollTarget = null;
  window.addEventListener('hashchange', () => followHash(true));
  // The header numbers link to a section: also when the hash already names it.
  for (const a of document.querySelectorAll('.t-kpi a[href^="#"]')) {
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      const name = a.getAttribute('href');
      if (location.hash !== name && window.history && history.replaceState) history.replaceState(null, '', name);
      followHash(true);
    });
  }

  for (const k of SECTIONS) {
    const d = secEl(k);
    if (!d) continue;
    d.addEventListener('toggle', () => {
      if (!d.open) return;
      if (k === 'holdings' && state) renderChart(state);
      loadSection(k);
    });
  }

  function setTab(next) {
    tab = next;
    for (const b of document.querySelectorAll('.t-tab[data-tab]')) b.setAttribute('aria-selected', b.getAttribute('data-tab') === tab ? 'true' : 'false');
    renderFeed();
    if ((tab === 'signal' || tab === 'pass') && !feeds[tab]) loadFeed(tab).catch(() => E.setUpdated(false, 1));
  }

  // ---- agent wallet, positions, decisions, builders

  function renderWallet(st) {
    const a = st.agent || {};
    E.clear($('agent-addr')).appendChild(E.short(a.address, null, 8, 6));
    const ex = $('agent-explorer');
    if (a.explorerUrl) {
      ex.setAttribute('href', a.explorerUrl);
      ex.classList.remove('hidden');
    } else ex.classList.add('hidden');
    $('copy-addr').disabled = !a.address || a.address === E.UNKNOWN;
    const lim = st.limits && st.limits !== E.UNKNOWN ? st.limits : null;
    const limits = E.clear($('limits'));
    if (lim) {
      limits.appendChild(h('p', { class: 't-limits muted', text: E.buyRulesText(lim) }));
      limits.appendChild(h('p', { class: 't-limits muted', text: E.exitRulesText(lim) }));
      const old = E.oldRulesNote(lim);
      if (old) limits.appendChild(h('p', { class: 't-limits muted', text: old }));
    }

  }

  function renderActivity(data) {
    const box = E.clear($('activity'));
    const list = (data && data.activity) || [];
    const scanner = E.scannerLine(data && data.scanner);
    if (!list.length) empty(box, 'The agent has not acted yet. Elyscope is watching for the next launch.');
    for (const a of list) box.appendChild(E.activityRow(a));
    if (scanner) box.appendChild(scanner);
  }

  // ---- copy trading: the followed top wallets (/wallets.json)

  function renderTopWallets(data) {
    const box = E.clear($('top-wallets'));
    const list = (data && data.wallets) || [];
    const ct = data && data.copyTrade;
    $('topw-count').textContent = list.length ? String(list.length) : '';
    const sub = $('topw-sub');
    if (sub && ct) {
      sub.textContent = (ct.enabled ? 'Copy buys on: ' + ct.sizeUsd + ' USD when ' + ct.minWallets + (ct.minWallets === 1 ? ' of them buys' : ' of them buy') + ' a passing launch, under the same limits.' : 'Copy buys are off: tracked only, nothing is bought from this list.') + ' Ranked on 7 days of Montra trades; creators, snipers and bots left out.';
    }
    if (!list.length) return empty(box, 'No ranking yet. It is rebuilt every hour from the last 7 days of Montra trades.');
    for (const w of list.slice(0, 10)) {
      const pnl = typeof w.pnlHype === 'number' ? (w.pnlHype >= 0 ? '+' : '') + w.pnlHype.toFixed(2) + ' HYPE' : E.UNKNOWN;
      const sub2 = dots(w.winRatePct + '% wins of ' + w.closedTrips, w.tokens + ' tokens', w.x3Entries + ' early 3x');
      box.appendChild(item(['#' + w.rank + ' ', h('span', { class: 'wallet-addr', title: w.wallet, text: E.shortHex(w.wallet, 6, 4) })], sub2, pnl, 'score ' + w.score, [E.ext(w.url, 'Explorer')]));
    }
  }

  const BUILDER_ROWS = 12;

  function renderBuilders(data) {
    const box = E.clear($('builders'));
    const list = (data && data.builders) || [];
    // Verified builders (active or flagged) are the list; removed ones are kept for the
    // record in their own collapsed section, never under "Passed every check".
    const verified = list.filter((b) => b.status !== 'removed');
    const removed = list.filter((b) => b.status === 'removed');
    $('m-count-builders').textContent = verified.length ? String(verified.length) : '';
    $('builders-count').textContent = !verified.length ? '' : verified.length > BUILDER_ROWS ? 'latest ' + BUILDER_ROWS + ' of ' + verified.length : String(verified.length);
    const counts = E.clear($('builders-counts'));
    const c = data && data.counters;
    if (c) {
      if (typeof c.scanned === 'number') counts.appendChild(headCount(E.int(c.scanned), 'launches scanned'));
      if (typeof c.passed === 'number') counts.appendChild(headCount(E.int(c.passed), 'passed on chain'));
      if (typeof c.buildersVerified === 'number') counts.appendChild(headCount(E.int(c.buildersVerified), c.buildersVerified === 1 ? 'builder verified' : 'builders verified', 'tone-accent'));
    }
    const row = (b) => {
      const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
      const evidence = b.evidence && b.evidence !== E.UNKNOWN ? E.plain(b.evidence) : null;
      const status =
        b.status === 'removed'
          ? h('span', { class: 'tone-bad', text: '\u26a0 Removed' + (b.statusReason ? ': ' + E.plain(b.statusReason) : '') })
          : b.status === 'flagged'
            ? h('span', { class: 'tone-warn', text: '\u26a0 Flagged' + (b.statusReason ? ': ' + E.plain(b.statusReason) : '') })
            : h('span', { class: 'tone-good', text: 'Active' });
      return item(E.tokenLabel(b.name, b.symbol, b.token), dots(status, repo, evidence), 'Builder ' + b.builderScore, 'On-chain ' + b.onchainScore, [E.ext(b.githubUrl, 'GitHub'), E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')]);
    };
    if (!verified.length) empty(box, 'No verified builder right now. A builder is listed once the project itself confirms its token and every check passes.');
    for (const b of verified.slice(0, BUILDER_ROWS)) box.appendChild(row(b));
    if (removed.length) {
      const d = h('details', { class: 'mini removed-builders' }, h('summary', { text: 'Removed from the list (' + removed.length + '): rugs, dumps or copycats, never bought' }));
      for (const b of removed.slice(0, BUILDER_ROWS)) d.appendChild(row(b));
      box.appendChild(d);
    }
  }

  // ---- trades and the profit chart

  function callLinks(call) {
    if (!call) return [];
    return [call.telegramUrl ? E.ext(call.telegramUrl, 'Call on Telegram') : null, call.xUrl ? E.ext(call.xUrl, 'Call on X') : null];
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const list = (data && data.trades) || [];
    // Same rule as every other panel: an empty panel shows no count badge.
    $('trades-count').textContent = list.length ? String(list.length) : '';
    if (!list.length) return empty(box, 'No trades yet. The agent buys only tokens with a verified real builder (score 70+, repo matches the project, account 30+ days), $10 each within hard limits, after the call is posted.');
    for (const t of list) {
      const buy = t.side === 'buy';
      const title = [h('span', { class: 'side ' + (buy ? 'buy' : 'sell'), text: buy ? 'Buy' : 'Sell' }), ' ', E.tokenLabel(t.name, t.symbol, t.token)];
      // The buy at the time its transaction was sent (the sends table), after the call's own time.
      const at = E.isUnknown(t.sentAt) ? t.at : t.sentAt;
      const timing = buy && !E.isUnknown(t.callAt) ? h('span', { title: 'Call posted ' + E.when(t.callAt) + ', buy sent ' + E.when(at), text: 'Call ' + E.clock(t.callAt) + ', bought ' + E.clock(at) }) : E.time(at);
      const cap = mcap(t.fillMcapUsd);
      const sub = dots(timing, cap ? h('span', { title: 'Market cap at the price of this trade', text: 'at ' + cap + ' MCap' }) : null, t.mode === 'dry_run' ? 'test trade' : null, t.status === 'failed' ? h('span', { class: 'tone-bad', text: 'failed' }) : null, t.reason || null);
      box.appendChild(item(title, sub, E.hype(t.hype), E.fmtDec(t.tokens, 2) + ' tokens', [t.txUrl ? E.ext(t.txUrl, 'Explorer') : null, ...callLinks(t.call), E.ext(t.dexscreenerUrl, 'DexScreener')]));
    }
  }

  function renderChart(st) {
    const box = E.clear($('pnl-chart'));
    const series = (st.profit && st.profit.series) || [];
    box.classList.toggle('is-empty', !series.length);
    if (!series.length) return;
    box.appendChild(h('div', { class: 'chart-label', text: 'Profit from closed trades, in HYPE' }));
    const W = Math.max(280, Math.round(box.clientWidth) || 600);
    const H = W < 480 ? 150 : 170;
    const L = 58;
    const R = 10;
    const T = 12;
    const B = 24;
    const nowT = Number(st.generatedAt) || Math.floor(Date.now() / 1000);
    const first = Number(series[0].t);
    const pad = Math.max(1800, (nowT - first) * 0.05);
    const pts = [{ t: first - pad, v: 0, s: '0' }].concat(series.map((p) => ({ t: Number(p.t), v: Number(p.cumHype), s: String(p.cumHype) })));
    const end = pts[pts.length - 1];
    pts.push({ t: Math.max(nowT, end.t), v: end.v, s: end.s });
    const t0 = pts[0].t;
    const t1 = Math.max(pts[pts.length - 1].t, t0 + 1);
    const top = pts.reduce((m, p) => (p.v > m.v ? p : m), pts[0]);
    const bottom = pts.reduce((m, p) => (p.v < m.v ? p : m), pts[0]);
    let hi = Math.max(0, top.v);
    let lo = Math.min(0, bottom.v);
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const span = hi - lo;
    hi += span * 0.1;
    lo -= span * 0.1;
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
    const y = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B);
    const tone = end.v >= 0 ? 'pos' : 'neg';
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': 'Profit from closed trades over time, in HYPE' });
    svg.appendChild(s('line', { class: 'zero', x1: L, x2: W - R, y1: y(0), y2: y(0) }));
    let d = 'M' + x(pts[0].t).toFixed(1) + ' ' + y(pts[0].v).toFixed(1);
    for (let i = 1; i < pts.length; i++) d += ' H' + x(pts[i].t).toFixed(1) + ' V' + y(pts[i].v).toFixed(1);
    svg.appendChild(s('path', { class: 'area ' + tone, d: d + ' V' + y(0).toFixed(1) + ' H' + x(pts[0].t).toFixed(1) + ' Z' }));
    svg.appendChild(s('path', { class: 'line ' + tone, d }));
    for (let i = 1; i < pts.length - 1; i++) {
      const dot = s('circle', { class: 'pt ' + (pts[i].v - pts[i - 1].v >= 0 ? 'pos' : 'neg'), cx: x(pts[i].t), cy: y(pts[i].v), r: 3 });
      const title = s('title', {});
      title.textContent = E.when(pts[i].t) + ': ' + E.fmtDec(String(series[i - 1].pnlHype), 4) + ' HYPE, total ' + E.fmtDec(String(series[i - 1].cumHype), 4) + ' HYPE';
      dot.appendChild(title);
      svg.appendChild(dot);
    }
    const label = (text, attrs) => {
      const t = s('text', attrs);
      t.textContent = text;
      svg.appendChild(t);
    };
    const yLabels = [{ v: 0, text: '0' }];
    if (top.v > 0) yLabels.push({ v: top.v, text: E.fmtDec(top.s, 4) });
    if (bottom.v < 0) yLabels.push({ v: bottom.v, text: E.fmtDec(bottom.s, 4) });
    for (const l of yLabels) {
      const clash = l.v === 0 && yLabels.some((o) => o.v !== 0 && Math.abs(y(o.v) - y(0)) < 12);
      if (!clash) label(l.text, { x: L - 8, y: y(l.v) + 4, 'text-anchor': 'end' });
    }
    label(E.day(first), { x: x(first), y: H - 6, 'text-anchor': 'start' });
    label('now', { x: W - R, y: H - 6, 'text-anchor': 'end' });
    box.appendChild(svg);
  }

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state) renderChart(state);
    }, 150);
  });

  // ---- journal, burns, settlements, capital, addresses

  const JOURNAL_TONE = { bought: 'tone-good', buy_sent: 'tone-good', sold: 'tone-eye', holding: 'tone-accent', planned: 'tone-warn', not_bought: 'tone-muted', waiting: 'tone-muted', buy_failed: 'tone-bad', sale_not_sent: 'tone-bad', stopped: 'tone-bad', builders: 'tone-warn' };

  /** One line per buy attempt (and per exit): only a sent buy reads Bought. */
  function renderDecisions(data) {
    const box = E.clear($('decisions'));
    const list = (data && data.decisions) || [];
    if (!list.length) return empty(box, 'The journal is empty so far.');
    for (const d of list) {
      const title = [h('span', { class: JOURNAL_TONE[d.kind] || 'tone-muted', text: d.label || E.UNKNOWN }), ' ', d.token ? E.tokenLabel(d.name, d.symbol, d.token) : 'agent'];
      const sub = dots(d.text && d.text !== E.UNKNOWN ? d.text : null, d.oldRules ? h('span', { class: 'old-rules', text: 'old exit rules' }) : null, d.mode === 'dry_run' ? 'test mode' : null);
      const size = d.kind === 'bought' && d.sizeHype ? E.hype(d.sizeHype) : null;
      box.appendChild(item(title, sub, size, E.time(d.at), [d.txUrl ? E.ext(d.txUrl, 'Explorer') : null]));
    }
  }

  const BURN_STATUS = { done: 'done', simulated: 'test run', failed: 'failed', pending: 'pending' };

  function renderBurns(data) {
    const box = E.clear($('burns'));
    const list = (data && data.burns) || [];
    $('burn-total').textContent = list.length ? E.fmtDec(data.totalBurned, 2) + ' burned' : '';
    if (!list.length) return empty(box, data && data.tokenLaunched === false ? '$ESCOPE is not launched yet. After the launch, fees and weekly profit buy it back and burn it.' : 'No buyback yet. Fees and weekly profit buy $ESCOPE back and burn it.');
    for (const b of list) {
      box.appendChild(
        item(
          b.source === 'settlement' ? 'Weekly profit buyback' : 'Fee buyback',
          dots(E.time(b.at), BURN_STATUS[b.status] || E.plain(String(b.status).replace(/_/g, ' ')), b.note ? E.plain(b.note) : null),
          E.fmtDec(b.tokensBurned, 2) + ' $ESCOPE',
          'for ' + E.hype(b.hypeIn),
          [b.swapTxUrl ? E.ext(b.swapTxUrl, 'Buy on explorer') : null, b.burnTxUrl ? E.ext(b.burnTxUrl, 'Burn on explorer') : null],
        ),
      );
    }
  }

  const SETTLE_STATUS = { done: 'paid out', rolled: 'rolled to next week', skipped: 'skipped', failed: 'failed', pending_approval: 'waiting for approval', expired: 'expired, not approved in 7 days, nothing paid' };

  function renderSettlements(data) {
    const box = E.clear($('settlements'));
    const list = (data && data.settlements) || [];
    if (!list.length) return empty(box, 'No weekly settlement yet. Each week, 60% of new profit buys back and burns $ESCOPE, 30% stays with the agent and 10% pays running costs.');
    for (const x of list) {
      const profit = E.signedHype(x.profitHype);
      const paid = x.status !== 'rolled' && x.status !== 'skipped' && x.status !== 'failed';
      const r = item(
        'Week ' + x.week,
        dots(SETTLE_STATUS[x.status] || E.plain(String(x.status).replace(/_/g, ' ')), x.reason ? E.plain(x.reason) : null),
        h('span', { class: profit.cls, text: profit.text }),
        'Wallet value ' + E.hype(x.walletValueHype),
        (x.txs || []).map((t) => E.ext(t.url, (t.label ? t.label.charAt(0).toUpperCase() + t.label.slice(1) : 'Transaction') + ' on explorer')),
      );
      if (paid) {
        const split = h('dl', { class: 'facts compact' }, E.fact('Buyback and burn', E.hype(x.buybackHype)), E.fact('Running costs', E.hype(x.costsHype)), E.fact('Stays with the agent', E.hype(x.staysHype)));
        r.insertBefore(split, r.querySelector('.li-links'));
      }
      box.appendChild(r);
    }
  }

  function renderCapital(st) {
    const box = E.clear($('capital'));
    const c = st.capital || {};
    const hw = st.hwm || {};
    const p = st.price || {};
    box.appendChild(E.fact('Capital in', E.hype(c.inHype)));
    if (c.feeDeposits) box.appendChild(E.fact('Fees in', E.hype(c.feesInHype) + ' (' + E.plural(c.feeDeposits, 'deposit') + ')'));
    if (E.sign(c.takenOutHype) !== 0) box.appendChild(E.fact('Paid out', E.hype(c.takenOutHype)));
    if (hw.hype) box.appendChild(E.fact('High-water mark', E.hype(hw.hype) + ' (week ' + hw.week + ')'));
    box.appendChild(E.fact('HYPE price', E.usd(p.hypeUsd)));
  }

  function renderAddresses(st) {
    const box = E.clear($('addresses'));
    const a = st.addresses || {};
    const base = (st.links && st.links.explorer) || null;
    const link = (addr) => (base && !E.isUnknown(addr) ? base + '/address/' + addr : null);
    const notes = st.addressNotes || {};
    const row = (label, addr, note) =>
      box.appendChild(
        h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, E.isUnknown(addr) && note ? h('span', { class: 'muted', text: note }) : E.short(addr, link(addr), 8, 6))),
      );
    row('Agent wallet', a.agent);
    row('Buyback wallet', a.buyback);
    row('Running costs wallet', a.costs, notes.costs);
    row('$ESCOPE token', a.token, notes.token);
    row('Fee splitter', a.splitter, notes.splitter);
  }

  function renderState(st) {
    state = st;
    E.renderStatus(st);
    renderSummary(st);
    renderHoldings(st);
    renderClosed(st);
    renderWallet(st);
    if (isOpen('holdings')) renderChart(st);
    renderCapital(st);
    renderAddresses(st);
    renderKpiLine(st);
    const held = (st.positions && st.positions.held) || [];
    $('m-count-holdings').textContent = held.length ? String(held.length) : '';
    // The Held tag on the token cards follows the holdings.
    for (const k of ['signals', 'trending', 'safe']) renderCol(k);
  }

  // ---- refresh loop: the state and Trending always, the other columns and the open sections every third time

  /** The slower lists of the sections, each loaded only while its section is open. */
  const SOURCES = {
    trades: ['/trades.json?limit=30', renderTrades],
    activity: ['/activity.json?limit=10', renderActivity],
    wallets: ['/wallets.json', renderTopWallets],
    decisions: ['/decisions.json?limit=25', renderDecisions],
    builders: ['/builders.json', renderBuilders],
    burns: ['/burns.json?limit=20', renderBurns],
    settlements: ['/settlements.json?limit=12', renderSettlements],
  };
  const SEC_SOURCES = { holdings: ['trades'], feed: [], perps: [], decisions: ['activity', 'wallets', 'decisions'], builders: ['builders'], wallet: ['burns', 'settlements'], about: [] };
  const SLOW_MS = 36000;
  const loadedAt = {};

  function load(path, render) {
    return E.getJson(path).then(render, (err) => {
      if (err && err.rateLimited) backoff = 2;
      throw err;
    });
  }

  function loadSource(key) {
    const src = SOURCES[key];
    return load(src[0], src[1]).then(() => {
      loadedAt[key] = Date.now();
    });
  }

  function loadList(k) {
    return load('/signals.json?status=' + k + '&limit=' + COL_ROWS[k], (d) => {
      lists[k] = d;
      renderCol(k);
    });
  }

  /** The perps calls feed the column and the perps section (drawn by perps.js). */
  function loadPerps() {
    return load('/perps.json', (d) => {
      lists.perps = d;
      renderPerpsCol();
      if (window.ElyPerps) window.ElyPerps.render(d);
    });
  }

  /** The launch lists of the open feed section: the full feed and the pulse, and the passes on their tab. */
  function feedJobs() {
    if (!isOpen('feed')) return [];
    const jobs = [loadFeed('all'), load('/pulse.json', renderPulse)];
    if (tab === 'pass') jobs.push(loadFeed('pass'));
    return jobs;
  }

  function settle(jobs) {
    if (!jobs.length) return;
    Promise.allSettled(jobs).then((results) => {
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed) E.setUpdated(false, failed);
    });
  }

  /** On opening a section: what it shows and has not loaded lately. */
  function loadSection(k) {
    const jobs = (SEC_SOURCES[k] || []).filter((x) => !loadedAt[x] || Date.now() - loadedAt[x] > SLOW_MS).map(loadSource);
    if (k === 'feed') jobs.push(...feedJobs());
    if (k === 'perps' && !lists.perps) jobs.push(loadPerps());
    settle(jobs);
  }

  async function refresh(full) {
    const jobs = [load('/state.json', renderState), loadList('trending'), ...feedJobs()];
    if (full) {
      jobs.push(loadFeed('signal'), loadList('safe'), loadPerps());
      for (const k of SECTIONS) if (isOpen(k)) for (const x of SEC_SOURCES[k]) jobs.push(loadSource(x));
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.some((r) => r.reason && r.reason.rateLimited)) backoff = 2;
    E.setUpdated(failed.length === 0, failed.length);
    if (scrollTarget) {
      // A link into a section: scrolled to again once the first numbers are in and the section has its height.
      const el = scrollTarget;
      scrollTarget = null;
      if (el.scrollIntoView) el.scrollIntoView({ block: 'start' });
    }
  }

  for (const b of document.querySelectorAll('.t-tab[data-tab]')) b.addEventListener('click', () => setTab(b.getAttribute('data-tab')));
  for (const b of document.querySelectorAll('.t-tab[data-chain]')) {
    b.addEventListener('click', () => {
      chain = b.getAttribute('data-chain') || 'all';
      for (const x of document.querySelectorAll('.t-tab[data-chain]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      renderFeed();
    });
  }
  let searchTimer = 0;
  $('feed-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const v = ev.currentTarget.value;
    searchTimer = setTimeout(() => {
      query = v.trim();
      renderFeed();
    }, 120);
  });
  $('copy-addr').addEventListener('click', (ev) => {
    const a = state && state.agent && state.agent.address;
    if (a && a !== E.UNKNOWN) E.copy(a, ev.currentTarget);
  });

  setCol(savedCol() || 'signals', false);
  followHash(true);
  refresh(true);
  setInterval(() => {
    if (document.hidden) return;
    if (backoff > 0) {
      backoff -= 1;
      return;
    }
    tick += 1;
    refresh(tick % 3 === 0);
  }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh(true);
  });
})();
