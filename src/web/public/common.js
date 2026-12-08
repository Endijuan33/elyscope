/*
 * Elyscope page helpers, shared by the terminal, builders and signals pages.
 * No framework, no inline code (the CSP forbids it). Data from the server is
 * only ever set as text, never as HTML. Links are https or same-site only.
 */
'use strict';

(function () {
  const UNKNOWN = 'unknown';
  const WARN = String.fromCodePoint(0x26a0);

  /**
   * A link target that is safe to render: https, or a path on this site. A same-site path must
   * start with one "/" followed by a plain path character: browsers read a slash followed by a backslash or a tab
   * like "//" (another site), so backslashes, whitespace and control characters are refused
   * anywhere in it.
   */
  function safeHref(u) {
    if (typeof u !== 'string') return null;
    if (/^\/(?![\/\\])[^\s\\"'<>\u0000-\u001f\u007f]*$/.test(u)) return u;
    return /^https:\/\/[^\s\\"'<>\u0000-\u001f\u007f]+$/.test(u) ? u : null;
  }

  function append(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) {
      c.forEach((x) => append(el, x));
      return;
    }
    if (typeof c === 'string' || typeof c === 'number') el.appendChild(document.createTextNode(String(c)));
    else el.appendChild(c);
  }

  /** h('a', { class, text, href, ...attrs }, ...children) */
  function h(tag, props) {
    const el = document.createElement(tag);
    if (props) {
      for (const k of Object.keys(props)) {
        const v = props[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = String(v);
        else if (k === 'href') {
          const safe = safeHref(v);
          if (safe) el.setAttribute('href', safe);
        } else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (let i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function ext(href, text) {
    if (!safeHref(href)) return null;
    return h('a', { href, text, target: '_blank', rel: 'noopener noreferrer' });
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  // ---- numbers (strings in, strings out; never through floats for amounts)

  function isUnknown(v) {
    return v === null || v === undefined || v === UNKNOWN;
  }

  /** Decimal string -> "1,234.5678"; small values keep 3 significant digits. */
  function fmtDec(v, maxFrac) {
    if (isUnknown(v)) return UNKNOWN;
    const mf = maxFrac === undefined ? 4 : maxFrac;
    let s = typeof v === 'number' ? (Number.isFinite(v) ? (Math.abs(v) >= 1 ? v.toFixed(mf) : Number(v.toPrecision(3)).toFixed(18)) : '') : String(v).trim();
    const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) return UNKNOWN;
    const int = m[2].replace(/^0+(?=\d)/, '');
    let frac = m[3] || '';
    if (int === '0' && frac) {
      const lead = /^0*/.exec(frac)[0].length;
      frac = frac.slice(0, Math.max(mf, lead + 3));
    } else frac = frac.slice(0, mf);
    frac = frac.replace(/0+$/, '');
    const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    s = frac ? grouped + '.' + frac : grouped;
    return m[1] && /[1-9]/.test(s) ? '-' + s : s;
  }

  function hype(v, maxFrac) {
    const f = fmtDec(v, maxFrac === undefined ? 4 : maxFrac);
    return f === UNKNOWN ? UNKNOWN : f + ' HYPE';
  }

  function signedHype(v) {
    const f = fmtDec(v, 4);
    if (f === UNKNOWN) return { text: UNKNOWN, cls: '' };
    if (f.charAt(0) === '-') return { text: f + ' HYPE', cls: 'neg' };
    if (/[1-9]/.test(f)) return { text: '+' + f + ' HYPE', cls: 'pos' };
    return { text: f + ' HYPE', cls: '' };
  }

  function sign(v) {
    const f = fmtDec(v, 18);
    if (f === UNKNOWN) return 0;
    if (f.charAt(0) === '-') return -1;
    return /[1-9]/.test(f) ? 1 : 0;
  }

  function usd(v) {
    if (isUnknown(v)) return UNKNOWN;
    const n = Number(v);
    if (!Number.isFinite(n)) return UNKNOWN;
    const abs = Math.abs(n);
    const body = abs >= 1 ? abs.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : abs === 0 ? '0.00' : fmtDec(abs, 2);
    return (n < 0 ? '-' : '') + '$' + body;
  }

  function pct(v) {
    if (isUnknown(v)) return UNKNOWN;
    const n = Number(v);
    if (!Number.isFinite(n)) return UNKNOWN;
    return n.toFixed(1).replace(/\.0$/, '') + '%';
  }

  function int(v) {
    if (isUnknown(v)) return UNKNOWN;
    const n = Number(v);
    return Number.isFinite(n) ? String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : UNKNOWN;
  }

  /** Compact market cap: $9.7k, $1.2M. Null when unknown. */
  function mcap(v) {
    if (isUnknown(v) || typeof v !== 'number' || !isFinite(v) || v < 0) return null;
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return '$' + Math.round(v);
  }

  /**
   * A multiple like "2.4x" with its tone: green above 1, red below 1, muted
   * within 5% of 1. Null when unknown.
   */
  function multiple(m) {
    if (isUnknown(m) || typeof m !== 'number' || !isFinite(m) || m <= 0) return null;
    let text;
    if (m >= 100) text = String(Math.round(m)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    else if (m >= 1) text = m.toFixed(1);
    else if (m >= 0.01) text = m.toFixed(2);
    else text = 'under 0.01';
    const cls = m >= 1.05 ? 'tone-good' : m <= 0.95 ? 'tone-bad' : 'tone-muted';
    return { text: text + 'x', cls };
  }

  /**
   * The tooltip of a multiple: what it is measured from (the lowest call, else
   * the scan when there was no call), and the highest seen since the cache started.
   */
  function multipleTitle(n, live) {
    const x = n || {};
    let what;
    if (x.multipleBase === 'call') what = 'Market cap now over the lowest market cap at an Elyscope call' + (mcap(x.callMarketCapUsd) ? ' (' + mcap(x.callMarketCapUsd) + ').' : '.');
    else if (x.multipleBase === 'scan') what = 'No call for this token: market cap now over the market cap when Elyscope scanned it' + (mcap(x.marketCapUsd) ? ' (' + mcap(x.marketCapUsd) + ').' : '.');
    else what = 'From the lowest call, or from the scan if there was no call. Not known for this token.';
    const parts = [what];
    const peak = multiple(x.peakMultiple);
    if (peak) parts.push('Highest seen' + (live && !isUnknown(live) && !isUnknown(live.since) ? ' since ' + when(live.since) : '') + ': ' + peak.text + '.');
    return parts.join(' ');
  }

  function shortHex(x, head, tail) {
    const a = head || 6;
    const b = tail || 4;
    return typeof x === 'string' && x.length > a + b + 2 ? x.slice(0, a) + '\u2026' + x.slice(-b) : String(x || UNKNOWN);
  }

  function ago(sec) {
    if (isUnknown(sec)) return UNKNOWN;
    const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
    if (s < 45) return 'just now';
    if (s < 5400) return Math.max(1, Math.round(s / 60)) + ' min ago';
    if (s < 172800) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  }

  // The page is in English: dates and times too, whatever the browser's locale.
  const LOCALE = 'en-GB';

  function when(sec) {
    if (isUnknown(sec)) return UNKNOWN;
    return new Date(Number(sec) * 1000).toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function day(sec) {
    return new Date(Number(sec) * 1000).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' });
  }

  /** "1 burn", "3 burns". */
  function plural(n, one, many) {
    return n + ' ' + (n === 1 ? one : many || one + 's');
  }

  /** Clock time with seconds, "13:27:14", in the visitor's time zone. */
  function clock(sec) {
    if (isUnknown(sec)) return UNKNOWN;
    return new Date(Number(sec) * 1000).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function time(sec) {
    return h('time', { class: 'when', datetime: isUnknown(sec) ? null : new Date(Number(sec) * 1000).toISOString(), title: when(sec), text: ago(sec) });
  }

  function tokenLabel(name, symbol, token) {
    if (name && symbol && name !== symbol) return name + ' ($' + symbol + ')';
    if (symbol) return '$' + symbol;
    if (name) return name;
    return shortHex(token);
  }

  // ---- plain words for visitors

  /** Internal journal words turned into plain ones (stored text is shown as text only). */
  function plain(t) {
    if (isUnknown(t)) return '';
    return String(t)
      .replace(/\bbuyWithoutGithub is off\b/g, 'buying without GitHub is off')
      .replace(/\bbuyWithoutGithub is on\b/g, 'buying without GitHub is on')
      .replace(/\bbuyWithoutGithub\b/g, 'buying without GitHub')
      .replace(/\bbuilder (verdict )?none( stored)?\b/g, 'no builder evidence')
      .replace(/\bbuilder (verdict )?red_flag\b/g, 'builder red flag')
      .replace(/\bred_flag\b/g, 'red flag')
      .replace(/\bdry[_ ]run\b/gi, 'test mode')
      .replace(/\bonchain\b/g, 'on-chain')
      .replace(/\bnot in the Montra API yet\b/g, 'not listed on Montra yet');
  }

  const ACTIONS = { buy: 'Bought', sell: 'Sold', skip: 'Skipped', refused: 'Refused', hold: 'Checked', exit: 'Exited' };
  function actionLabel(a) {
    return ACTIONS[a] || (a ? String(a).charAt(0).toUpperCase() + String(a).slice(1) : UNKNOWN);
  }

  /** Builder check in a few words: "Builder ok, 72", "No GitHub", "Builder red flag". */
  function builderText(b) {
    const v = b && b.verdict;
    // The Builders List status (re-checked every few hours) wins over the verdict from scan time.
    if (b && b.listStatus === 'removed') return WARN + ' Builder removed';
    if (b && b.listStatus === 'flagged') return WARN + ' Builder flagged';
    const score = b && typeof b.score === 'number' ? ', ' + b.score : '';
    if (v === 'none') return 'No GitHub';
    if (v === 'red_flag') return WARN + ' Builder red flag' + score;
    if (v === 'unknown') return 'Builder unknown';
    // An ok repo the project has not confirmed (neither the repo nor its website names the token): never a plain ok.
    if (v === 'ok' && b.confirmation === 'unconfirmed') return WARN + ' Builder not confirmed' + score;
    if (v === 'ok' || v === 'weak') return 'Builder ' + v + score;
    return 'Builder check pending';
  }

  function builderTone(b) {
    const v = b && b.verdict;
    if (b && b.listStatus === 'removed') return 'bad';
    if (b && b.listStatus === 'flagged') return 'warn';
    if (v === 'ok' && b.confirmation === 'unconfirmed') return 'warn';
    return v === 'ok' ? 'good' : v === 'weak' ? 'warn' : v === 'red_flag' ? 'bad' : 'muted';
  }

  /** A short address or hash, full value in the title and the link. */
  function short(full, url, head, tail) {
    if (isUnknown(full)) return h('span', { class: 'muted', text: UNKNOWN });
    const text = shortHex(full, head || 6, tail || 4);
    const a = url ? ext(url, text) : h('span', { text });
    if (a) {
      a.setAttribute('title', full);
      a.classList.add('mono');
    }
    return a;
  }

  function copyButton(text, label) {
    const b = h('button', { class: 'copy', type: 'button', text: label || 'Copy', 'aria-label': 'Copy ' + text });
    b.addEventListener('click', () => copy(text, b));
    return b;
  }

  /** "label value" pair for the small fact lists. */
  function fact(label, value, cls) {
    return h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', { class: 'num' + (cls ? ' ' + cls : ''), text: value }));
  }

  /**
   * The one line that sums up every scanned launch, so refused, skipped and
   * no-GitHub launches are counted here instead of mixed into the signal list.
   */
  function countLine(c, detailed) {
    const n = (v) => (typeof v === 'number' ? v : 0);
    const parts = [int(n(c.scanned)) + (n(c.scanned) === 1 ? ' launch' : ' launches') + ' scanned so far. ' + int(n(c.passed)) + ' passed the on-chain checks, ' + int(n(c.signals)) + (n(c.signals) === 1 ? ' is a signal' : ' are signals') + '.'];
    if (detailed) {
      const rest = [];
      if (n(c.noGithub)) rest.push(int(n(c.noGithub)) + ' without a GitHub link');
      if (n(c.redFlag)) rest.push(int(n(c.redFlag)) + ' with a builder red flag');
      if (n(c.pending)) rest.push(int(n(c.pending)) + ' waiting for the builder check');
      if (n(c.refused)) rest.push(int(n(c.refused)) + ' refused on chain');
      if (n(c.skipped)) rest.push(int(n(c.skipped)) + ' skipped');
      if (rest.length) parts.push(' Not signals: ' + rest.join(', ') + '.');
    }
    return h('span', { text: parts.join('') });
  }

  // ---- the agent's rules, from /state.json limits (so the page says what the code does)

  /** "$10", "$7.50": a whole USD amount without cents, else with two decimals. */
  function dollars(v) {
    const n = Number(v);
    return Number.isFinite(n) ? '$' + (Number.isInteger(n) ? String(n) : n.toFixed(2)) : UNKNOWN;
  }

  /** What the agent buys and how much, from the live limits. */
  /** "a verified real builder (score 70+, repo matches the project, account 30+ days)" from the live limits. */
  function realBuilderText(b) {
    const parts = [];
    if (b.buyMinScore > 0) parts.push('score ' + b.buyMinScore + '+');
    if (b.buyRequireStrongMatch) parts.push('repo matches the project');
    if (b.buyMinAccountAgeDays > 0) parts.push('account ' + b.buyMinAccountAgeDays + '+ days');
    return 'a verified real builder' + (parts.length ? ' (' + parts.join(', ') + ')' : '');
  }

  function buyRulesText(lim) {
    if (!lim || isUnknown(lim)) return '';
    const max = dollars(lim.maxTradeUsd);
    const b = lim.builders && typeof lim.builders === 'object' ? lim.builders : { buyMinScore: 70, buyRequireStrongMatch: true, buyMinAccountAgeDays: 30 };
    const noGh = lim.buyWithoutGithub && lim.noGithubSizePct > 0 ? dollars((lim.maxTradeUsd * lim.noGithubSizePct) / 100) : null;
    const weak = lim.weakBuilderSizePct > 0 ? dollars((lim.maxTradeUsd * Math.min(lim.weakBuilderSizePct, 100)) / 100) : null;
    const mins = typeof lim.buyMaxSignalAgeSec === 'number' ? Math.round(lim.buyMaxSignalAgeSec / 60) : null;
    // A minimum builder score above the ok line leaves no buy for a weak builder or a pass without GitHub.
    const strict = b.buyMinScore >= 60 || (!noGh && !weak);
    const what = strict
      ? 'only fresh on-chain passes with ' + realBuilderText(b) + ', ' + max + ' each. Never without GitHub, never a flagged or removed builder'
      : max +
        ' when the GitHub check confirms a builder (ok)' +
        (weak ? ', ' + weak + ' for a weak builder' : ', nothing for a weak builder') +
        (noGh ? ', ' + noGh + ' for any other fresh on-chain pass' : ', nothing without GitHub');
    return (
      'Buys: ' +
      what +
      ', never with a builder red flag. ' +
      (mins ? 'Only passes at most ' + plural(mins, 'minute') + ' old, at most ' : 'At most ') +
      lim.maxOpenPositions +
      ' open positions' +
      (lim.maxTradesPerDay ? ' and ' + lim.maxTradesPerDay + ' buys a day.' : ', no daily limit on buys.')
    );
  }

  /** The exit rules, from the live limits: what sells, what never does. */
  function exitRulesText(lim) {
    const x = lim && !isUnknown(lim) ? lim.exits : null;
    if (!x) return '';
    const out = [];
    if (x.neverSellAtLoss) out.push('It never sells at a loss.');
    for (const r of x.takeProfit || []) {
      let what = null;
      if (typeof r.sellCostMultiple === 'number') {
        const plus = Math.round((r.sellCostMultiple - 1) * 100);
        what = 'enough to take out the initial' + (plus > 0 ? ' + ' + plus + '%' : '');
      } else if (typeof r.sellPct === 'number') what = r.sellPct + '% of the tokens bought';
      if (what) out.push('At ' + r.atMultiple + 'x it sells ' + what + (x.moonbagPct > 0 ? ' and keeps the rest as a moonbag.' : '.'));
    }
    const no = [];
    if (x.stopLossPct === null) no.push('stop loss');
    if (x.trailingStopPct === null) no.push('trailing stop');
    if (x.timeStopHours === null) no.push('time stop');
    if (x.liquidityBreakPct === null) no.push('liquidity break exit');
    if (no.length) out.push('No ' + (no.length > 1 ? no.slice(0, -1).join(', no ') + ' and no ' + no[no.length - 1] : no[0]) + '.');
    if (typeof x.parkAfterHours === 'number' && x.parkAfterHours > 0) {
      const hrs = x.parkAfterHours;
      const after = hrs % 24 === 0 ? plural(hrs / 24, 'day') : plural(hrs, 'hour');
      const tp = (x.takeProfit || []).map((r) => r.atMultiple).filter((m) => typeof m === 'number').sort((a, b) => a - b)[0];
      out.push('A position open longer than ' + after + ' without its take-profit is parked: it frees its slot, still waits for ' + (tp ? tp + 'x' : 'its take-profit') + ' and is never sold at a loss.');
    }
    const text = out.join(' ');
    return text ? 'Exits: ' + text.charAt(0).toLowerCase() + text.slice(1) : '';
  }

  /** The note that older exits followed the old rules. */
  function oldRulesNote(lim) {
    const since = lim && !isUnknown(lim) ? lim.exitRulesSince : null;
    if (typeof since !== 'number') return '';
    return 'Exits before ' + new Date(since * 1000).toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC followed the older rules: a stop loss at -35%, a trailing stop and a liquidity break exit.';
  }

  /** Tooltip of a project's X link: it comes from the token's own metadata, anyone can set it. */
  const X_TITLE = 'X link from the token metadata, not checked by Elyscope';

  // ---- the agent's latest actions (home and terminal)

  const ACT_TONE = { bought: 'tone-good', buy_sent: 'tone-good', sold: 'tone-eye', holding: 'tone-accent', parked: 'tone-accent', planned: 'tone-warn', not_bought: 'muted', waiting: 'muted', buy_failed: 'tone-bad', sale_not_sent: 'tone-bad', stopped: 'tone-bad' };

  /** One line of /activity.json: "$QTX Bought 0.0839 HYPE for ..., half size, no GitHub link" and the time. */
  function activityRow(a) {
    const name = ext(a.dexscreenerUrl || a.montraUrl, a.symbol ? '$' + a.symbol : a.name || shortHex(a.token, 6, 4)) || h('span', { text: shortHex(a.token, 6, 4) });
    name.setAttribute('title', a.name || a.token);
    return h(
      'div',
      { class: 'act' },
      h(
        'div',
        { class: 'act-text' },
        h('span', { class: 'act-name' }, name),
        ' ',
        h('span', { class: 'act-label ' + (ACT_TONE[a.kind] || 'muted'), text: a.label || a.kind }),
        a.text && a.text !== UNKNOWN ? ': ' + a.text : '',
        a.oldRules ? h('span', { class: 'old-rules', text: ' (old exit rules)' }) : null,
        a.txUrl ? [' ', ext(a.txUrl, 'tx')] : null,
      ),
      time(a.at),
    );
  }

  /** The scanner's last hour as one line, so its skips do not flood the list. */
  function scannerLine(sc) {
    if (!sc || typeof sc.scanned !== 'number') return null;
    const hours = Math.round((sc.windowSec || 3600) / 3600);
    const top = (sc.topReasons || [])
      .slice(0, 2)
      .map((r) => r.why + ' ' + int(r.count))
      .join(', ');
    const notPassed = (sc.refused || 0) + (sc.skipped || 0);
    const text =
      'Scanner, last ' +
      (hours === 1 ? 'hour' : hours + ' hours') +
      ': ' +
      int(sc.scanned) +
      (sc.scanned === 1 ? ' launch' : ' launches') +
      ' checked, ' +
      int(sc.passed) +
      ' passed on chain, ' +
      int(notPassed) +
      ' did not pass' +
      (top ? ' (' + top + ')' : '') +
      '.';
    return h('div', { class: 'act act-summary' }, h('div', { class: 'act-text', text }));
  }

  // ---- data

  async function getJson(path) {
    const r = await fetch(path, { headers: { accept: 'application/json' }, cache: 'no-cache' });
    if (r.status === 429) {
      const e = new Error('rate limited');
      e.rateLimited = true;
      throw e;
    }
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }

  function copy(text, btn) {
    const label = btn.textContent;
    const done = () => {
      btn.textContent = 'Copied';
      btn.classList.add('done');
      setTimeout(() => {
        btn.textContent = label;
        btn.classList.remove('done');
      }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
    } else fallbackCopy(text, done);
  }

  function fallbackCopy(text, done) {
    const ta = h('textarea', { readonly: true, 'aria-hidden': 'true', class: 'offscreen' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      if (document.execCommand('copy')) done();
    } catch (e) {
      /* nothing else to try */
    }
    document.body.removeChild(ta);
  }

  /** The mati "watching" line and the Test mode / Live / Paused / Stopped labels. */
  function renderStatus(state) {
    const eye = document.getElementById('watch-eye');
    const text = document.getElementById('watch-text');
    const scan = state && state.status && state.status.scanner;
    if (eye && text) {
      if (scan && scan.live) {
        eye.className = 'mati pulse';
        text.textContent = 'Watching new launches, last check ' + ago(scan.lastScanAt);
      } else if (scan && !isUnknown(scan.lastScanAt)) {
        eye.className = 'mati idle';
        text.textContent = 'Scanner resting, last check ' + ago(scan.lastScanAt);
      } else {
        eye.className = 'mati idle';
        text.textContent = 'Scanner status unknown';
      }
    }
    const box = document.getElementById('badges');
    if (!box || !state || !state.status) return;
    clear(box);
    const badge = (cls, label, title) => h('span', { class: 'badge ' + cls, title, text: label });
    const s = state.status;
    box.appendChild(s.dryRun ? badge('test', 'Test mode', 'Trades are simulated, no real money moves') : badge('live', 'Live', 'Trades are real transactions'));
    if (s.paused) box.appendChild(badge('paused', 'Paused', 'No new buys or posts right now. Open trades can still close.'));
    if (s.kill) box.appendChild(badge('stopped', 'Stopped', 'All trading is stopped'));
  }

  function setUpdated(ok, failed) {
    const el = document.getElementById('updated');
    if (!el) return;
    if (ok) {
      el.className = 'updated';
      el.textContent = 'Updated ' + new Date().toLocaleTimeString(LOCALE) + ', refreshes by itself';
    } else {
      el.className = 'updated err';
      el.textContent = 'Some numbers could not load (' + failed + '). Trying again.';
    }
  }

  window.Ely = {
    UNKNOWN,
    h,
    ext,
    clear,
    isUnknown,
    fmtDec,
    hype,
    signedHype,
    sign,
    usd,
    pct,
    int,
    mcap,
    multiple,
    multipleTitle,
    shortHex,
    ago,
    when,
    clock,
    day,
    plural,
    time,
    tokenLabel,
    plain,
    actionLabel,
    builderText,
    builderTone,
    short,
    copyButton,
    fact,
    countLine,
    dollars,
    buyRulesText,
    exitRulesText,
    oldRulesNote,
    X_TITLE,
    WARN_SIGN: WARN,
    activityRow,
    scannerLine,
    getJson,
    copy,
    renderStatus,
    setUpdated,
  };
})();
