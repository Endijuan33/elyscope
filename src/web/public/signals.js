/*
 * The /signals page. The main list shows only signals: on-chain passes with
 * a GitHub repo and no builder red flag (owner rule: no GitHub link, no
 * signal). Every other scanned launch is only counted, or listed inside the
 * folded "All scanned launches" section. Refreshes every 12 seconds.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let backoff = 0;

  const VERDICT = { ok: 'ok', weak: 'weak', unknown: 'unknown', none: 'no GitHub', red_flag: 'red flag' };

  function builderValue(b) {
    const v = b && b.verdict;
    const word = VERDICT[v] || 'pending';
    return typeof b.score === 'number' ? word + ', ' + b.score : word;
  }

  const mcap = E.mcap;
  let live = null;

  /** "2.4x" in its tone, or unknown. */
  function multipleSpan(n) {
    const m = E.multiple(n.multiple);
    return h('span', { class: m ? m.cls : 'muted', title: E.multipleTitle(n, live), text: m ? m.text : E.UNKNOWN });
  }

  /** The project's X link: it comes from the token metadata, so the tooltip says so. */
  function xLink(url, text) {
    const a = E.ext(url, text);
    if (a) a.setAttribute('title', E.X_TITLE);
    return a;
  }

  function liquidity(n) {
    if (!E.isUnknown(n.liquidityUsd)) return E.usd(n.liquidityUsd);
    if (!E.isUnknown(n.liquidityHype)) return E.hype(n.liquidityHype, 2);
    return E.UNKNOWN;
  }

  function card(sg) {
    const n = sg.numbers || {};
    const b = sg.builder || {};
    const onchain = sg.onchain || {};
    const toneCls = 'tone-' + E.builderTone(b);
    const firstReason = (b.reasons || [])[0];
    const why = (onchain.reasons || []).slice(0, 5).concat((b.reasons || []).slice(1, 3));
    const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
    return h(
      'article',
      { class: 'card' },
      h('div', { class: 'card-top' }, h('h2', { class: 'card-title', text: E.tokenLabel(sg.name, sg.symbol, sg.token) }), E.time(sg.scannedAt)),
      h('div', { class: 'card-addr' }, E.short(sg.token, sg.montraUrl, 8, 6), E.copyButton(sg.token)),
      h(
        'dl',
        { class: 'facts grid' },
        E.fact('On-chain score', typeof onchain.score === 'number' ? String(onchain.score) : E.UNKNOWN),
        E.fact('Builder', builderValue(b), toneCls + ' plain'),
        E.fact('Holders', E.int(n.holders)),
        E.fact('Top 10 hold', E.pct(n.top10Pct)),
        E.fact('Creator holds', E.pct(n.creatorPct)),
        E.fact('MCap at scan', mcap(n.marketCapUsd) || E.UNKNOWN),
        E.fact('MCap now', mcap(n.marketCapNowUsd) || E.UNKNOWN),
        h('div', { class: 'fact' }, h('dt', { text: 'x', title: 'From the lowest call, or from the scan if there was no call' }), h('dd', { class: 'num' }, multipleSpan(n))),
        E.fact('Liquidity', liquidity(n)),
      ),
      firstReason ? h('p', { class: 'card-note', text: E.plain(firstReason) }) : null,
      why.length ? h('details', { class: 'mini' }, h('summary', { text: 'All checks' }), h('ul', { class: 'reasons' }, why.map((r) => h('li', { text: E.plain(r) })))) : null,
      h(
        'div',
        { class: 'row-links' },
        E.ext(sg.dexscreenerUrl, 'DexScreener'),
        E.ext(sg.montraUrl, 'Montra'),
        repo ? E.ext(b.githubUrl, 'GitHub ' + repo) : null,
        xLink(sg.xUrl, 'X profile'),
        sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null,
        sg.post && sg.post.xUrl ? E.ext(sg.post.xUrl, 'X post') : null,
      ),
    );
  }

  function render(data) {
    if (data && data.liveMarket && !E.isUnknown(data.liveMarket)) live = data.liveMarket;
    const box = E.clear($('list'));
    const list = (data && data.signals) || [];
    const line = E.clear($('count-line'));
    if (data && data.counts) {
      line.appendChild(E.countLine(data.counts, true));
      $('all-note').textContent = data.counts.scanned ? E.int(data.counts.scanned) : '';
    }
    if (!list.length) {
      box.appendChild(h('p', { class: 'empty', text: 'No signals yet. The scanner keeps watching every new launch.' }));
      return;
    }
    for (const sg of list) box.appendChild(card(sg));
  }

  function scanStatus(sg) {
    const st = sg.onchain && sg.onchain.status;
    const v = sg.builder && sg.builder.verdict;
    if (sg.isSignal) return { text: 'Signal', cls: 'tone-accent' };
    if (st === 'pass') {
      if (v === 'red_flag') return { text: 'Passed, builder red flag', cls: 'tone-bad' };
      if (!v) return { text: 'Passed, builder check pending', cls: 'muted' };
      return { text: 'Passed, no GitHub link', cls: 'muted' };
    }
    if (st === 'refused') return { text: 'Refused', cls: 'tone-bad' };
    if (st === 'skip') return { text: 'Skipped', cls: 'muted' };
    return { text: 'Status unknown', cls: 'muted' };
  }

  function renderAll(data) {
    const box = E.clear($('all-list'));
    const list = (data && data.signals) || [];
    if (!list.length) {
      box.appendChild(h('p', { class: 'empty', text: 'Nothing scanned yet.' }));
      return;
    }
    for (const sg of list) {
      const st = scanStatus(sg);
      // The first failed check in plain words, from the server (never the raw scanner reason).
      const reason = !sg.isSignal && sg.why && sg.why !== E.UNKNOWN ? sg.why : null;
      const n = sg.numbers || {};
      const cap = mcap(n.marketCapUsd);
      const capNow = mcap(n.marketCapNowUsd);
      const m = E.multiple(n.multiple);
      const links = [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(sg.builder && sg.builder.githubUrl, 'GitHub'), xLink(sg.xUrl, 'X')].filter(Boolean);
      box.appendChild(
        h(
          'div',
          { class: 'row' },
          h(
            'div',
            { class: 'row-main' },
            h('div', { class: 'row-title', text: E.tokenLabel(sg.name, sg.symbol, sg.token) }),
            h(
              'div',
              { class: 'row-sub' },
              h('span', { class: st.cls, text: st.text }),
              reason ? ': ' + reason : null,
              cap ? ', MCap at scan ' + cap : null,
              capNow ? ', now ' + capNow : null,
              capNow && m ? [' (', h('span', { class: m.cls, text: m.text }), ')'] : null,
              ', ',
              E.time(sg.scannedAt),
            ),
          ),
          links.length ? h('div', { class: 'row-side side-links' }, links) : null,
        ),
      );
    }
  }

  async function refresh() {
    const jobs = [E.getJson('/signals.json?status=signal&limit=100').then(render), E.getJson('/state.json').then(E.renderStatus)];
    if ($('all-box').open) jobs.push(E.getJson('/signals.json?status=all&limit=100').then(renderAll));
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.some((r) => r.reason && r.reason.rateLimited)) backoff = 2;
    E.setUpdated(failed.length === 0, failed.length);
  }

  // The full scan list loads only when someone opens it.
  $('all-box').addEventListener('toggle', () => {
    if ($('all-box').open) E.getJson('/signals.json?status=all&limit=100').then(renderAll, () => E.setUpdated(false, 1));
  });
  if (location.hash === '#all') $('all-box').open = true;

  refresh();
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
