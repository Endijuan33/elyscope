/*
 * The Perps view of the terminal beyond the calls: the perps account (live
 * or simulated, kept apart from the Elysium agent), the record of finished
 * calls, liquidations and whale positions, and the backtest. The calls are
 * columns drawn by terminal.js, which loads the data and calls
 * ElyPerps.render; px, move and sideTag are shared with it.
 * Unknown stays "unknown", never 0.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const U = E.UNKNOWN;
  const known = (v) => !E.isUnknown(v) && !(typeof v === 'number' && !Number.isFinite(v));

  function px(v) {
    if (!known(v)) return U;
    const n = Number(v);
    if (!Number.isFinite(n)) return U;
    const s = n >= 1000 ? n.toFixed(1) : n >= 1 ? n.toPrecision(5) : n.toPrecision(4);
    return '$' + Number(s).toLocaleString('en-US', { maximumFractionDigits: 8 });
  }

  /** "+2.31%" in the call's favour, with its tone. */
  function move(v) {
    if (!known(v)) return { text: U, cls: 'tone-muted' };
    const n = Number(v);
    return { text: (n > 0 ? '+' : '') + n.toFixed(2) + '%', cls: n > 0 ? 'pos' : n < 0 ? 'neg' : '' };
  }

  function money(v) {
    if (!known(v)) return { text: U, cls: 'tone-muted' };
    const n = Number(v);
    return { text: (n > 0 ? '+' : '') + E.usd(n), cls: n > 0 ? 'pos' : n < 0 ? 'neg' : '' };
  }

  function bigUsd(v) {
    if (!known(v)) return U;
    return E.mcap(Number(v)) || U;
  }

  const SIDE = { long: 'Long', short: 'Short' };
  const sideTag = (s) => h('span', { class: 'pp-side pp-' + s, text: SIDE[s] || U });

  function empty(box, text) {
    box.appendChild(h('p', { class: 'p-empty', text }));
  }

  // ---- the perps account

  const EXIT = { stop_loss: 'Stop loss', take_profit: 'Take profit', time: 'Time limit', manual: 'Closed by hand', stop_missed: 'Closed by the watcher' };

  function positionRow(p, open) {
    const res = money(open ? p.resultNowUsd : p.resultUsd);
    const title = [h('span', { class: 'sg-sym', text: p.coin }), ' ', sideTag(p.side), ' ', h('span', { class: 'pill ' + (p.simulated ? 'pill-parked' : 'pill-open'), text: p.simulated ? 'Simulated' : 'Live' })];
    const lines = open
      ? ['Entry ' + px(p.entryPx), 'stop ' + px(p.stopPx), 'take profit ' + px(p.takeProfitPx), 'now ' + px(p.markNow)]
      : ['Entry ' + px(p.entryPx), 'exit ' + px(p.exitPx), EXIT[p.exitReason] || U, 'fees ' + (known(p.feesUsd) ? E.usd(p.feesUsd) : U), 'funding ' + (known(p.fundingUsd) ? E.usd(p.fundingUsd) : U)];
    return h(
      'div',
      { class: 'li' },
      h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, title), h('div', { class: 'li-sub', text: lines.join(' · ') })),
      h(
        'div',
        { class: 'li-side' },
        h('div', { class: 'li-value num ' + res.cls, title: open ? 'What closing now would give after fees (an estimate, funding not included)' : 'After fees and funding', text: res.text }),
        h('div', { class: 'li-sub', text: (open ? 'now, estimate' : E.ago(p.closedAt)) + ' · ' + E.usd(p.marginUsd) + ' at ' + p.leverage + 'x' }),
      ),
    );
  }

  function totals(t, label) {
    if (!t || !t.closed) return E.fact(label, 'no closed position yet');
    const r = money(t.pnlUsd);
    const unk = t.unknown ? ', ' + t.unknown + ' result unknown' : '';
    return h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, h('span', { class: 'num ' + r.cls, text: r.text }), ' over ' + E.plural(t.closed, 'closed position') + ' (' + t.wins + ' won' + unk + ')'));
  }

  function renderAccount(d) {
    const pos = d.positions || {};
    const box = E.clear($('pp-account'));
    const open = pos.open || [];
    const closed = pos.closed || [];
    const sum = h('dl', { class: 'facts compact' }, totals(pos.live, 'Live result'), totals(pos.simulated, 'Simulated result'));
    box.appendChild(sum);
    box.appendChild(h('h3', { class: 'p-mini', text: 'Open positions' }));
    const ol = h('div', { class: 't-list' });
    if (!open.length) empty(ol, 'No open position.');
    for (const p of open) ol.appendChild(positionRow(p, true));
    box.appendChild(ol);
    box.appendChild(h('h3', { class: 'p-mini', text: 'Closed positions' }));
    const cl = h('div', { class: 't-list' });
    if (!closed.length) empty(cl, 'No closed position yet.');
    for (const p of closed.slice(0, 15)) cl.appendChild(positionRow(p, false));
    box.appendChild(cl);
    const svc = d.service || {};
    $('pp-mode').textContent = svc.orders === 'live' ? 'Live orders' : svc.orders === 'simulated' ? 'Simulated orders' : 'Order mode unknown';
    $('pp-mode').setAttribute('title', svc.orders === 'simulated' ? 'No real order is sent. Kept apart from the Elysium agent.' : 'Kept apart from the Elysium agent.');
  }

  // ---- past calls and the record

  function cell(text, cls, label) {
    return h('td', { class: cls || null, 'data-label': label || null, text });
  }

  function movCell(v, label) {
    const m = move(v);
    return cell(m.text, 'r num ' + m.cls, label);
  }

  function renderPast(d) {
    const rec = (d.record || {}).all || {};
    const rb = E.clear($('pp-record'));
    const rate = known(rec.hitRatePct) ? E.pct(rec.hitRatePct) : U;
    const avg = move(rec.avg24hPct);
    rb.appendChild(E.fact('Finished calls', rec.calls ? String(rec.calls) : 'none yet'));
    rb.appendChild(E.fact('Hit +5% within 24 h', rec.calls ? rec.hits + ' of ' + rec.calls + ' (' + rate + ')' : U));
    rb.appendChild(h('div', { class: 'fact' }, h('dt', { text: 'Average move after 24 h' }), h('dd', { class: 'num ' + avg.cls, text: avg.text })));
    for (const side of ['long', 'short']) {
      const s = (d.record || {})[side] || {};
      if (s.calls) rb.appendChild(E.fact(SIDE[side] + ' calls', s.hits + ' of ' + s.calls + ' hit, average ' + move(s.avg24hPct).text));
    }

    const body = E.clear($('pp-past'));
    const list = d.pastCalls || [];
    if (!list.length) {
      body.appendChild(h('tr', { class: 'none' }, h('td', { colspan: '9', text: 'No finished call yet.' })));
      return;
    }
    for (const c of list) {
      const hit = c.hit === true ? 'Hit' : c.hit === false ? 'No' : U;
      body.appendChild(
        h(
          'tr',
          null,
          h('td', { class: 'pp-c-coin' }, h('span', { class: 'tk-sym', text: c.coin }), ' ', sideTag(c.side)),
          cell(E.when(c.entryAt), 'pp-c-when muted', 'Called'),
          cell(px(c.entryPx), 'r num', 'Entry'),
          movCell(c.move1hPct, '+1 h'),
          movCell(c.move4hPct, '+4 h'),
          movCell(c.move24hPct, '+24 h'),
          movCell(c.bestPct, 'Best'),
          movCell(c.worstPct, 'Worst'),
          cell(hit, 'r ' + (c.hit === true ? 'pos' : 'muted'), 'Hit'),
        ),
      );
    }
  }

  // ---- market context

  function bar(value, max, cls) {
    const w = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
    return h('span', { class: 'pp-bar' }, h('span', { class: 'pp-bar-fill pp-w' + Math.min(100, Math.round(w / 5) * 5) + ' ' + cls }));
  }

  function renderMarket(d) {
    const mk = d.market || {};
    const liq = mk.liquidations || {};
    const lb = E.clear($('pp-liqs'));
    const ex = liq.exchanges || [];
    $('pp-liq-src').textContent = ex.length ? ex.join(', ') : '';
    if (!ex.length) empty(lb, 'No complete hour recorded yet.');
    else if (!(liq.byCoin || []).length) empty(lb, 'None on the tracked coins.');
    else {
      const max = Math.max(...liq.byCoin.map((x) => Math.max(x.longsUsd, x.shortsUsd)));
      for (const x of liq.byCoin) {
        lb.appendChild(
          h(
            'div',
            { class: 'pp-liq' },
            h('span', { class: 'pp-liq-coin', text: x.coin }),
            h('span', { class: 'pp-liq-bars' }, h('span', { class: 'pp-liq-l' }, bar(x.longsUsd, max, 'neg'), h('span', { class: 'num', text: bigUsd(x.longsUsd) + ' longs' })), h('span', { class: 'pp-liq-l' }, bar(x.shortsUsd, max, 'pos'), h('span', { class: 'num', text: bigUsd(x.shortsUsd) + ' shorts' }))),
          ),
        );
      }
    }

    const mb = E.clear($('pp-maps'));
    $('pp-tracked').textContent = typeof mk.trackedWallets === 'number' && mk.trackedWallets > 0 ? E.plural(mk.trackedWallets, 'wallet') + ' checked' : '';
    // Only coins with tracked positions liquidating within 25% of the price: an empty strip says nothing.
    const maps = (mk.liquidationMaps || []).filter((m) => (m.bands || []).some((b) => b.usd > 0));
    if (!maps.length) empty(mb, mk.trackedWallets ? 'Nothing liquidates within 25% right now.' : 'Still reading the large accounts.');
    for (const m of maps) {
      const bands = m.bands || [];
      const max = Math.max(1, ...bands.map((b) => b.usd));
      const strip = h('div', { class: 'pp-strip', title: 'USD of tracked positions that liquidate in each 1% step from the price' });
      for (let k = -25; k < 25; k++) {
        const b = bands.find((x) => x.fromPct === k);
        const v = b ? b.usd : 0;
        strip.appendChild(h('span', { class: 'pp-col ' + (k < 0 ? 'neg' : 'pos') + ' pp-h' + Math.min(100, Math.round(((v / max) * 100) / 5) * 5), title: (k < 0 ? k + '% to ' + (k + 1) + '%' : '+' + k + '% to +' + (k + 1) + '%') + ': ' + (bigUsd(v) || '$0') }));
      }
      mb.appendChild(
        h(
          'div',
          { class: 'pp-map' },
          h('div', { class: 'pp-map-top' }, h('span', { class: 'tk-sym', text: m.coin }), h('span', { class: 'muted num', text: px(m.mark) })),
          strip,
          h('div', { class: 'pp-map-axis muted' }, h('span', { text: '-25%' }), h('span', { text: 'price' }), h('span', { text: '+25%' })),
          h('div', { class: 'li-sub', text: (m.belowUsd > 0 ? bigUsd(m.belowUsd) : 'No') + ' longs liquidate within 5% below, ' + (m.aboveUsd > 0 ? bigUsd(m.aboveUsd) : 'no') + ' shorts within 5% above' }),
        ),
      );
    }

    const wb = E.clear($('pp-whales'));
    const near = mk.whalesNearLiquidation || [];
    if (!near.length) empty(wb, 'None within 5% right now.');
    for (const w of near) {
      wb.appendChild(
        h(
          'div',
          { class: 'li' },
          h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, h('span', { class: 'sg-sym', text: w.coin }), ' ', sideTag(w.side)), h('div', { class: 'li-sub mono', text: w.wallet + (w.leverage ? ' · ' + w.leverage + 'x' : '') })),
          h('div', { class: 'li-side' }, h('div', { class: 'li-value num', text: bigUsd(w.ntlUsd) }), h('div', { class: 'li-sub', text: E.pct(w.distancePct) + ' from liquidation at ' + px(w.liqPx) })),
        ),
      );
    }
  }

  // ---- backtest

  function renderBacktest(d) {
    const bt = d.backtest;
    const box = E.clear($('pp-bt'));
    if (!bt) return empty(box, U);
    box.appendChild(
      h('p', { class: 'p-sub', title: 'Hourly prices and funding of the ' + bt.coins + ' largest perps, scored every hour on the 30 largest. Random entries in the same direction hit +5% about ' + Math.round(bt.baseline.long.hitRatePct) + '% of the time (longs) and ' + Math.round(bt.baseline.short.hitRatePct) + '% (shorts).', text: bt.from + ' to ' + bt.to + ', random entries hit +5% ' + Math.round(bt.baseline.long.hitRatePct) + '% (longs), ' + Math.round(bt.baseline.short.hitRatePct) + '% (shorts)' }),
    );
    const t = h('table', { class: 'pp-table' });
    t.appendChild(h('thead', null, h('tr', null, h('th', { text: 'Calls' }), h('th', { class: 'r', text: 'Count' }), h('th', { class: 'r', text: 'Hit +5%' }), h('th', { class: 'r', text: 'Avg 24 h' }), h('th', { text: 'Verdict' }))));
    const tb = h('tbody');
    for (const b of bt.bands) {
      const verdict = b.traded ? 'Posted and traded' : b.posted ? 'Posted, not traded' : 'Off: no edge';
      const m = move(b.avg24hPct);
      tb.appendChild(
        h(
          'tr',
          null,
          h('td', null, sideTag(b.side), ' score ' + b.band),
          cell(String(b.n), 'r num', 'Count'),
          cell(b.hits + ' (' + E.pct((b.hits / b.n) * 100) + ')', 'r num', 'Hit +5%'),
          cell(m.text, 'r num ' + m.cls, 'Avg 24 h'),
          cell(verdict, b.edge ? 'tone-accent' : 'muted', 'Verdict'),
        ),
      );
    }
    t.appendChild(tb);
    box.appendChild(h('div', { class: 'pp-table-box' }, t));
    const r = bt.rules;
    box.appendChild(h('h3', { class: 'p-mini', text: 'Stop ' + r.stopLossPct + '%, take profit ' + r.takeProfitPct + '%, at most ' + r.maxHoldHours + ' h' }));
    const res = h('div', { class: 't-list' });
    for (const x of bt.results) {
      res.appendChild(
        h(
          'div',
          { class: 'li' },
          h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, sideTag(x.side), ' score ' + x.band), h('div', { class: 'li-sub', text: 'Avg result on margin, after fees' })),
          h('div', { class: 'li-side' }, h('div', { class: 'li-sub', text: 'First half: ' + move(x.firstHalf.avgRoePct).text + ' (' + x.firstHalf.n + ' trades)' }), h('div', { class: 'li-sub', text: 'Second half: ' + move(x.secondHalf.avgRoePct).text + ' (' + x.secondHalf.n + ' trades)' })),
        ),
      );
    }
    box.appendChild(res);
  }

  function render(d) {
    if (!d) return;
    renderAccount(d);
    renderPast(d);
    renderMarket(d);
    renderBacktest(d);
  }

  window.ElyPerps = { render, px, move, sideTag };
})();
