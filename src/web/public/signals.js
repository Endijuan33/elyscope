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
  /** The chain filter: 'all', 'elysium' (Montra) or 'hyperliquid' (HyperEVM and HyperCore spot, signals only). */
  let chain = 'all';
  let lastSignals = null;
  let lastAll = null;

  const isHl = (x) => x && (x.chain === 'hyperevm' || x.chain === 'hypercore');
  const SIGNAL_ONLY = 'Signal only, the agent does not trade this.';

  function inChain(x) {
    if (chain === 'hyperliquid') return isHl(x);
    if (chain === 'elysium') return !isHl(x);
    return true;
  }

  /** The chain of a row in words: "Elysium (Montra)", "Hyperliquid (HyperEVM)", "Hyperliquid (HyperCore spot)". */
  function chainText(x) {
    return x.chainLabel || (isHl(x) ? 'Hyperliquid' : 'Elysium (Montra)');
  }

  /** The count line of the chosen chain (both chains added up for "all"). */
  function countsFor(d) {
    const cc = d && d.chainCounts;
    if (!cc) return (d && d.counts) || null;
    if (chain === 'elysium') return cc.elysium;
    if (chain === 'hyperliquid') return cc.hyperliquid;
    const out = {};
    for (const k of Object.keys(cc.elysium || {})) out[k] = (Number(cc.elysium[k]) || 0) + (Number((cc.hyperliquid || {})[k]) || 0);
    return out;
  }

  const VERDICT = { ok: 'ok', weak: 'weak', unknown: 'unknown', none: 'no GitHub', red_flag: 'red flag' };

  function builderValue(b) {
    const v = b && b.verdict;
    if (b && b.listStatus === 'removed') return 'removed';
    if (b && b.listStatus === 'flagged') return 'flagged';
    const word = v === 'ok' && b.confirmation === 'unconfirmed' ? 'not confirmed' : VERDICT[v] || 'pending';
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

  /** A clear line when the builder was removed from (or flagged on) the Builders List after this scan. */
  function listWarning(b) {
    if (!b || (b.listStatus !== 'removed' && b.listStatus !== 'flagged')) return null;
    const what = b.listStatus === 'removed' ? 'Removed from the Builders List' : 'Flagged on the Builders List';
    const reason = b.listStatusReason ? ': ' + E.plain(b.listStatusReason) : '';
    const when = typeof b.listStatusAt === 'number' ? ' (' + E.when(b.listStatusAt) + ')' : '';
    const tail = b.listStatus === 'removed' ? '. Not a signal any more.' : '.';
    return h('p', { class: 'card-note ' + (b.listStatus === 'removed' ? 'tone-bad' : 'tone-warn'), role: 'note', text: '\u26a0 ' + what + when + reason + tail });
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
      h('p', { class: 'chain-note' }, chainText(sg), isHl(sg) ? '. ' + SIGNAL_ONLY : null),
      h('div', { class: 'card-addr' }, E.short(sg.token, sg.montraUrl, 8, 6), E.copyButton(sg.token)),
      h(
        'dl',
        { class: 'facts grid' },
        E.fact(isHl(sg) ? 'Check score' : 'On-chain score', typeof onchain.score === 'number' ? String(onchain.score) : E.UNKNOWN),
        E.fact('Builder', builderValue(b), toneCls + ' plain'),
        E.fact('Holders', E.int(n.holders)),
        E.fact('Top 10 hold', E.pct(n.top10Pct)),
        E.fact('Creator holds', E.pct(n.creatorPct)),
        E.fact('MCap at scan', mcap(n.marketCapUsd) || E.UNKNOWN),
        E.fact('MCap now', mcap(n.marketCapNowUsd) || E.UNKNOWN),
        h('div', { class: 'fact' }, h('dt', { text: 'x', title: 'From the lowest call, or from the scan if there was no call' }), h('dd', { class: 'num' }, multipleSpan(n))),
        E.fact('Liquidity', liquidity(n)),
      ),
      listWarning(b),
      b.confirmText ? h('p', { class: 'card-note' + (b.confirmation === 'unconfirmed' ? ' tone-warn' : ''), role: 'note', text: E.plain(b.confirmText) }) : null,
      firstReason && !(b.confirmText && /^not confirmed:/i.test(firstReason)) ? h('p', { class: 'card-note', text: E.plain(firstReason) }) : null,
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
    lastSignals = data;
    if (data && data.liveMarket && !E.isUnknown(data.liveMarket)) live = data.liveMarket;
    const box = E.clear($('list'));
    const list = ((data && data.signals) || []).filter(inChain);
    const line = E.clear($('count-line'));
    const counts = countsFor(data);
    if (counts) {
      line.appendChild(E.countLine(counts, true));
      if (chain === 'hyperliquid') line.appendChild(h('span', { text: ' Hyperliquid tokens are signals only, the agent does not trade them.' }));
      $('all-note').textContent = counts.scanned ? E.int(counts.scanned) : '';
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
    if (sg.isSignal && v === 'ok' && sg.builder.confirmation === 'unconfirmed') return { text: 'Signal, not confirmed by the project', cls: 'tone-warn' };
    if (sg.isSignal) return { text: 'Signal', cls: 'tone-accent' };
    if (st === 'pass') {
      if (sg.builder && sg.builder.listStatus === 'removed') return { text: 'Passed, builder removed since', cls: 'tone-bad' };
      if (v === 'red_flag') return { text: 'Passed, builder red flag', cls: 'tone-bad' };
      if (!v) return { text: 'Passed, builder check pending', cls: 'muted' };
      return { text: 'Passed, no GitHub link', cls: 'muted' };
    }
    if (st === 'refused') return { text: 'Refused', cls: 'tone-bad' };
    if (st === 'skip') return { text: 'Skipped', cls: 'muted' };
    return { text: 'Status unknown', cls: 'muted' };
  }

  function renderAll(data) {
    lastAll = data;
    const box = E.clear($('all-list'));
    const list = ((data && data.signals) || []).filter(inChain);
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
              ', ' + chainText(sg),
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

  for (const b of document.querySelectorAll('.t-tab[data-chain]')) {
    b.addEventListener('click', () => {
      chain = b.getAttribute('data-chain') || 'all';
      for (const x of document.querySelectorAll('.t-tab[data-chain]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      if (lastSignals) render(lastSignals);
      if (lastAll) renderAll(lastAll);
    });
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
