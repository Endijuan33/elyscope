/*
 * The Elyscope home page: hero, live counters, how it works, the latest
 * decisions in plain words, a short Builders List preview (the full list is
 * on /builders), and a small teaser of the live terminal (the agent wallet
 * and its key numbers). The full terminal lives on /terminal. Refreshes
 * every 12 seconds (state each time, the rest every third time).
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let state = null;
  let tick = 0;
  let backoff = 0;
  const PREVIEW = 4;

  function empty(box, text) {
    box.appendChild(h('p', { class: 'empty', text }));
  }

  // ---- state

  function renderWallet(st) {
    const a = st.agent || {};
    const box = E.clear($('agent-addr'));
    box.appendChild(E.short(a.address, null, 6, 4));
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
    // Profit and burns show once they exist, so a fresh agent does not read as dead.
    const pr = st.profit || {};
    if (pr.closed) {
      const pnl = E.signedHype(pr.realizedHype);
      box.appendChild(figure('Profit', pnl.text, E.plural(pr.closed, 'closed trade') + ', ' + pr.wins + ' in profit', pnl.cls));
    }
    const b = st.burned || {};
    if (b.count) box.appendChild(figure('$ESCOPE burned', E.fmtDec(b.tokens, 2), E.plural(b.count, 'burn')));
  }

  function renderState(st) {
    state = st;
    E.renderStatus(st);
    renderWallet(st);
    renderFigures(st);
  }

  // ---- feeds

  /** "$SOUL", or the name, or a short address. */
  function ticker(x) {
    if (x.symbol) return '$' + x.symbol;
    if (x.name) return x.name;
    return E.shortHex(x.token, 6, 4);
  }

  const VERB = { buy: 'bought', sell: 'sold', skip: 'skipped', refused: 'refused' };
  const VERB_TONE = { buy: 'tone-good', sell: 'tone-eye', skip: 'muted', refused: 'tone-bad' };

  function renderActivity(data) {
    const box = E.clear($('activity'));
    const list = (data && data.activity) || [];
    if (!list.length) return empty(box, 'No decisions yet. Elyscope is watching for the next launch.');
    for (const a of list) {
      const link = a.dexscreenerUrl || a.montraUrl;
      const name = link ? E.ext(link, ticker(a)) : h('span', { text: ticker(a) });
      if (name) name.setAttribute('title', a.name || a.token);
      let why = a.why;
      if (a.kind === 'buy') why = a.sizeHype ? E.hype(a.sizeHype) : '';
      box.appendChild(
        h(
          'div',
          { class: 'act' },
          h('div', { class: 'act-text' }, h('span', { class: 'act-name' }, name), ' ', h('span', { class: VERB_TONE[a.kind] || 'muted', text: VERB[a.kind] || a.kind }), why ? ', ' + why : ''),
          E.time(a.at),
        ),
      );
    }
  }

  function renderBuilders(data) {
    const box = E.clear($('builders-list'));
    const list = (data && data.builders) || [];
    if (!list.length) {
      box.appendChild(h('p', { class: 'empty-line', text: 'No builder has passed all checks yet. Elyscope keeps watching.' }));
      return;
    }
    // A short preview: the newest few. The full list, with search and sort, is on /builders.
    for (const b of list.slice(0, PREVIEW)) {
      const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
      const checked = E.isUnknown(b.checkedAt) ? E.UNKNOWN : E.day(b.checkedAt);
      box.appendChild(
        h(
          'article',
          { class: 'card builder' },
          h('div', { class: 'card-top' }, h('h3', { class: 'card-title', text: E.tokenLabel(b.name, b.symbol, b.token) }), h('span', { class: 'status-active', text: b.status })),
          h('div', { class: 'card-addr' }, E.short(b.token, b.montraUrl, 6, 4), E.copyButton(b.token)),
          h('dl', { class: 'facts grid' }, E.fact('On-chain score', String(b.onchainScore)), E.fact('Builder score', String(b.builderScore)), E.fact('Checked', checked, 'plain')),
          E.isUnknown(b.evidence) ? null : h('p', { class: 'card-note', text: E.plain(b.evidence) }),
          h('div', { class: 'row-links' }, repo ? E.ext(b.githubUrl, 'GitHub ' + repo) : null, E.ext(b.xUrl, 'X'), E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')),
        ),
      );
    }
  }

  function renderCounters(data) {
    const c = (data && data.counters) || {};
    $('c-scanned').textContent = E.int(c.scanned);
    $('c-skipped').textContent = E.int(c.skipped);
    $('c-builders').textContent = E.int(c.buildersVerified);
  }

  // ---- refresh loop

  async function refresh(full) {
    const load = (path, render) =>
      E.getJson(path).then(render, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      });
    const jobs = [load('/state.json', renderState)];
    if (full) {
      jobs.push(
        load('/activity.json?limit=10', renderActivity),
        load('/builders.json', (d) => {
          renderCounters(d);
          renderBuilders(d);
        }),
      );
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
