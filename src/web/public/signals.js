/*
 * The /signals page: the latest 100 scanned tokens (passes by default), each
 * with the on-chain score and reasons, the builder score, verdict, reasons
 * and GitHub link, or "no builder evidence". Refreshes every 12 seconds.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  let status = 'pass';
  let backoff = 0;

  function kv(label, value) {
    return h('span', null, h('b', { text: label }), h('span', { class: 'num', text: value }));
  }

  function card(sg) {
    const n = sg.numbers || {};
    const liq = !E.isUnknown(n.liquidityUsd) ? E.usd(n.liquidityUsd) : !E.isUnknown(n.liquidityHype) ? E.hype(n.liquidityHype, 2) : E.UNKNOWN;
    const b = sg.builder || {};
    const copyBtn = h('button', { class: 'copy small', type: 'button', text: 'Copy' });
    copyBtn.addEventListener('click', () => E.copy(sg.token, copyBtn));
    const builderReasons = b.verdict === 'none' ? [] : (b.reasons || []).slice(0, 2);
    const onchainReasons = ((sg.onchain && sg.onchain.reasons) || []).slice(0, 5);
    let builderText = null;
    if (b.verdict === 'none') builderText = 'No GitHub link was found for this project.';
    else if (!b.verdict) builderText = sg.onchain.status === 'pass' ? 'The builder check has not finished yet.' : 'Only tokens that pass on chain get a builder check.';
    return h(
      'article',
      { class: 'item' },
      h('div', { class: 'item-top' }, h('div', { class: 'item-title' }, h('span', { class: 'name', text: E.tokenLabel(sg.name, sg.symbol, sg.token) })), E.time(sg.scannedAt)),
      h('div', { class: 'ca-row' }, h('code', { class: 'ca', text: sg.token }), copyBtn),
      h('div', { class: 'builder-line' }, E.onchainChip(sg.onchain.status, sg.onchain.score), E.builderChip(b)),
      h('div', { class: 'block-label', text: 'Builder' }),
      builderText ? h('div', { class: 'why small', text: builderText }) : null,
      builderReasons.length ? h('ul', { class: 'reasons' }, builderReasons.map((r) => h('li', { text: r }))) : null,
      b.githubUrl ? h('div', { class: 'links' }, E.ext(b.githubUrl, b.githubUrl.replace(/^https:\/\//, ''))) : null,
      onchainReasons.length ? h('div', { class: 'block-label', text: 'On-chain' }) : null,
      onchainReasons.length ? h('ul', { class: 'reasons' }, onchainReasons.map((r) => h('li', { text: r }))) : null,
      h('div', { class: 'kv' }, kv('Holders', E.int(n.holders)), kv('Top 10', E.pct(n.top10Pct)), kv('Creator', E.pct(n.creatorPct)), kv('Liquidity', liq)),
      h(
        'div',
        { class: 'links' },
        E.ext(sg.montraUrl, 'View on Montra'),
        E.ext(sg.dexscreenerUrl, 'View on DexScreener'),
        sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null,
        sg.post && sg.post.xUrl ? E.ext(sg.post.xUrl, 'X post') : null,
      ),
    );
  }

  function render(data) {
    const box = E.clear($('list'));
    const list = (data && data.signals) || [];
    $('list-note').textContent = list.length + (status === 'pass' ? ' latest passes' : ' latest scans');
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: status === 'pass' ? 'No token has passed the on-chain checks yet.' : 'Nothing scanned yet.' }));
      return;
    }
    for (const sg of list) box.appendChild(card(sg));
  }

  async function refresh() {
    const jobs = [
      E.getJson('/signals.json?status=' + status + '&limit=100').then(render),
      E.getJson('/state.json').then(E.renderStatus),
    ];
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.some((r) => r.reason && r.reason.rateLimited)) backoff = 2;
    E.setUpdated(failed.length === 0, failed.length);
  }

  function setTab(next) {
    status = next;
    $('tab-pass').setAttribute('aria-pressed', String(next === 'pass'));
    $('tab-all').setAttribute('aria-pressed', String(next === 'all'));
    refresh();
  }

  $('tab-pass').addEventListener('click', () => setTab('pass'));
  $('tab-all').addEventListener('click', () => setTab('all'));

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
