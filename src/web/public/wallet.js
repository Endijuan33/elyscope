/*
 * The /wallet page: the agent wallet's address, its live trades and every
 * buyback and burn. Read-only, refreshes every 15 seconds.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const REFRESH_MS = 15000;
  let backoff = 0;
  let addr = null;

  function dots(...parts) {
    const out = [];
    for (const p of parts) {
      if (p === null || p === undefined || p === false || p === '') continue;
      if (out.length) out.push(h('span', { class: 'dot', 'aria-hidden': 'true', text: ' · ' }));
      out.push(p);
    }
    return out;
  }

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

  function renderState(st) {
    const a = (st && st.agent) || {};
    addr = a.address && !E.isUnknown(a.address) ? a.address : null;
    E.clear($('agent-addr')).appendChild(E.short(a.address, null, 10, 8));
    $('copy-addr').disabled = !addr;
    const ex = $('agent-explorer');
    if (a.explorerUrl) {
      ex.setAttribute('href', a.explorerUrl);
      ex.classList.remove('hidden');
      $('agent-explorer-none').classList.add('hidden');
    }
    const bal = a.balance || {};
    const usd = !E.isUnknown(bal.usd) && bal.usd !== null && bal.usd !== undefined ? ' (' + E.usd(bal.usd) + ')' : '';
    $('agent-balance').textContent = E.isUnknown(bal.hype) ? E.UNKNOWN : E.hype(bal.hype) + usd;
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const list = (data && data.trades) || [];
    $('trades-count').textContent = list.length ? E.plural(list.length, 'trade') : '';
    if (!list.length) return empty(box, 'No trades yet. The agent buys only tokens with a verified real builder on GitHub.');
    for (const t of list) {
      const buy = t.side === 'buy';
      const title = [h('span', { class: 'side ' + (buy ? 'buy' : 'sell'), text: buy ? 'Buy' : 'Sell' }), ' ', E.tokenLabel(t.name, t.symbol, t.token)];
      const at = E.isUnknown(t.sentAt) ? t.at : t.sentAt;
      const cap = E.mcap(t.fillMcapUsd);
      const sub = dots(E.time(at), cap ? 'at ' + cap + ' MCap' : null, t.status === 'failed' ? h('span', { class: 'tone-bad', text: 'failed' }) : null);
      box.appendChild(item(title, sub, E.hype(t.hype), E.fmtDec(t.tokens, 2) + ' tokens', [t.txUrl ? E.ext(t.txUrl, 'Explorer') : null, E.ext(t.dexscreenerUrl, 'DexScreener')]));
    }
  }

  const BURN_STATUS = { done: 'done', simulated: 'test run', failed: 'failed', pending: 'pending' };

  function renderBurns(data) {
    const box = E.clear($('burn-list'));
    const list = (data && data.burns) || [];
    $('burn-total').textContent = list.length ? E.fmtDec(data.totalBurned, 2) + ' $ESCOPE burned' : '';
    if (!list.length) return empty(box, data && data.tokenLaunched === false ? '$ESCOPE is not launched yet, so there is nothing to burn. Every burn will show here with its transaction.' : 'No buyback & burn yet. Every burn will show here with its transaction.');
    for (const b of list) {
      box.appendChild(
        item(
          b.source === 'settlement' ? 'Weekly profit buyback & burn' : 'Fee buyback & burn',
          dots(E.time(b.at), BURN_STATUS[b.status] || E.plain(String(b.status).replace(/_/g, ' '))),
          E.fmtDec(b.tokensBurned, 2) + ' $ESCOPE',
          'for ' + E.hype(b.hypeIn),
          [b.swapTxUrl ? E.ext(b.swapTxUrl, 'Buy on explorer') : null, b.burnTxUrl ? E.ext(b.burnTxUrl, 'Burn on explorer') : null],
        ),
      );
    }
  }

  async function refresh() {
    const jobs = [
      ['/state.json', renderState],
      ['/trades.json?limit=50', renderTrades],
      ['/burns.json?limit=50', renderBurns],
    ].map(([url, fn]) => E.getJson(url).then(fn));
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected').length;
    E.setUpdated(failed === 0, failed);
    backoff = failed ? Math.min(backoff + 1, 4) : 0;
    setTimeout(refresh, REFRESH_MS * (1 + backoff));
  }

  $('copy-addr').addEventListener('click', () => {
    if (addr) E.copy(addr, $('copy-addr'));
  });

  refresh();
})();
