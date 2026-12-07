/*
 * Elyscope page helpers, shared by the terminal and the signals page.
 * No framework, no inline code (the CSP forbids it). Data from the server is
 * only ever set as text, never as HTML. Links are https or same-site only.
 */
'use strict';

(function () {
  const UNKNOWN = 'unknown';
  const WARN = String.fromCodePoint(0x26a0);

  function safeHref(u) {
    if (typeof u !== 'string') return null;
    if (u.charAt(0) === '/' && u.charAt(1) !== '/') return u;
    return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null;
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

  function shortHex(x, head, tail) {
    const a = head || 6;
    const b = tail || 4;
    return typeof x === 'string' && x.length > a + b + 2 ? x.slice(0, a) + '...' + x.slice(-b) : String(x || UNKNOWN);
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

  function time(sec) {
    return h('time', { class: 'item-meta', datetime: isUnknown(sec) ? null : new Date(Number(sec) * 1000).toISOString(), title: when(sec), text: ago(sec) });
  }

  function tokenLabel(name, symbol, token) {
    if (name && symbol && name !== symbol) return name + ' ($' + symbol + ')';
    if (symbol) return '$' + symbol;
    if (name) return name;
    return shortHex(token);
  }

  // ---- chips

  function builderChip(b) {
    const v = b && b.verdict;
    const score = b && typeof b.score === 'number' ? ' ' + b.score : '';
    let text;
    if (v === 'none') text = 'no builder evidence';
    else if (v === 'red_flag') text = WARN + ' builder red flag' + score;
    else if (v === 'unknown') text = 'builder unknown';
    else if (v === 'ok' || v === 'weak') text = 'builder ' + v + score;
    else text = 'builder check pending';
    return h('span', { class: 'chip ' + (v || 'pending'), text, title: 'GitHub builder check' });
  }

  function onchainChip(status, score) {
    const cls = status === 'pass' || status === 'refused' || status === 'skip' ? status : 'skip';
    const s = typeof score === 'number' ? ' ' + score : '';
    return h('span', { class: 'chip ' + cls, text: 'on-chain ' + (status || UNKNOWN) + s, title: 'On-chain score out of 100' });
  }

  function modeChip(mode) {
    return mode === 'dry_run' ? h('span', { class: 'chip mode', text: 'dry run', title: 'Simulated: no transaction was sent' }) : null;
  }

  /** Builder verdict chip, first reason and the GitHub link (or "no builder evidence"). */
  function builderLine(b) {
    const reason = b && b.reasons && b.reasons.length ? b.reasons[0] : null;
    const gh = b && b.githubUrl ? ext(b.githubUrl, b.githubUrl.replace(/^https:\/\//, '')) : null;
    return h(
      'div',
      { class: 'builder-line' },
      builderChip(b),
      reason ? h('span', { class: 'why', text: reason }) : null,
      gh || (b && b.verdict && b.verdict !== 'none' ? h('span', { class: 'why', text: 'no GitHub link' }) : null),
    );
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

  /** The mati "watching" line and the DRY RUN / LIVE / PAUSED / KILL badges. */
  function renderStatus(state) {
    const eye = document.getElementById('watch-eye');
    const text = document.getElementById('watch-text');
    const scan = state && state.status && state.status.scanner;
    if (eye && text) {
      if (scan && scan.live) {
        eye.className = 'mati pulse';
        text.textContent = 'Watching new Montra launches, last scan ' + ago(scan.lastScanAt);
      } else if (scan && !isUnknown(scan.lastScanAt)) {
        eye.className = 'mati idle';
        text.textContent = 'Scanner idle, last scan ' + ago(scan.lastScanAt);
      } else {
        eye.className = 'mati idle';
        text.textContent = 'Scanner status unknown';
      }
    }
    const box = document.getElementById('badges');
    if (!box || !state || !state.status) return;
    clear(box);
    const badge = (cls, label, title) => h('span', { class: 'badge ' + cls, title }, h('i', { class: 'mati' }), label);
    const s = state.status;
    box.appendChild(
      s.dryRun ? badge('dry', 'DRY RUN', 'Trading is simulated: no transaction is sent') : badge('live', 'LIVE', 'Trades are real transactions'),
    );
    if (s.paused) box.appendChild(badge('paused', 'PAUSED', 'No new buys or posts. Exits continue.'));
    if (s.kill) box.appendChild(badge('kill', 'KILL', 'Kill switch set: every transaction is refused'));
  }

  function setUpdated(ok, failed) {
    const el = document.getElementById('updated');
    if (!el) return;
    if (ok) {
      el.className = 'updated';
      el.textContent = 'Updated ' + new Date().toLocaleTimeString(LOCALE) + '. Refreshes every 12 seconds.';
    } else {
      el.className = 'updated err';
      el.textContent = 'Some data could not be loaded (' + failed + '). Retrying.';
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
    shortHex,
    ago,
    when,
    day,
    plural,
    time,
    tokenLabel,
    builderChip,
    onchainChip,
    modeChip,
    builderLine,
    getJson,
    copy,
    renderStatus,
    setUpdated,
  };
})();
