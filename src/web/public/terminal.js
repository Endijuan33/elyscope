/*
 * The Elyscope terminal: live wallet, balance, positions, trades, decisions,
 * signals, burns, settlements and the rules. Refreshes every 12 seconds
 * (state and trades each time, the rest every third time).
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  let state = null;
  let tick = 0;
  let backoff = 0;

  function s(tag, attrs) {
    const el = document.createElementNS(SVG, tag);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, String(attrs[k]));
    return el;
  }

  function stat(label, value, note, cls) {
    return h('div', { class: 'stat' }, h('div', { class: 'label', text: label }), h('div', { class: 'value' + (cls ? ' ' + cls : ''), text: value }), note ? h('div', { class: 'note', text: note }) : null);
  }

  // ---- state

  function renderWallet(st) {
    const a = st.agent || {};
    $('agent-addr').textContent = a.address || E.UNKNOWN;
    const ex = $('agent-explorer');
    if (a.explorerUrl) {
      ex.setAttribute('href', a.explorerUrl);
      ex.classList.remove('hidden');
    } else ex.classList.add('hidden');
    const v = $('verify-link');
    if (a.verifyTradesUrl) {
      v.setAttribute('href', a.verifyTradesUrl);
      v.textContent = a.verifyTradesUrl;
      v.classList.remove('hidden');
    } else v.classList.add('hidden');
    $('copy-addr').disabled = !a.address || a.address === E.UNKNOWN;
  }

  function renderStats(st) {
    const box = E.clear($('stats'));
    const a = st.agent || {};
    const p = st.price || {};
    const balUsd = a.balance && a.balance.usd;
    const priceNote = E.isUnknown(p.hypeUsd)
      ? 'USD price unknown'
      : (E.isUnknown(balUsd) ? 'USD value unknown' : E.usd(balUsd)) + ' at ' + E.usd(p.hypeUsd) + ' per HYPE, price from ' + p.source;
    box.appendChild(stat('Balance on chain', E.hype(a.balance && a.balance.hype), priceNote));
    if (st.status && st.status.dryRun && a.paperBalance) {
      box.appendChild(stat('Paper balance (dry run)', E.hype(a.paperBalance.hype), 'From the dry run journal, not on chain'));
    } else {
      box.appendChild(stat('Wallet value', E.hype(a.walletValue && a.walletValue.hype), 'Balance plus open positions at their sell quote'));
    }
    const lim = st.limits && st.limits !== E.UNKNOWN ? st.limits : null;
    const pos = st.positions || { count: 0 };
    box.appendChild(stat('Open positions', String(pos.count) + (lim ? ' of ' + lim.maxOpenPositions : ''), pos.count ? 'Valued at their sell quote' : 'None open'));
    const pr = st.profit || {};
    const pnl = E.signedHype(pr.realizedHype);
    box.appendChild(stat('Realized profit', pnl.text, pr.closed ? pr.closed + ' closed, ' + pr.wins + ' in profit' : 'No closed trades yet', pnl.cls));
    const c = st.capital || {};
    box.appendChild(stat('Capital in', E.hype(c.inHype), c.events ? E.plural(c.events, 'capital event') + ': the start and fee deposits' : 'No capital recorded yet'));
    box.appendChild(stat('Fees in', E.hype(c.feesInHype), c.feeDeposits ? E.plural(c.feeDeposits, 'fee deposit') + ', counted as capital' : 'No fee deposits yet'));
    const hw = st.hwm || {};
    box.appendChild(stat('High-water mark', hw.hype ? E.hype(hw.hype) : 'none yet', hw.hype ? 'Set by the settlement of week ' + hw.week : 'Set by the first executed settlement'));
    const b = st.burned || {};
    const tokenKnown = st.addresses && st.addresses.token !== E.UNKNOWN;
    box.appendChild(stat('$ESCOPE burned', E.fmtDec(b.tokens, 2), b.count ? E.plural(b.count, 'burn') : tokenKnown ? 'No burns yet' : 'Token not launched yet'));
  }

  function renderChart(st) {
    const box = E.clear($('pnl-chart'));
    const pr = st.profit || {};
    const series = pr.series || [];
    $('pnl-note').textContent = series.length ? 'Closed trades only, in HYPE' : '';
    if (!series.length) {
      box.appendChild(h('div', { class: 'chart-empty', text: 'No closed trades yet. Realized profit and loss shows here after the first exit.' }));
      return;
    }
    // Drawn at the box's own pixel width, so the labels stay readable on a phone.
    const W = Math.max(280, Math.round(box.clientWidth - 24) || 600);
    const H = W < 480 ? 190 : 230;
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

    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': 'Cumulative realized profit and loss in HYPE' });
    for (const p of [top, bottom]) {
      if (p.v !== 0) svg.appendChild(s('line', { class: 'grid', x1: L, x2: W - R, y1: y(p.v), y2: y(p.v) }));
    }
    svg.appendChild(s('line', { class: 'zero', x1: L, x2: W - R, y1: y(0), y2: y(0) }));
    let d = 'M' + x(pts[0].t).toFixed(1) + ' ' + y(pts[0].v).toFixed(1);
    for (let i = 1; i < pts.length; i++) d += ' H' + x(pts[i].t).toFixed(1) + ' V' + y(pts[i].v).toFixed(1);
    const area = d + ' V' + y(0).toFixed(1) + ' H' + x(pts[0].t).toFixed(1) + ' Z';
    svg.appendChild(s('path', { class: 'area ' + tone, d: area }));
    svg.appendChild(s('path', { class: 'line ' + tone, d }));
    for (let i = 1; i < pts.length - 1; i++) {
      const dot = s('circle', { class: 'dot ' + (pts[i].v - pts[i - 1].v >= 0 ? 'pos' : 'neg'), cx: x(pts[i].t), cy: y(pts[i].v), r: 3.2 });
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

  function renderPositions(st) {
    const box = E.clear($('positions'));
    const open = (st.positions && st.positions.open) || [];
    $('pos-note').textContent = st.status && st.status.dryRun ? 'Dry run positions' : '';
    if (!open.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No open positions.' }));
      return;
    }
    for (const p of open) {
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h('div', { class: 'item-top' }, h('div', { class: 'item-title' }, h('span', { class: 'name', text: E.tokenLabel(p.name, p.symbol, p.token) }), E.onchainChip('pass', p.onchainScore)), E.time(p.openedAt)),
          h(
            'div',
            { class: 'kv' },
            h('span', null, h('b', { text: 'Cost' }), h('span', { class: 'num', text: E.hype(p.costHype) })),
            h('span', null, h('b', { text: 'Value now' }), h('span', { class: 'num', text: E.hype(p.valueHype) })),
            h('span', null, h('b', { text: 'Tokens left' }), h('span', { class: 'num', text: E.fmtDec(p.tokensLeft, 2) })),
          ),
          E.builderLine(p.builder),
          h('div', { class: 'links' }, E.ext(p.montraUrl, 'Montra'), E.ext(p.dexscreenerUrl, 'DexScreener')),
        ),
      );
    }
  }

  function renderRules(st) {
    const box = E.clear($('rules'));
    const l = st.limits;
    const n = (v) => h('span', { class: 'num', text: String(v) });
    const li = (...parts) => box.appendChild(h('li', null, ...parts));
    if (!l || l === E.UNKNOWN) {
      li('The risk limits could not be read right now.');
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
    li('Only tokens that passed every on-chain check with a score of at least ', n(l.minOnchainScore), ', and only after the GitHub builder check is stored. On-chain first, then GitHub, then the buy decision.');
    li(
      'A builder red flag never buys. No GitHub evidence means no buy',
      l.buyWithoutGithub ? h('span', null, ', except that it is switched on now with at most ', n(l.noGithubSizePct + '%'), ' of the normal size') : '',
      '. A weak builder result buys at ',
      n(l.weakBuilderSizePct + '%'),
      ' of the normal size.',
    );
    li('The call is posted before the buy, never after.');
    li('At most ', n('$' + l.maxTradeUsd), ' per trade, ', n(l.maxOpenPositions), ' open positions and ', n(l.maxTradesPerDay), ' trades a day.');
    li('After a realized loss of ', n('$' + Math.abs(l.dailyLossStopUsd)), ' in one day, no new trades that day. A drawdown of ', n(Math.abs(l.totalDrawdownStopPct) + '%'), ' of capital trips the kill switch.');
    li('Keeps ', n(l.gasReserveHype + ' HYPE'), ' for gas. Slippage is capped at ', n(l.slippageBps / 100 + '%'), '.');
    li(
      'Exits: stop loss at ',
      n(l.exits.stopLossPct + '%'),
      ', a trailing stop of ',
      n(l.exits.trailingStopPct + '%'),
      tp ? ', take profit ' + tp : '',
      ', a liquidity break at ',
      n(l.exits.liquidityBreakPct + '%'),
      ' and a time stop after ',
      n(l.exits.timeStopHours + ' h'),
      '.',
    );
    li('Token fees are split at launch, permanently: 50% to the buyback wallet, which buys $ESCOPE back and burns it, and 50% to the agent wallet as trading capital. No dev share.');
    li(
      'Profit settles once a week, ',
      n(sched(l.settlement.schedule)),
      tz ? ' (' + tz + ' time)' : '',
      '. Fees in and the starting ',
      n('$' + l.startingUsd),
      ' are capital, never profit. Only closed trades count, and only profit above the high-water mark.',
    );
    li(
      'The weekly profit splits ',
      n(l.settlement.buybackPct + '%'),
      ' buyback and burn, ',
      n(l.settlement.staysPct + '%'),
      ' stays in the agent wallet and ',
      n(l.settlement.costsPct + '%'),
      ' pays running costs. A losing week means no buyback, and under ',
      n('$' + l.settlement.minProfitUsd),
      ' of profit rolls to the next week.',
    );
  }

  function renderState(st) {
    state = st;
    E.renderStatus(st);
    renderWallet(st);
    renderStats(st);
    renderChart(st);
    renderPositions(st);
    renderRules(st);
  }

  // ---- feeds

  function callLinks(call) {
    if (!call) return null;
    const parts = [];
    if (call.telegramUrl) parts.push(E.ext(call.telegramUrl, 'Call on Telegram'));
    if (call.xUrl) parts.push(E.ext(call.xUrl, 'Call on X'));
    if (!parts.length) parts.push(h('span', { class: 'sub', text: call.mode === 'dry_run' ? 'Call printed (dry run) ' + E.ago(call.at) : 'Call posted ' + E.ago(call.at) }));
    return parts;
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const list = (data && data.trades) || [];
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No trades yet.' }));
      return;
    }
    for (const t of list) {
      const price = E.isUnknown(t.priceHype) ? E.UNKNOWN : E.fmtDec(t.priceHype, 12) + ' HYPE';
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h(
            'div',
            { class: 'item-top' },
            h('div', { class: 'item-title' }, h('span', { class: 'chip ' + t.side, text: t.side }), h('span', { class: 'name', text: E.tokenLabel(t.name, t.symbol, t.token) }), E.modeChip(t.mode), t.status === 'failed' ? h('span', { class: 'chip refused', text: 'failed' }) : null),
            E.time(t.at),
          ),
          h(
            'div',
            { class: 'kv' },
            h('span', null, h('b', { text: t.side === 'buy' ? 'Paid' : 'Received' }), h('span', { class: 'num', text: E.hype(t.hype) })),
            h('span', null, h('b', { text: 'Tokens' }), h('span', { class: 'num', text: E.fmtDec(t.tokens, 2) })),
            h('span', null, h('b', { text: 'Price per token' }), h('span', { class: 'num', text: price })),
            E.isUnknown(t.usdPerHype) ? null : h('span', null, h('b', { text: 'HYPE price' }), h('span', { class: 'num', text: E.usd(t.usdPerHype) })),
          ),
          t.reason ? h('div', { class: 'builder-line' }, h('span', { class: 'why', text: t.reason })) : null,
          E.builderLine(t.builder),
          h('div', { class: 'links' }, t.txUrl ? E.ext(t.txUrl, 'Transaction ' + E.shortHex(t.txHash, 8, 6)) : h('span', { class: 'sub', text: t.mode === 'dry_run' ? 'Simulated, no transaction' : 'No transaction hash' }), callLinks(t.call), E.ext(t.montraUrl, 'Montra'), E.ext(t.dexscreenerUrl, 'DexScreener')),
        ),
      );
    }
  }

  function renderDecisions(data) {
    const box = E.clear($('decisions'));
    const list = (data && data.decisions) || [];
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No decisions yet.' }));
      return;
    }
    for (const d of list) {
      const cls = d.action === 'buy' ? 'buy' : d.action === 'sell' ? 'sell' : d.action === 'refused' ? 'refused' : 'neutral';
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h(
            'div',
            { class: 'item-top' },
            h('div', { class: 'item-title' }, h('span', { class: 'chip ' + cls, text: d.action }), h('span', { class: 'name', text: d.token ? E.tokenLabel(d.name, d.symbol, d.token) : 'agent' }), h('span', { class: 'chip neutral', text: d.stage }), E.modeChip(d.mode)),
            E.time(d.at),
          ),
          h('div', { class: 'builder-line' }, h('span', { class: 'why', text: d.reason })),
          d.token
            ? h(
                'div',
                { class: 'kv' },
                h('span', null, h('b', { text: 'On-chain score' }), h('span', { class: 'num', text: String(d.onchainScore) })),
                d.sizeHype ? h('span', null, h('b', { text: 'Size' }), h('span', { class: 'num', text: E.hype(d.sizeHype) })) : null,
              )
            : null,
          d.token ? E.builderLine(d.builder) : null,
        ),
      );
    }
  }

  function renderSignals(data) {
    const box = E.clear($('signals'));
    const list = (data && data.signals) || [];
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No signals yet.' }));
      return;
    }
    for (const sg of list) {
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h('div', { class: 'item-top' }, h('div', { class: 'item-title' }, h('span', { class: 'name', text: E.tokenLabel(sg.name, sg.symbol, sg.token) }), E.onchainChip(sg.onchain.status, sg.onchain.score)), E.time(sg.scannedAt)),
          E.builderLine(sg.builder),
          h('div', { class: 'links' }, E.ext(sg.montraUrl, 'Montra'), E.ext(sg.dexscreenerUrl, 'DexScreener'), sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null),
        ),
      );
    }
  }

  function renderBurns(data) {
    const box = E.clear($('burns'));
    const list = (data && data.burns) || [];
    $('burn-note').textContent = data ? 'Total burned: ' + E.fmtDec(data.totalBurned, 2) + ' $ESCOPE' : '';
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No buyback runs yet.' }));
      return;
    }
    for (const b of list) {
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h('div', { class: 'item-top' }, h('div', { class: 'item-title' }, h('span', { class: 'name', text: b.source === 'settlement' ? 'Settlement buyback' : 'Fee buyback' }), h('span', { class: 'chip neutral', text: b.status }), E.modeChip(b.mode)), E.time(b.at)),
          h(
            'div',
            { class: 'kv' },
            h('span', null, h('b', { text: 'Spent' }), h('span', { class: 'num', text: E.hype(b.hypeIn) })),
            h('span', null, h('b', { text: 'Burned' }), h('span', { class: 'num', text: E.fmtDec(b.tokensBurned, 2) + ' $ESCOPE' })),
          ),
          b.note ? h('div', { class: 'builder-line' }, h('span', { class: 'why', text: b.note })) : null,
          h('div', { class: 'links' }, b.swapTxUrl ? E.ext(b.swapTxUrl, 'Swap ' + E.shortHex(b.swapTx, 8, 6)) : null, b.burnTxUrl ? E.ext(b.burnTxUrl, 'Burn ' + E.shortHex(b.burnTx, 8, 6)) : null),
        ),
      );
    }
  }

  function renderSettlements(data) {
    const box = E.clear($('settlements'));
    const list = (data && data.settlements) || [];
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: 'No settlements yet.' }));
      return;
    }
    const kv = (label, value, cls) => h('span', null, h('b', { text: label }), h('span', { class: 'num' + (cls ? ' ' + cls : ''), text: value }));
    for (const x of list) {
      const profit = E.signedHype(x.profitHype);
      // A rolled or skipped week pays nothing: no split to show.
      const paid = x.status !== 'rolled' && x.status !== 'skipped' && x.status !== 'failed';
      box.appendChild(
        h(
          'div',
          { class: 'item' },
          h('div', { class: 'item-top' }, h('div', { class: 'item-title' }, h('span', { class: 'name', text: 'Week ' + x.week }), h('span', { class: 'chip neutral', text: x.status }), E.modeChip(x.mode)), E.time(x.at)),
          h(
            'div',
            { class: 'kv' },
            kv('Wallet value', E.hype(x.walletValueHype)),
            kv('Capital in', E.hype(x.capitalInHype)),
            kv('Profit above the mark', profit.text, profit.cls),
            paid ? kv('Buyback and burn', E.hype(x.buybackHype)) : null,
            paid ? kv('Running costs', E.hype(x.costsHype)) : null,
            paid ? kv('Stays', E.hype(x.staysHype)) : null,
            !E.isUnknown(x.hwmAfterHype) ? kv('High-water mark', E.hype(x.hwmAfterHype)) : null,
          ),
          x.reason ? h('div', { class: 'builder-line' }, h('span', { class: 'why', text: x.reason })) : null,
          x.txs && x.txs.length ? h('div', { class: 'links' }, x.txs.map((t) => E.ext(t.url, (t.label || 'transaction') + ' ' + E.shortHex(t.hash, 8, 6)))) : null,
        ),
      );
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
      jobs.push(load('/decisions.json?limit=25', renderDecisions), load('/signals.json?limit=6', renderSignals), load('/burns.json?limit=20', renderBurns), load('/settlements.json?limit=12', renderSettlements));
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
