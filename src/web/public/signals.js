/*
 * The Signals tab of the terminal (and the old /signals address, which now
 * only sends the visitor to that tab). Signals by default (on-chain pass with
 * a GitHub repo and no builder red flag: no GitHub link, no signal), or every
 * pass, or every scanned launch; both chains or one. One row per launch,
 * numbers first; a row opens for the checks, the holders, the liquidity and
 * the links. The terminal loads it only while the tab is open and refreshes
 * it with the tab. Unknown stays "unknown".
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const root = document.getElementById('sig');

  // The old /signals page: one place for signals now, the terminal's Signals tab.
  if (!root) {
    const old = (location.hash || '').replace(/^#/, '');
    location.replace('/terminal#' + (old === 'all' ? 'scans' : old === 'pass' ? 'passes' : 'signals'));
    return;
  }

  const $ = (sel) => root.querySelector(sel);
  const STATUSES = ['signal', 'pass', 'all'];
  let status = 'signal';
  let chain = 'all';
  let query = '';
  let last = null;
  const open = new Set();

  const isHl = (x) => x && (x.chain === 'hyperevm' || x.chain === 'hypercore');

  function inChain(x) {
    if (chain === 'hyperliquid') return isHl(x);
    if (chain === 'elysium') return !isHl(x);
    return true;
  }

  function countsFor(d) {
    const cc = d && d.chainCounts;
    if (!cc) return (d && d.counts) || null;
    if (chain === 'elysium') return cc.elysium;
    if (chain === 'hyperliquid') return cc.hyperliquid;
    const out = {};
    for (const k of Object.keys(cc.elysium || {})) out[k] = (Number(cc.elysium[k]) || 0) + (Number((cc.hyperliquid || {})[k]) || 0);
    return out;
  }

  function age(sec) {
    if (E.isUnknown(sec)) return E.UNKNOWN;
    const d = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
    if (d < 60) return 'now';
    if (d < 3600) return Math.floor(d / 60) + 'm';
    if (d < 86400) return Math.floor(d / 3600) + 'h';
    return Math.floor(d / 86400) + 'd';
  }

  /** The project's X link: it comes from the token metadata, so the tooltip says so. */
  function xLink(url) {
    const a = E.ext(url, 'X profile');
    if (a) a.setAttribute('title', E.X_TITLE);
    return a;
  }

  function liquidity(n) {
    if (!E.isUnknown(n.liquidityUsd)) return E.usd(n.liquidityUsd);
    if (!E.isUnknown(n.liquidityHype)) return E.hype(n.liquidityHype, 2);
    return E.UNKNOWN;
  }

  /** Where a launch stands, for the lists that are not signals only. */
  function stage(sg) {
    const st = sg.onchain && sg.onchain.status;
    if (sg.isSignal) return null;
    if (st === 'pass') return h('span', { class: 'tag tag-eye', text: 'Passed' });
    if (st === 'refused') return h('span', { class: 'tag tag-bad', title: sg.why ? E.plain(sg.why) : null, text: 'Refused' });
    if (st === 'skip') return h('span', { class: 'tag tag-muted', title: sg.why ? E.plain(sg.why) : null, text: 'Skipped' });
    return null;
  }

  function row(sg) {
    const n = sg.numbers || {};
    const b = sg.builder || {};
    const onchain = sg.onchain || {};
    const score = typeof onchain.score === 'number' ? onchain.score : null;
    const m = E.multiple(n.multiple);
    const key = sg.chain + ':' + sg.token;
    const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
    const name = h(
      'span',
      { class: 's-tok', title: (sg.name ? sg.name + ', ' : '') + sg.token },
      h('b', { text: sg.symbol ? '$' + sg.symbol : sg.name || E.shortHex(sg.token, 6, 4) }),
      isHl(sg) ? h('span', { class: 'chain-tag', title: (sg.chainLabel || 'Hyperliquid') + '. Signal only, the agent does not trade this.', text: sg.chain === 'hypercore' ? 'HL spot' : 'HyperEVM' }) : null,
      stage(sg),
    );
    const bld = b.verdict || onchain.status === 'pass' ? h('span', { class: 'tone-' + E.builderTone(b), title: b.confirmText ? E.plain(b.confirmText) : null, text: E.builderText(b).replace(/^Builder /, '') }) : h('span', { class: 'muted', text: 'not checked' });
    const why = (onchain.reasons || []).slice(0, 5).concat((b.reasons || []).slice(0, 3));
    const listed = b.listStatus === 'removed' || b.listStatus === 'flagged' ? h('p', { class: 'sg-why tone-' + (b.listStatus === 'removed' ? 'bad' : 'warn'), text: E.WARN_SIGN + ' ' + (b.listStatus === 'removed' ? 'Removed from the Builders List' : 'Flagged on the Builders List') + (typeof b.listStatusAt === 'number' ? ' (' + E.when(b.listStatusAt) + ')' : '') + (b.listStatusReason ? ': ' + E.plain(b.listStatusReason) : '') }) : null;
    const d = h(
      'details',
      { class: 'cc s-row' },
      h(
        'summary',
        { class: 'cc-sum s-sum' },
        name,
        h('span', { class: 'num muted', title: E.isUnknown(sg.launchedAt) ? 'Launch time unknown' : 'Launched ' + E.when(sg.launchedAt), text: age(E.isUnknown(sg.launchedAt) ? sg.scannedAt : sg.launchedAt) }),
        h('span', { class: 'num r', title: isHl(sg) ? 'Check score, 0 to 100' : 'On-chain score, 0 to 100', text: score === null ? E.UNKNOWN : String(score) }),
        h('span', { class: 's-bld' }, bld),
        h('span', { class: 'num r', text: E.mcap(n.marketCapNowUsd) || E.UNKNOWN }),
        h('span', { class: 'num r ' + (m ? m.cls : 'muted'), title: E.multipleTitle(n, last && last.liveMarket), text: m ? m.text : E.UNKNOWN }),
      ),
      h(
        'div',
        { class: 'cc-body' },
        h(
          'dl',
          { class: 'facts compact s-facts' },
          E.fact('Chain', sg.chainLabel || (isHl(sg) ? 'Hyperliquid' : 'Elysium (Montra)')),
          E.fact('Holders', E.int(n.holders)),
          E.fact('Top 10 hold', E.pct(n.top10Pct)),
          E.fact('Creator holds', E.pct(n.creatorPct)),
          E.fact('MCap at scan', E.mcap(n.marketCapUsd) || E.UNKNOWN),
          E.fact('Liquidity', liquidity(n)),
          h('div', { class: 'fact' }, h('dt', { text: 'Token' }), h('dd', null, E.short(sg.token, sg.montraUrl, 6, 4), ' ', E.copyButton(sg.token))),
        ),
        listed,
        b.confirmText ? h('p', { class: 'sg-why' + (b.confirmation === 'unconfirmed' ? ' tone-warn' : ''), text: E.plain(b.confirmText) }) : null,
        !sg.isSignal && sg.why && sg.why !== E.UNKNOWN ? h('p', { class: 'sg-why', text: 'On chain: ' + E.plain(sg.why) }) : null,
        why.length ? h('ul', { class: 'pp-reasons' }, why.map((r) => h('li', { text: E.plain(r) }))) : null,
        h(
          'div',
          { class: 'sg-links' },
          E.ext(sg.dexscreenerUrl, 'DexScreener'),
          E.ext(sg.montraUrl, 'Montra'),
          repo ? E.ext(b.githubUrl, 'GitHub ' + repo) : null,
          xLink(sg.xUrl),
          sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null,
          sg.post && sg.post.xUrl ? E.ext(sg.post.xUrl, 'X post') : null,
        ),
      ),
    );
    if (open.has(key)) d.open = true;
    d.addEventListener('toggle', () => (d.open ? open.add(key) : open.delete(key)));
    return d;
  }

  const EMPTY = { signal: 'No signals yet.', pass: 'No pass yet.', all: 'Nothing scanned yet.' };

  function render() {
    const box = E.clear($('#sig-list'));
    const line = E.clear($('#sig-counts'));
    const c = countsFor(last);
    if (c) {
      const part = (n, label, cls) => h('span', { class: 'pc' }, h('b', { class: cls || null, text: E.int(n) }), ' ' + label);
      line.appendChild(part(c.scanned, 'scanned'));
      line.appendChild(part(c.passed, 'passed'));
      line.appendChild(part(c.signals, c.signals === 1 ? 'signal' : 'signals', 'tone-accent'));
    }
    const all = last && last.chainCounts ? (Number(last.chainCounts.elysium && last.chainCounts.elysium.signals) || 0) + (Number(last.chainCounts.hyperliquid && last.chainCounts.hyperliquid.signals) || 0) : null;
    const tn = document.getElementById('tn-signals');
    if (tn && all !== null) tn.textContent = all > 0 ? String(all) : '';
    if (!last) return box.appendChild(h('p', { class: 'p-empty', text: 'Loading' }));
    let list = (last.signals || []).filter(inChain);
    if (query) {
      const q = query.toLowerCase();
      list = list.filter((x) => [x.name, x.symbol, x.token].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
    }
    if (!list.length) return box.appendChild(h('p', { class: 'p-empty', text: query ? 'Nothing matches your search.' : EMPTY[status] }));
    for (const sg of list) box.appendChild(row(sg));
  }

  /** The list of the chosen status, newest launch first (both chains: the filter is on the page). */
  const path = () => '/signals.json?status=' + status + '&limit=100';

  function take(d, want) {
    if (want !== status) return;
    last = d;
    render();
  }

  function press(attr, value) {
    for (const x of root.querySelectorAll('.seg-b[' + attr + ']')) x.setAttribute('aria-pressed', x.getAttribute(attr) === value ? 'true' : 'false');
  }

  /** Picks signals, passes or every scan; the terminal reloads the list. */
  function setStatus(next) {
    const s = STATUSES.includes(next) ? next : 'signal';
    press('data-status', s);
    if (s === status) return false;
    status = s;
    last = null;
    render();
    return true;
  }

  const api = {
    path,
    // A list that arrives after the visitor picked another status is dropped.
    render: (d) => take(d, d && STATUSES.includes(d.status) ? d.status : status),
    setStatus,
    status: () => status,
    onStatus: null,
  };

  for (const b of root.querySelectorAll('.seg-b[data-status]')) {
    b.addEventListener('click', () => {
      if (setStatus(b.getAttribute('data-status')) && api.onStatus) api.onStatus(status);
    });
  }
  for (const b of root.querySelectorAll('.seg-b[data-chain]')) {
    b.addEventListener('click', () => {
      chain = b.getAttribute('data-chain') || 'all';
      press('data-chain', chain);
      render();
    });
  }
  let searchTimer = 0;
  $('#sig-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const v = ev.currentTarget.value;
    searchTimer = setTimeout(() => {
      query = v.trim();
      render();
    }, 120);
  });

  window.ElySignals = api;
})();
