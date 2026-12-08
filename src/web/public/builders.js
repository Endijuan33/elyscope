/*
 * The /builders page: the Elysium Builders List. One table of builders
 * (stacked rows on a phone) with search, sort and status filters (Active,
 * Flagged, Removed); each row opens for the token, the main evidence, what
 * its repo contains and its status history. The launches that got a builder
 * check but did not make the list, and the criteria, are folded below. Repo text is untrusted: it is
 * only ever set as text. Unknown stays "unknown". Refreshes every 30 seconds.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let data = null;
  let sort = 'newest';
  let filter = 'all';
  let query = '';
  // Which builders have their repo or history open (kept across the 30 s refresh).
  const open = new Set();
  let backoff = 0;

  // Listed builders are re-checked on a schedule: flagged can clear, removed is final.
  const STATUS = {
    active: { label: 'Active', cls: 'st-good', title: 'Passed every check, and the last re-check found nothing wrong' },
    flagged: { label: 'Flagged', cls: 'st-warn', title: 'A re-check found a warning sign. It goes back to active when the reasons clear. The agent does not buy it.' },
    removed: { label: 'Removed', cls: 'st-bad', title: 'Rug, dump or code pulled. Final. The agent never buys it.' },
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

  /** One line of counts in the page head: listed, active, flagged, removed. */
  function renderCounts(c) {
    const box = E.clear($('head-counts'));
    if (!c) return;
    const part = (n, label, cls) => h('span', { class: 'pc' }, h('b', { class: cls || null, text: E.int(n) }), ' ' + label);
    box.appendChild(part(c.buildersVerified, 'listed', 'tone-accent'));
    if (typeof c.active === 'number') box.appendChild(part(c.active, 'active', 'tone-good'));
    if (typeof c.flagged === 'number' && c.flagged) box.appendChild(part(c.flagged, 'flagged', 'tone-warn'));
    if (typeof c.removed === 'number' && c.removed) box.appendChild(part(c.removed, 'removed', 'tone-bad'));
  }

  // ---- status, history and the repo snapshot

  const WORD = { active: 'Active', flagged: 'Flagged', removed: 'Removed' };

  /** The status pill with its reason and the last re-check. */
  function statusCell(b) {
    const st = STATUS[b.status] || { label: b.status || E.UNKNOWN, cls: 'st-muted', title: null };
    const checked = E.isUnknown(b.lastRecheckedAt) ? 'not re-checked yet' : 're-checked ' + E.ago(b.lastRecheckedAt);
    return h(
      'div',
      { class: 'b-st-in' },
      h('span', { class: 'st ' + st.cls, title: st.title, text: st.label }),
      b.statusReason ? h('span', { class: 'b-st-why', text: E.plain(b.statusReason) }) : null,
      h('span', { class: 'b-st-when', title: E.isUnknown(b.lastRecheckedAt) ? null : E.when(b.lastRecheckedAt), text: checked }),
    );
  }

  function fold(key, label, body) {
    const d = h('details', { class: 'fold inline b-fold' }, h('summary', { text: label }), body);
    if (open.has(key)) d.open = true;
    d.addEventListener('toggle', () => (d.open ? open.add(key) : open.delete(key)));
    return d;
  }

  function historyList(b) {
    const list = b.history || [];
    if (!list.length) return h('p', { class: 'b-note', text: 'No status change since it was listed ' + E.ago(b.listedAt) + '.' });
    return h(
      'ul',
      { class: 'b-hist' },
      list.map((x) =>
        h(
          'li',
          null,
          E.time(x.at),
          ' ',
          h('span', { class: (STATUS[x.to] || {}).cls || 'st-muted', text: (x.from ? (WORD[x.from] || x.from) + ' to ' : '') + (WORD[x.to] || x.to) }),
          x.reason && !E.isUnknown(x.reason) ? ': ' + E.plain(x.reason) : null,
        ),
      ),
    );
  }

  function repoFact(label, value) {
    if (value === null || value === undefined || value === '') return null;
    return h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, value));
  }

  function count(n, one) {
    return typeof n === 'number' ? E.plural(n, one) : null;
  }

  function repoBlock(r) {
    if (!r) return h('p', { class: 'b-note', text: 'No repo snapshot yet. It is read at the next re-check.' });
    const langs = r.languages && r.languages.length ? r.languages.map((l) => l.name + ' ' + l.pct + '%').join(', ') : r.languages ? 'none detected' : null;
    const commits = r.commitsTotal ? r.commitsTotal.n + (r.commitsTotal.exact ? '' : '+') + ' commits' + (typeof r.lastCommitAt === 'number' ? ', last ' + E.ago(r.lastCommitAt) : '') : null;
    const top = r.top && r.top.length ? r.top.map((x) => x.name + (x.dir ? '/' : '')).join('  ') + (r.topMore ? '  and ' + r.topMore + ' more' : '') : null;
    const pop = [count(r.stars, 'star'), count(r.forks, 'fork'), count(r.openIssues, 'open issue')].filter(Boolean).join(', ');
    const rel = r.latestRelease && r.latestRelease.tag ? r.latestRelease.tag + (typeof r.latestRelease.at === 'number' ? ', ' + E.ago(r.latestRelease.at) : '') : 'none';
    return h(
      'div',
      { class: 'b-repo' },
      h(
        'dl',
        { class: 'facts compact' },
        repoFact('Languages', langs),
        repoFact('Commits', commits),
        repoFact('Size', typeof r.sizeKb === 'number' ? (r.sizeKb >= 1024 ? (r.sizeKb / 1024).toFixed(1) + ' MB' : r.sizeKb + ' KB') : null),
        repoFact('Stars, forks, issues', pop || null),
        repoFact('License', r.license || 'none'),
        repoFact('Latest release', rel),
        repoFact('CI', r.ci || 'no runs'),
      ),
      top ? h('p', { class: 'b-repo-top' }, h('span', { class: 'muted', text: 'Top level: ' }), top) : null,
      r.readme ? h('p', { class: 'b-repo-readme' }, h('span', { class: 'muted', text: 'README: ' }), r.readme) : null,
      r.commits && r.commits.length
        ? h(
            'ul',
            { class: 'b-hist' },
            r.commits.map((c) =>
              h('li', null, typeof c.date === 'number' ? E.time(c.date) : E.UNKNOWN, ' ', h('span', { text: c.message || E.UNKNOWN }), c.author ? h('span', { class: 'muted', text: ' by ' + c.author }) : null),
            ),
          )
        : null,
      h('p', { class: 'b-note', text: 'Read from the GitHub API' + (typeof r.at === 'number' ? ' ' + E.ago(r.at) : '') + '. Elyscope only reads the repo, it never runs its code. Repo text is shown as written by its owner.' }),
    );
  }

  /** One fold under each builder: the token, the main evidence, what its repo contains and its status history. */
  function detailRow(b) {
    const n = (b.history || []).length;
    return h(
      'tr',
      { class: 'b-more' },
      h(
        'td',
        { colspan: '7' },
        fold(
          b.token + ':details',
          'Details',
          h(
            'div',
            { class: 'b-more-in' },
            h(
              'dl',
              { class: 'facts compact b-facts' },
              h('div', { class: 'fact' }, h('dt', { text: 'Token' }), h('dd', null, E.short(b.token, b.montraUrl, 6, 4), E.isUnknown(b.token) ? null : [' ', E.copyButton(b.token)])),
              h('div', { class: 'fact' }, h('dt', { text: 'Checked' }), h('dd', null, E.time(b.checkedAt))),
              h('div', { class: 'fact b-ev' }, h('dt', { text: 'Main evidence' }), h('dd', { text: E.isUnknown(b.evidence) ? E.UNKNOWN : E.plain(b.evidence) })),
            ),
            h('div', { class: 'b-fold' }, h('h3', { class: 'p-mini', text: "What's in the repo" }), repoBlock(b.repo)),
            h('div', { class: 'b-fold' }, h('h3', { class: 'p-mini', text: 'Status history' + (n ? ' (' + n + ')' : '') }), historyList(b)),
          ),
        ),
      ),
    );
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
    const name = b.name || (b.symbol ? '$' + b.symbol : E.shortHex(b.token, 6, 4));
    return h(
      'tr',
      null,
      td('b-proj', null, h('div', { class: 'tk' }, h('span', { class: 'tk-sym', text: name, title: b.name || null }), b.symbol ? h('span', { class: 'tk-name', text: '$' + b.symbol }) : null)),
      td(
        'b-gh',
        null,
        h('div', { class: 'b-gh-in' }, repo ? E.ext(b.githubUrl, repo) : h('span', { class: 'muted', text: E.UNKNOWN }), b.xUrl ? xLink(b.xUrl) : null),
      ),
      td('r b-on num ' + scoreTone(b.onchainScore), 'On-chain', scoreText(b.onchainScore)),
      td('r b-bld num ' + scoreTone(b.builderScore), 'Builder', scoreText(b.builderScore)),
      td('r b-now num', 'MCap now', capNowCell(b)),
      td('b-st', null, statusCell(b)),
      td('r c-links b-links', null, E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')),
    );
  }

  function matches(b, q) {
    if (!q) return true;
    const hay = [b.name, b.symbol, b.symbol ? '$' + b.symbol : '', b.token, repoName(b.githubUrl), b.evidence, b.statusReason].join(' ').toLowerCase();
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
    $('list-empty').classList.toggle('hidden', all.length > 0);
    $('list-tools').classList.toggle('hidden', all.length === 0);
    $('list-box').classList.toggle('hidden', all.length === 0);
    const body = E.clear($('list'));
    if (!all.length) return;
    const shown = sorted(all.filter((b) => (filter === 'all' || b.status === filter) && matches(b, query)));
    if (!shown.length) {
      const what = filter === 'all' ? '' : ' ' + (WORD[filter] || filter).toLowerCase();
      body.appendChild(h('tr', { class: 'none' }, h('td', { colspan: '7', text: query ? 'No' + what + ' builder matches "' + query + '".' : 'No' + what + ' builder right now.' })));
      return;
    }
    for (const b of shown) {
      body.appendChild(builderRow(b));
      body.appendChild(detailRow(b));
    }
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
      box.appendChild(h('p', { class: 'p-empty', text: 'None yet.' }));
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
          h('div', { class: 'li-side' }, h('div', { class: 'li-sub' }, E.time(r.checkedAt)), h('div', { class: 'li-sub num', text: 'on-chain ' + scoreText(r.onchainScore) })),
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
  for (const b of document.querySelectorAll('[data-filter]')) {
    b.addEventListener('click', () => {
      filter = b.getAttribute('data-filter');
      for (const x of document.querySelectorAll('[data-filter]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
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
