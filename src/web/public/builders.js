/*
 * The /builders page: the Elysium Builders List in the terminal's panel
 * layout. A table of verified builders (stacked cards on a phone) with search
 * and sort, a friendly empty state, the real criteria, and the latest
 * launches that got a builder check but did not make the list. Unknown
 * stays "unknown". Refreshes every 30 seconds.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let data = null;
  let sort = 'newest';
  let query = '';
  let backoff = 0;

  // Only 'active' exists today: builders are not re-checked after they are listed yet.
  const STATUS = {
    active: { label: 'Active', cls: 'st-good', title: 'Passed every check when it was checked' },
  };

  /** The project's X link, labelled as coming from the token metadata. */
  function xLink(url) {
    const a = E.ext(url, 'X profile');
    if (a) a.setAttribute('title', E.X_TITLE);
    return a;
  }

  function repoName(url) {
    return typeof url === 'string' ? url.replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '') : null;
  }

  function scoreText(v) {
    return typeof v === 'number' ? String(v) : E.UNKNOWN;
  }

  function scoreTone(n) {
    if (typeof n !== 'number') return 'tone-muted';
    if (n >= 80) return 'tone-good';
    if (n >= 60) return 'tone-accent';
    return '';
  }

  function headCount(value, label, cls) {
    return h('div', { class: 'hc' }, h('dt', { text: label }), h('dd', { class: 'num' + (cls ? ' ' + cls : ''), text: value }));
  }

  function renderCounts(c) {
    const box = E.clear($('head-counts'));
    if (!c) return;
    box.appendChild(headCount(E.int(c.buildersVerified), c.buildersVerified === 1 ? 'builder verified' : 'builders verified', 'tone-accent'));
    box.appendChild(headCount(E.int(c.scanned), 'launches scanned'));
    box.appendChild(headCount(E.int(c.signals), c.signals === 1 ? 'signal' : 'signals'));
  }

  // ---- the list

  function td(cls, label, ...children) {
    return h('td', { class: cls, 'data-label': label || null }, ...children);
  }

  /** Market cap now with the multiple since the scan, or unknown. */
  function capNowCell(b) {
    const now = E.mcap(b.marketCapNowUsd);
    if (!now) return h('span', { class: 'muted', title: 'No fresh market cap right now', text: E.UNKNOWN });
    const m = E.multiple(b.multiple);
    const at = E.mcap(b.marketCapUsd);
    return h(
      'div',
      { class: 'b-cap-in' },
      h('span', { title: at ? 'At scan ' + at : 'Market cap at scan unknown', text: now }),
      h('span', { class: 'b-mult ' + (m ? m.cls : 'muted'), title: E.multipleTitle(b, data && data.liveMarket), text: m ? m.text : 'x unknown' }),
    );
  }

  function builderRow(b) {
    const repo = repoName(b.githubUrl);
    const st = STATUS[b.status] || { label: b.status || E.UNKNOWN, cls: 'st-muted', title: null };
    const name = b.name || (b.symbol ? '$' + b.symbol : E.shortHex(b.token, 6, 4));
    return h(
      'tr',
      null,
      td('b-proj', null, h('div', { class: 'tk' }, h('span', { class: 'tk-sym', text: name, title: b.name || null }), b.symbol ? h('span', { class: 'tk-name', text: '$' + b.symbol }) : null)),
      td('b-addr', null, h('span', { class: 'b-addr-in' }, E.short(b.token, b.montraUrl, 6, 4), E.isUnknown(b.token) ? null : E.copyButton(b.token))),
      td(
        'b-gh',
        null,
        h('div', { class: 'b-gh-in' }, repo ? E.ext(b.githubUrl, repo) : h('span', { class: 'muted', text: E.UNKNOWN }), b.xUrl ? xLink(b.xUrl) : null),
      ),
      td('r b-on num ' + scoreTone(b.onchainScore), 'On-chain', scoreText(b.onchainScore)),
      td('r b-bld num ' + scoreTone(b.builderScore), 'Builder', scoreText(b.builderScore)),
      td('r b-now num', 'MCap now', capNowCell(b)),
      td('b-chk', 'Checked', E.time(b.checkedAt)),
      td('b-ev', 'Main evidence', E.isUnknown(b.evidence) ? h('span', { class: 'muted', text: E.UNKNOWN }) : E.plain(b.evidence)),
      td('b-st', null, h('span', { class: 'st ' + st.cls, title: st.title, text: st.label })),
      td('r c-links b-links', null, E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')),
    );
  }

  function matches(b, q) {
    if (!q) return true;
    const hay = [b.name, b.symbol, b.symbol ? '$' + b.symbol : '', b.token, repoName(b.githubUrl), b.evidence].join(' ').toLowerCase();
    return hay.indexOf(q.toLowerCase()) !== -1;
  }

  function num(v) {
    return typeof v === 'number' ? v : -1;
  }

  function sorted(list) {
    const out = list.slice();
    const newest = (a, b) => num(b.checkedAt) - num(a.checkedAt);
    if (sort === 'builder') out.sort((a, b) => num(b.builderScore) - num(a.builderScore) || newest(a, b));
    else if (sort === 'onchain') out.sort((a, b) => num(b.onchainScore) - num(a.onchainScore) || newest(a, b));
    else out.sort(newest);
    return out;
  }

  function renderList() {
    const all = (data && data.builders) || [];
    $('list-loading').classList.add('hidden');
    $('list-count').textContent = all.length ? E.plural(all.length, 'builder') : '';
    $('list-empty').classList.toggle('hidden', all.length > 0);
    $('list-tools').classList.toggle('hidden', all.length === 0);
    $('list-box').classList.toggle('hidden', all.length === 0);
    const body = E.clear($('list'));
    if (!all.length) return;
    const shown = sorted(all.filter((b) => matches(b, query)));
    if (!shown.length) {
      body.appendChild(h('tr', { class: 'none' }, h('td', { colspan: '10', text: 'No builder matches "' + query + '".' })));
      return;
    }
    for (const b of shown) body.appendChild(builderRow(b));
  }

  // ---- recently checked, not listed

  /** A short colored label in front of the reason, only where the reason needs one. */
  function notListedLabel(r) {
    if (r.verdict === 'red_flag') return { text: 'Red flag', cls: 'tone-bad' };
    if (r.verdict === 'weak') return { text: typeof r.builderScore === 'number' ? 'Weak builder, ' + r.builderScore : 'Weak builder', cls: 'tone-warn' };
    return null;
  }

  function capital(t) {
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
  }

  function renderRecent() {
    const box = E.clear($('recent'));
    const list = (data && data.notListed) || [];
    $('recent-count').textContent = list.length ? String(list.length) : '';
    if (!list.length) {
      box.appendChild(h('p', { class: 'p-empty', text: 'No launch has reached the builder check yet.' }));
      return;
    }
    for (const r of list) {
      const label = notListedLabel(r);
      const repo = repoName(r.githubUrl);
      box.appendChild(
        h(
          'div',
          { class: 'li' },
          h(
            'div',
            { class: 'li-main' },
            h('div', { class: 'li-title' }, E.tokenLabel(r.name, r.symbol, r.token)),
            h(
              'div',
              { class: 'li-sub' },
              label ? [h('span', { class: label.cls + ' b-why-label', text: label.text }), ' ', E.plain(r.why) || E.UNKNOWN] : capital(E.plain(r.why)) || E.UNKNOWN,
            ),
          ),
          h('div', { class: 'li-side' }, h('div', { class: 'li-sub' }, E.time(r.checkedAt)), h('div', { class: 'li-sub num', text: 'On-chain ' + scoreText(r.onchainScore) })),
          h('div', { class: 'li-links' }, repo ? E.ext(r.githubUrl, 'GitHub ' + repo) : null, E.ext(r.dexscreenerUrl, 'DexScreener'), E.ext(r.montraUrl, 'Montra')),
        ),
      );
    }
  }

  // ---- refresh loop

  function render(d) {
    data = d;
    renderCounts(d && d.counters);
    renderList();
    renderRecent();
  }

  async function refresh() {
    const load = (path, fn) =>
      E.getJson(path).then(fn, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      });
    const results = await Promise.allSettled([load('/builders.json', render), load('/state.json', E.renderStatus)]);
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed && !data) {
      $('list-loading').textContent = 'The list could not load. Trying again.';
    }
    E.setUpdated(failed === 0, failed);
  }

  for (const b of document.querySelectorAll('[data-sort]')) {
    b.addEventListener('click', () => {
      sort = b.getAttribute('data-sort');
      for (const x of document.querySelectorAll('[data-sort]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      renderList();
    });
  }
  let searchTimer = 0;
  $('list-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const v = ev.currentTarget.value;
    searchTimer = setTimeout(() => {
      query = v.trim();
      renderList();
    }, 120);
  });

  refresh();
  setInterval(() => {
    if (document.hidden) return;
    if (backoff > 0) {
      backoff -= 1;
      return;
    }
    refresh();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
})();
