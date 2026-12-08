/*
 * The /signals page: the full list behind the terminal's New column. Signals
 * by default (on-chain pass with a GitHub repo and no builder red flag: no
 * GitHub link, no signal), or every pass, or every scanned launch; both
 * chains or one. One row per launch, numbers first; a row opens for the
 * checks, the holders, the liquidity and the links. Refreshes every 12
 * seconds. Unknown stays "unknown".
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let backoff = 0;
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
    const data = last;
    const box = E.clear($('list'));
    const line = E.clear($('count-line'));
    const c = countsFor(data);
    if (c) {
      const part = (n, label, cls) => h('span', { class: 'pc' }, h('b', { class: cls || null, text: E.int(n) }), ' ' + label);
      line.appendChild(part(c.scanned, 'scanned'));
      line.appendChild(part(c.passed, 'passed'));
      line.appendChild(part(c.signals, c.signals === 1 ? 'signal' : 'signals', 'tone-accent'));
    }
    if (!data) return box.appendChild(h('p', { class: 'p-empty', text: 'Loading' }));
    let list = (data.signals || []).filter(inChain);
    if (query) {
      const q = query.toLowerCase();
      list = list.filter((x) => [x.name, x.symbol, x.token].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
    }
    if (!list.length) return box.appendChild(h('p', { class: 'p-empty', text: query ? 'Nothing matches your search.' : EMPTY[status] }));
    for (const sg of list) box.appendChild(row(sg));
  }

  async function refresh() {
    const want = status;
    const jobs = [E.getJson('/signals.json?status=' + want + '&limit=100').then((d) => {
      if (want !== status) return;
      last = d;
      render();
    })];
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.some((r) => r.reason && r.reason.rateLimited)) backoff = 2;
    E.setUpdated(failed.length === 0, failed.length);
  }

  function press(attr, b) {
    for (const x of document.querySelectorAll('.seg-b[' + attr + ']')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
  }

  function setStatus(next) {
    status = ['signal', 'pass', 'all'].includes(next) ? next : 'signal';
    press('data-status', document.querySelector('.seg-b[data-status="' + status + '"]'));
    last = null;
    render();
    refresh();
  }

  for (const b of document.querySelectorAll('.seg-b[data-status]')) b.addEventListener('click', () => setStatus(b.getAttribute('data-status')));
  for (const b of document.querySelectorAll('.seg-b[data-chain]')) {
    b.addEventListener('click', () => {
      chain = b.getAttribute('data-chain') || 'all';
      press('data-chain', b);
      render();
    });
  }
  let searchTimer = 0;
  $('search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const v = ev.currentTarget.value;
    searchTimer = setTimeout(() => {
      query = v.trim();
      render();
    }, 120);
  });

  // Older links: #all opened the folded list of every scanned launch.
  const hash = (location.hash || '').replace(/^#/, '');
  if (hash === 'all' || hash === 'pass') setStatus(hash);
  else refresh();
  setInterval(() => {
    if (document.hidden) return;
    if (backoff > 0) {
      backoff -= 1;
      return;
    }
    refresh();
  }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
})();
