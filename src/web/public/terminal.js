/*
 * The /terminal page: one dense screen in the layout of the old Glint
 * terminal. A launch pulse, the agent's key numbers, the launch feed as a
 * table (stacked rows on a phone), and side panels for the agent wallet,
 * decisions, builders, trades, burns and settlements. Unknown stays
 * "unknown". Refreshes every 12 seconds (the fast parts each time, the rest
 * every third time).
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

  // ---- key numbers

  function kpi(label, value, note, cls) {
    return h('div', { class: 'kpi' }, h('dt', { text: label }), h('dd', { class: 'kpi-value num' + (cls ? ' ' + cls : ''), text: value }), h('dd', { class: 'kpi-note', text: note || '' }));
  }

  function renderKpis(st) {
    const box = E.clear($('kpis'));
    const a = st.agent || {};
    const bal = a.balance || {};
    box.appendChild(kpi('Wallet balance', E.hype(bal.hype, 3), E.isUnknown(bal.usd) ? 'USD value unknown' : E.usd(bal.usd)));
    if (st.status && st.status.dryRun && a.paperBalance) {
      const pb = a.paperBalance;
      box.appendChild(kpi('Test balance', E.hype(pb.hype, 3), 'Simulated, ' + (E.isUnknown(pb.usd) ? 'USD value unknown' : E.usd(pb.usd))));
    } else {
      const wv = a.walletValue || {};
      box.appendChild(kpi('Wallet value', E.hype(wv.hype, 3), 'With open positions, ' + (E.isUnknown(wv.usd) ? 'USD unknown' : E.usd(wv.usd))));
    }
    const pr = st.profit || {};
    if (pr.closed) {
      const pnl = E.signedHype(pr.realizedHype);
      box.appendChild(kpi('Profit', pnl.text, E.plural(pr.closed, 'closed trade') + ', ' + pr.wins + ' in profit', pnl.cls));
    } else box.appendChild(kpi('Profit', 'No closed trades', 'Counted once a trade closes', 'tone-muted small'));
    const pos = st.positions || {};
    const lim = st.limits && st.limits !== E.UNKNOWN ? st.limits : null;
    const openN = typeof pos.openCount === 'number' ? pos.openCount : pos.count;
    const parkedNote = pos.parkedCount ? ', ' + pos.parkedCount + ' parked' : '';
    box.appendChild(kpi('Open positions', typeof openN === 'number' ? String(openN) : E.UNKNOWN, (lim ? 'At most ' + lim.maxOpenPositions + ' at a time' : '') + parkedNote));
    const b = st.burned || {};
    box.appendChild(kpi('$ESCOPE burned', b.count ? E.fmtDec(b.tokens, 2) : 'None yet', b.count ? E.plural(b.count, 'burn') : 'Burns start with the first buyback', b.count ? '' : 'tone-muted small'));
  }

  // ---- launch feed

  function scanStatus(sg) {
    const st = sg.onchain && sg.onchain.status;
    const v = sg.builder && sg.builder.verdict;
    if (sg.isSignal) return { text: 'Signal', cls: 'st-signal' };
    if (st === 'pass') {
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
    const live = feeds.all && feeds.all.liveMarket;
    const name = h('div', { class: 'tk' }, h('span', { class: 'tk-sym', text: ticker(sg) }), sg.symbol && sg.name && sg.name !== sg.symbol ? h('span', { class: 'tk-name', text: sg.name }) : null);
    name.setAttribute('title', sg.token);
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

  function currentList() {
    const src = tab === 'signal' ? feeds.signal : tab === 'pass' ? feeds.pass : feeds.all;
    if (!src) return null;
    let list = src.signals || [];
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
    if (all && all.counts) renderCounts(all.counts);
    if (!list) {
      note.textContent = 'Loading';
      return;
    }
    const total = all && all.counts ? all.counts.scanned : null;
    $('feed-count').textContent = String(list.length);
    if (tab === 'all' || tab === 'refused' || tab === 'skip') note.textContent = 'Latest ' + ((all && all.count) || 0) + (typeof total === 'number' ? ' of ' + E.int(total) + ' scanned launches' : ' scanned launches') + (query ? ', matching your search' : '') + '.';
    else note.textContent = (tab === 'signal' ? 'Launches with every check passed and a GitHub repo.' : 'Every launch that passed the on-chain checks.') + (query ? ' Matching your search.' : '');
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
    });
  }

  function setTab(next) {
    tab = next;
    for (const b of document.querySelectorAll('.t-tab')) b.setAttribute('aria-selected', b.getAttribute('data-tab') === tab ? 'true' : 'false');
    renderFeed();
    if ((tab === 'signal' || tab === 'pass') && !feeds[tab]) loadFeed(tab).catch(() => E.setUpdated(false, 1));
  }

  // ---- agent wallet, positions, decisions, builders

  function builderSpan(b) {
    return h('span', { class: 'tone-' + E.builderTone(b), text: E.builderText(b) });
  }

  /** "Cost 0.0840 HYPE, -6.0%": the position's own result, value now plus sold, against its cost. */
  function positionSub(p) {
    const cost = 'Cost ' + E.hype(p.costHype);
    if (typeof p.pnlPct !== 'number') return [cost, ', result unknown'];
    const pct = (p.pnlPct > 0 ? '+' : '') + p.pnlPct.toFixed(1) + '%';
    const cls = p.pnlPct > 0.05 ? 'pos' : p.pnlPct < -0.05 ? 'neg' : '';
    return [cost, ', ', h('span', { class: cls, title: 'Value now plus anything already sold, against the cost', text: pct })];
  }

  /** "MCap 0.97x since call": how the token's market cap moved, a separate thing from the position's result. */
  function positionMcap(p, st) {
    const m = E.multiple(p.multiple);
    if (!m) return null;
    const since = p.multipleBase === 'call' ? 'since call' : p.multipleBase === 'scan' ? 'since scan' : '';
    return h('span', { class: m.cls, title: E.multipleTitle(p, st.liveMarket), text: 'MCap ' + m.text + (since ? ' ' + since : '') });
  }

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

    const box = E.clear($('positions'));
    const open = (st.positions && st.positions.open) || [];
    $('pos-count').textContent = open.length ? String(open.length) : '';
    if (!open.length) return empty(box, 'No open positions right now.');
    for (const p of open) {
      box.appendChild(
        item(
          E.tokenLabel(p.name, p.symbol, p.token),
          dots('Opened ' + E.ago(p.openedAt), p.status === 'parked' ? 'Parked, no slot, waits for the take-profit' : null, builderSpan(p.builder), positionMcap(p, st)),
          E.isUnknown(p.valueHype) ? 'value unknown' : E.hype(p.valueHype),
          positionSub(p),
          [E.ext(p.dexscreenerUrl, 'DexScreener'), E.ext(p.montraUrl, 'Montra')],
        ),
      );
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

  function renderBuilders(data) {
    const box = E.clear($('builders'));
    const list = (data && data.builders) || [];
    $('builders-count').textContent = String(list.length);
    if (!list.length) return empty(box, 'No builder has passed all checks yet.');
    for (const b of list.slice(0, 6)) {
      const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
      box.appendChild(item(E.tokenLabel(b.name, b.symbol, b.token), repo, 'Builder ' + b.builderScore, 'On-chain ' + b.onchainScore, [E.ext(b.githubUrl, 'GitHub'), E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')]));
    }
    if (list.length > 6) box.appendChild(h('p', { class: 'p-more' }, h('a', { href: '/builders', text: 'All ' + list.length + ' on the Builders List' })));
  }

  // ---- trades and the profit chart

  function callLinks(call) {
    if (!call) return [];
    return [call.telegramUrl ? E.ext(call.telegramUrl, 'Call on Telegram') : null, call.xUrl ? E.ext(call.xUrl, 'Call on X') : null];
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const list = (data && data.trades) || [];
    $('trades-count').textContent = String(list.length);
    if (!list.length) return empty(box, 'No trades yet. The agent buys fresh on-chain passes, small and within hard limits, after the call is posted.');
    for (const t of list) {
      const buy = t.side === 'buy';
      const title = [h('span', { class: 'side ' + (buy ? 'buy' : 'sell'), text: buy ? 'Buy' : 'Sell' }), ' ', E.tokenLabel(t.name, t.symbol, t.token)];
      // The buy at the time its transaction was sent (the sends table), after the call's own time.
      const at = E.isUnknown(t.sentAt) ? t.at : t.sentAt;
      const timing = buy && !E.isUnknown(t.callAt) ? h('span', { title: 'Call posted ' + E.when(t.callAt) + ', buy sent ' + E.when(at), text: 'Call ' + E.clock(t.callAt) + ', bought ' + E.clock(at) }) : E.time(at);
      const sub = dots(timing, t.mode === 'dry_run' ? 'test trade' : null, t.status === 'failed' ? h('span', { class: 'tone-bad', text: 'failed' }) : null, t.reason || null);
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

  const JOURNAL_TONE = { bought: 'tone-good', buy_sent: 'tone-good', sold: 'tone-eye', holding: 'tone-accent', planned: 'tone-warn', not_bought: 'tone-muted', waiting: 'tone-muted', buy_failed: 'tone-bad', sale_not_sent: 'tone-bad', stopped: 'tone-bad' };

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
    if (!list.length) return empty(box, 'No buyback yet. Fees and weekly profit buy $ESCOPE back and burn it.');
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
    const row = (label, addr) => box.appendChild(h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, E.short(addr, link(addr), 8, 6))));
    row('Agent wallet', a.agent);
    row('Buyback wallet', a.buyback);
    row('Running costs wallet', a.costs);
    row('$ESCOPE token', a.token);
    row('Fee splitter', a.splitter);
  }

  function renderState(st) {
    state = st;
    E.renderStatus(st);
    renderKpis(st);
    renderWallet(st);
    renderChart(st);
    renderCapital(st);
    renderAddresses(st);
  }

  // ---- refresh loop

  async function refresh(full) {
    const load = (path, render) =>
      E.getJson(path).then(render, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      });
    const jobs = [load('/state.json', renderState), loadFeed('all'), load('/pulse.json', renderPulse)];
    if (tab === 'signal' || tab === 'pass') jobs.push(loadFeed(tab));
    if (full) {
      jobs.push(
        load('/trades.json?limit=30', renderTrades),
        load('/activity.json?limit=10', renderActivity),
        load('/builders.json', renderBuilders),
        load('/decisions.json?limit=25', renderDecisions),
        load('/burns.json?limit=20', renderBurns),
        load('/settlements.json?limit=12', renderSettlements),
      );
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.some((r) => r.reason && r.reason.rateLimited)) backoff = 2;
    E.setUpdated(failed.length === 0, failed.length);
  }

  for (const b of document.querySelectorAll('.t-tab')) b.addEventListener('click', () => setTab(b.getAttribute('data-tab')));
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
