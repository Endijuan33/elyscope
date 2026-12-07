/*
 * The Elyscope terminal. First screen: status, the agent wallet with its
 * balance, profit, $ESCOPE burned and the latest signals. Below: trading
 * (chart, open positions, trades), then folded sections for the journal,
 * buybacks and settlements, capital, rules, and wallets and contracts.
 * Refreshes every 12 seconds (state and trades each time, the rest every
 * third time).
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const RECENT_TRADES = 8;
  let state = null;
  let tick = 0;
  let backoff = 0;

  function s(tag, attrs) {
    const el = document.createElementNS(SVG, tag);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, String(attrs[k]));
    return el;
  }

  /** One list row: title and a muted line on the left, a number and a muted line on the right, links below. */
  function row(title, sub, value, valueSub, links) {
    const linkList = (links || []).filter(Boolean);
    return h(
      'div',
      { class: 'row' },
      h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, title), sub ? h('div', { class: 'row-sub' }, sub) : null),
      value || valueSub ? h('div', { class: 'row-side' }, value ? h('div', { class: 'row-value num' }, value) : null, valueSub ? h('div', { class: 'row-sub' }, valueSub) : null) : null,
      linkList.length ? h('div', { class: 'row-links' }, linkList) : null,
    );
  }

  /** Joins the parts that are present with a middle dot. */
  function dots(...parts) {
    const out = [];
    for (const p of parts) {
      if (p === null || p === undefined || p === false || p === '') continue;
      if (out.length) out.push(h('span', { class: 'dot', 'aria-hidden': 'true', text: ' \u00b7 ' }));
      out.push(p);
    }
    return out;
  }

  function empty(box, text) {
    box.appendChild(h('p', { class: 'empty', text }));
  }

  // ---- state

  function renderWallet(st) {
    const a = st.agent || {};
    const box = E.clear($('agent-addr'));
    box.appendChild(E.short(a.address, null, 8, 6));
    const ex = $('agent-explorer');
    if (a.explorerUrl) {
      ex.setAttribute('href', a.explorerUrl);
      ex.classList.remove('hidden');
    } else ex.classList.add('hidden');
    $('copy-addr').disabled = !a.address || a.address === E.UNKNOWN;
  }

  function figure(label, value, note, cls) {
    return h('div', { class: 'figure' }, h('dt', { text: label }), h('dd', { class: 'figure-value num' + (cls ? ' ' + cls : ''), text: value }), note ? h('dd', { class: 'figure-note', text: note }) : null);
  }

  function renderFigures(st) {
    const box = E.clear($('figures'));
    const a = st.agent || {};
    const bal = a.balance || {};
    box.appendChild(figure('Wallet balance', E.hype(bal.hype), E.isUnknown(bal.usd) ? 'USD value unknown' : E.usd(bal.usd)));
    if (st.status && st.status.dryRun && a.paperBalance) {
      const pb = a.paperBalance;
      box.appendChild(figure('Test balance', E.hype(pb.hype), 'Simulated trading, ' + (E.isUnknown(pb.usd) ? 'USD value unknown' : E.usd(pb.usd))));
    } else {
      const wv = a.walletValue || {};
      box.appendChild(figure('Wallet value', E.hype(wv.hype), 'With open positions, ' + (E.isUnknown(wv.usd) ? 'USD value unknown' : E.usd(wv.usd))));
    }
    const pr = st.profit || {};
    const pnl = E.signedHype(pr.realizedHype);
    box.appendChild(figure('Profit', pnl.text, pr.closed ? E.plural(pr.closed, 'closed trade') + ', ' + pr.wins + ' in profit' : 'No closed trades yet', pnl.cls));
    const b = st.burned || {};
    const tokenKnown = st.addresses && st.addresses.token !== E.UNKNOWN;
    box.appendChild(figure('$ESCOPE burned', E.fmtDec(b.tokens, 2), b.count ? E.plural(b.count, 'burn') : tokenKnown ? 'No burns yet' : 'Token not launched yet'));
  }

  function renderChart(st) {
    const box = E.clear($('pnl-chart'));
    const pr = st.profit || {};
    const series = pr.series || [];
    $('trading-note').textContent = series.length ? 'Profit from closed trades, in HYPE' : '';
    if (!series.length) {
      box.classList.add('is-empty');
      box.appendChild(h('p', { class: 'empty', text: 'The profit chart starts after the first closed trade.' }));
      return;
    }
    box.classList.remove('is-empty');
    // Drawn at the box's own pixel width, so the labels stay readable on a phone.
    const W = Math.max(280, Math.round(box.clientWidth) || 600);
    const H = W < 480 ? 170 : 200;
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
    const area = d + ' V' + y(0).toFixed(1) + ' H' + x(pts[0].t).toFixed(1) + ' Z';
    svg.appendChild(s('path', { class: 'area ' + tone, d: area }));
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
    // Axis labels at real values only: the best and worst running total, and zero.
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

  function builderSpan(b) {
    return h('span', { class: 'tone-' + E.builderTone(b), text: E.builderText(b) });
  }

  function renderPositions(st) {
    const box = E.clear($('positions'));
    const open = (st.positions && st.positions.open) || [];
    if (!open.length) return empty(box, 'No open positions.');
    for (const p of open) {
      box.appendChild(
        row(
          E.tokenLabel(p.name, p.symbol, p.token),
          dots('Opened ' + E.ago(p.openedAt), builderSpan(p.builder)),
          E.isUnknown(p.valueHype) ? 'value unknown' : E.hype(p.valueHype),
          'Cost ' + E.hype(p.costHype),
          [E.ext(p.dexscreenerUrl, 'DexScreener'), E.ext(p.montraUrl, 'Montra')],
        ),
      );
    }
  }

  function renderCapital(st) {
    const box = E.clear($('capital'));
    const c = st.capital || {};
    const hw = st.hwm || {};
    const lim = st.limits && st.limits !== E.UNKNOWN ? st.limits : null;
    const pos = st.positions || { count: 0 };
    const p = st.price || {};
    box.appendChild(E.fact('Starting capital', E.isUnknown(c.startingUsd) ? E.UNKNOWN : E.usd(c.startingUsd)));
    box.appendChild(E.fact('Capital in', E.hype(c.inHype)));
    box.appendChild(E.fact('Fees in', E.hype(c.feesInHype) + (c.feeDeposits ? ' (' + E.plural(c.feeDeposits, 'deposit') + ')' : '')));
    box.appendChild(E.fact('Paid out', E.hype(c.takenOutHype)));
    box.appendChild(E.fact('High-water mark', hw.hype ? E.hype(hw.hype) + ' (week ' + hw.week + ')' : 'none yet'));
    box.appendChild(E.fact('Open positions', String(pos.count) + (lim ? ' of ' + lim.maxOpenPositions : '')));
    box.appendChild(E.fact('HYPE price', E.usd(p.hypeUsd)));
  }

  function renderAddresses(st) {
    const box = E.clear($('addresses'));
    const a = st.addresses || {};
    const base = (st.links && st.links.explorer) || null;
    const link = (addr) => (base && !E.isUnknown(addr) ? base + '/address/' + addr : null);
    const item = (label, addr) => box.appendChild(h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, E.short(addr, link(addr), 8, 6))));
    item('Agent wallet', a.agent);
    item('Buyback wallet', a.buyback);
    item('Running costs wallet', a.costs);
    item('$ESCOPE token', a.token);
    item('Fee splitter', a.splitter);
  }

  function renderRules(st) {
    const box = E.clear($('rules'));
    const l = st.limits;
    const n = (v) => h('span', { class: 'num', text: String(v) });
    const li = (...parts) => box.appendChild(h('li', null, ...parts));
    if (!l || l === E.UNKNOWN) {
      li('The rules could not be read right now.');
      return;
    }
    const sched = (x) => {
      const m = /^weekly (\w+) (\d\d:\d\d)$/.exec(x || '');
      const days = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
      if (m) return 'every ' + (days[m[1]] || m[1]) + ' at ' + m[2];
      const d = /^daily (\d\d:\d\d)$/.exec(x || '');
      if (d) return 'every day at ' + d[1];
      return x || E.UNKNOWN;
    };
    const tz = (l.timezone || '').split('/').pop().replace(/_/g, ' ');
    const tp = (l.exits.takeProfit || []).map((t) => 'sells ' + t.sellPct + '% at ' + t.atMultiple + 'x').join(', ');
    li('Buys only tokens that pass every on-chain check with a score of at least ', n(l.minOnchainScore), ', and only after the GitHub builder check.');
    li(
      'A builder red flag never buys. No GitHub means no buy',
      l.buyWithoutGithub ? h('span', null, ', except that it is switched on now with at most ', n(l.noGithubSizePct + '%'), ' of the normal size') : '',
      '. A weak builder buys at ',
      n(l.weakBuilderSizePct + '%'),
      ' of the normal size.',
    );
    li('Every buy is posted as a call before it happens, never after.');
    li('At most ', n('$' + l.maxTradeUsd), ' per trade, ', n(l.maxOpenPositions), ' open positions and ', n(l.maxTradesPerDay), ' trades a day.');
    li('After a loss of ', n('$' + Math.abs(l.dailyLossStopUsd)), ' in one day, no new trades that day. A drop of ', n(Math.abs(l.totalDrawdownStopPct) + '%'), ' of capital stops all trading.');
    li(
      'Exits: stop loss at ',
      n(l.exits.stopLossPct + '%'),
      ', a trailing stop of ',
      n(l.exits.trailingStopPct + '%'),
      tp ? ', take profit ' + tp : '',
      ', an exit when liquidity drops ',
      n(l.exits.liquidityBreakPct + '%'),
      ' and a time limit of ',
      n(l.exits.timeStopHours + ' h'),
      '.',
    );
    li('Token fees are split at launch, for good: 50% buys $ESCOPE back and burns it, 50% goes to the agent as trading capital. No dev share.');
    li(
      'Profit is counted once a week, ',
      sched(l.settlement.schedule),
      tz ? ' (' + tz + ' time)' : '',
      '. Fees and the starting ',
      n('$' + l.startingUsd),
      ' are capital, never profit. Only closed trades count, and only profit above the previous best (the high-water mark).',
    );
    li(
      'Weekly profit splits ',
      n(l.settlement.buybackPct + '%'),
      ' buyback and burn, ',
      n(l.settlement.staysPct + '%'),
      ' stays with the agent and ',
      n(l.settlement.costsPct + '%'),
      ' pays running costs. A losing week pays nothing, and less than ',
      n('$' + l.settlement.minProfitUsd),
      ' of profit rolls to the next week.',
    );
  }

  function renderState(st) {
    state = st;
    E.renderStatus(st);
    renderWallet(st);
    renderFigures(st);
    renderChart(st);
    renderPositions(st);
    renderCapital(st);
    renderRules(st);
    renderAddresses(st);
  }

  // ---- feeds

  function callLinks(call) {
    if (!call) return [];
    return [call.telegramUrl ? E.ext(call.telegramUrl, 'Call on Telegram') : null, call.xUrl ? E.ext(call.xUrl, 'Call on X') : null];
  }

  function tradeRow(t) {
    const buy = t.side === 'buy';
    const title = [h('span', { class: buy ? 'tone-accent' : 'tone-eye', text: buy ? 'Buy' : 'Sell' }), ' ', E.tokenLabel(t.name, t.symbol, t.token)];
    const test = t.mode === 'dry_run';
    const sub = dots(E.time(t.at), test ? 'test trade' : null, t.status === 'failed' ? h('span', { class: 'tone-bad', text: 'failed' }) : null, t.reason ? E.plain(t.reason) : null);
    const value = h('span', { text: E.hype(t.hype), title: E.isUnknown(t.priceHype) ? 'Price per token unknown' : 'Price per token: ' + E.fmtDec(t.priceHype, 12) + ' HYPE' });
    return row(title, sub, value, E.fmtDec(t.tokens, 2) + ' tokens', [t.txUrl ? E.ext(t.txUrl, 'View on explorer') : null, ...callLinks(t.call), E.ext(t.dexscreenerUrl, 'DexScreener')]);
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const older = E.clear($('older-trades'));
    const list = (data && data.trades) || [];
    $('older-trades-box').classList.toggle('hidden', list.length <= RECENT_TRADES);
    if (!list.length) return empty(box, 'No trades yet.');
    list.forEach((t, i) => (i < RECENT_TRADES ? box : older).appendChild(tradeRow(t)));
  }

  function renderDecisions(data) {
    const box = E.clear($('decisions'));
    const list = (data && data.decisions) || [];
    if (!list.length) return empty(box, 'Nothing in the journal yet.');
    for (const d of list) {
      const tone = d.action === 'buy' ? 'tone-accent' : d.action === 'sell' ? 'tone-eye' : d.action === 'refused' ? 'tone-bad' : 'muted';
      const title = [h('span', { class: tone, text: E.actionLabel(d.action) }), ' ', d.token ? E.tokenLabel(d.name, d.symbol, d.token) : 'agent'];
      box.appendChild(row(title, E.plain(d.reason), d.sizeHype ? E.hype(d.sizeHype) : null, E.time(d.at)));
    }
  }

  function renderSignals(data) {
    const box = E.clear($('signals'));
    const list = (data && data.signals) || [];
    const line = E.clear($('sig-count'));
    if (data && data.counts) line.append(E.countLine(data.counts, false), ' ', h('a', { href: '/signals#all', text: 'See all scanned launches' }));
    if (!list.length) return empty(box, 'No signals yet. A launch becomes a signal when it passes the on-chain checks and has a GitHub repo with no red flag.');
    for (const sg of list) {
      const b = sg.builder || {};
      const score = typeof sg.onchain.score === 'number' ? 'On-chain ' + sg.onchain.score : 'On-chain score unknown';
      box.appendChild(
        row(
          E.tokenLabel(sg.name, sg.symbol, sg.token),
          dots(builderSpan(b), score, E.time(sg.scannedAt)),
          null,
          null,
          [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(b.githubUrl, 'GitHub')],
        ),
      );
    }
  }

  const BURN_STATUS = { done: 'done', simulated: 'test run', failed: 'failed', pending: 'pending' };

  function renderBurns(data) {
    const box = E.clear($('burns'));
    const list = (data && data.burns) || [];
    $('burn-note').textContent = data ? E.fmtDec(data.totalBurned, 2) + ' $ESCOPE burned' : '';
    if (!list.length) return empty(box, 'No buybacks yet.');
    for (const b of list) {
      box.appendChild(
        row(
          b.source === 'settlement' ? 'Weekly profit buyback' : 'Fee buyback',
          dots(E.time(b.at), BURN_STATUS[b.status] || E.plain(String(b.status).replace(/_/g, ' ')), b.note ? E.plain(b.note) : null),
          E.fmtDec(b.tokensBurned, 2) + ' $ESCOPE',
          'for ' + E.hype(b.hypeIn),
          [b.swapTxUrl ? E.ext(b.swapTxUrl, 'Buy on explorer') : null, b.burnTxUrl ? E.ext(b.burnTxUrl, 'Burn on explorer') : null],
        ),
      );
    }
  }

  const SETTLE_STATUS = { done: 'paid out', rolled: 'rolled to next week', skipped: 'skipped', failed: 'failed', pending_approval: 'waiting for approval' };

  function renderSettlements(data) {
    const box = E.clear($('settlements'));
    const list = (data && data.settlements) || [];
    if (!list.length) return empty(box, 'No weekly settlements yet.');
    for (const x of list) {
      const profit = E.signedHype(x.profitHype);
      // A rolled or skipped week pays nothing: no split to show.
      const paid = x.status !== 'rolled' && x.status !== 'skipped' && x.status !== 'failed';
      const split = paid
        ? h('dl', { class: 'facts compact' }, E.fact('Buyback and burn', E.hype(x.buybackHype)), E.fact('Running costs', E.hype(x.costsHype)), E.fact('Stays with the agent', E.hype(x.staysHype)), E.isUnknown(x.hwmAfterHype) ? null : E.fact('New high-water mark', E.hype(x.hwmAfterHype)))
        : null;
      const r = row(
        'Week ' + x.week,
        dots(SETTLE_STATUS[x.status] || E.plain(String(x.status).replace(/_/g, ' ')), x.reason ? E.plain(x.reason) : null),
        h('span', { class: profit.cls, text: profit.text }),
        'Wallet value ' + E.hype(x.walletValueHype),
        (x.txs || []).map((t) => E.ext(t.url, (t.label ? t.label.charAt(0).toUpperCase() + t.label.slice(1) : 'Transaction') + ' on explorer')),
      );
      if (split) r.insertBefore(split, r.querySelector('.row-links'));
      box.appendChild(r);
    }
  }

  // ---- refresh loop

  async function refresh(full) {
    const load = (path, render) =>
      E.getJson(path).then(render, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      });
    const jobs = [load('/state.json', renderState), load('/trades.json?limit=40', renderTrades)];
    if (full) {
      jobs.push(load('/signals.json?status=signal&limit=5', renderSignals), load('/decisions.json?limit=25', renderDecisions), load('/burns.json?limit=20', renderBurns), load('/settlements.json?limit=12', renderSettlements));
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected').length;
    E.setUpdated(failed === 0, failed);
  }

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
