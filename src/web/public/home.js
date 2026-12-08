/*
 * The Elyscope home page: a short hero, one row of live numbers and the top
 * of the terminal's Running column. Everything else lives in the terminal or
 * the docs. Refreshes every 12 seconds (state each time, the rest every
 * third time). Unknown stays "unknown".
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let tick = 0;
  let backoff = 0;
  const ROWS = 5;

  function age(sec) {
    if (E.isUnknown(sec)) return E.UNKNOWN;
    const d = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
    if (d < 3600) return Math.max(1, Math.floor(d / 60)) + 'm';
    if (d < 86400) return Math.floor(d / 3600) + 'h';
    return Math.floor(d / 86400) + 'd';
  }

  function renderState(st) {
    E.renderStatus(st);
    const bal = (st.agent && st.agent.balance) || {};
    $('c-wallet').textContent = E.isUnknown(bal.usd) ? E.hype(bal.hype, 3) : E.usd(bal.usd);
    $('c-wallet').setAttribute('title', E.hype(bal.hype));
  }

  function renderCounters(data) {
    const c = (data && data.counters) || {};
    $('c-scanned').textContent = E.int(c.scanned);
    $('c-passed').textContent = E.int(c.passed);
    $('c-builders').textContent = E.int(c.buildersVerified);
  }

  /** The top of Running: ticker, age, market cap now and the multiple. A launch that did not pass says so. */
  function renderRunning(data) {
    const box = E.clear($('running'));
    const list = ((data && data.signals) || []).slice(0, ROWS);
    if (!list.length) {
      box.appendChild(h('p', { class: 'p-empty', text: 'Nothing is running right now.' }));
      return;
    }
    for (const sg of list) {
      const n = sg.numbers || {};
      const m = E.multiple(n.multiple);
      const st = sg.onchain && sg.onchain.status;
      const flag = st === 'refused' ? h('span', { class: 'tag tag-bad', text: 'Refused' }) : st === 'skip' ? h('span', { class: 'tag tag-muted', text: 'Skipped' }) : null;
      const name = E.ext(sg.dexscreenerUrl || sg.montraUrl, sg.symbol ? '$' + sg.symbol : sg.name || E.shortHex(sg.token, 6, 4)) || h('span', { text: sg.symbol ? '$' + sg.symbol : E.shortHex(sg.token, 6, 4) });
      name.setAttribute('title', (sg.name || '') + ' ' + sg.token);
      box.appendChild(
        h(
          'div',
          { class: 'li run' },
          h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, name, flag ? [' ', flag] : null), h('div', { class: 'li-sub num', text: age(sg.launchedAt) + ' · ' + (E.mcap(n.marketCapNowUsd) || E.UNKNOWN) })),
          h('div', { class: 'li-side' }, h('div', { class: 'li-value num ' + (m ? m.cls : 'tone-muted'), title: E.multipleTitle(n, data.liveMarket), text: m ? m.text : E.UNKNOWN }), h('div', { class: 'li-sub', text: n.multipleBase === 'call' ? 'since call' : 'since scan' })),
        ),
      );
    }
  }

  async function refresh(full) {
    const load = (path, render) =>
      E.getJson(path).then(render, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      });
    const jobs = [load('/state.json', renderState), load('/signals.json?status=trending&limit=' + ROWS, renderRunning)];
    if (full) jobs.push(load('/builders.json', renderCounters));
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected').length;
    E.setUpdated(failed === 0, failed);
  }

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
