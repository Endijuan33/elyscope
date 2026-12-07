/*
 * The docs pages: the sidebar drawer on small screens, the "On this page"
 * highlight while scrolling, and the search dialog (index in /docs/search.js).
 * No framework, no innerHTML: every text is set as text.
 */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const body = document.body;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  // ---- sidebar drawer
  const menu = $('gb-menu');
  const scrim = $('gb-scrim');
  function setMenu(open) {
    body.classList.toggle('gb-open', open);
    menu.setAttribute('aria-expanded', open ? 'true' : 'false');
    scrim.hidden = !open;
  }
  menu.addEventListener('click', () => setMenu(!body.classList.contains('gb-open')));
  scrim.addEventListener('click', () => setMenu(false));
  const current = document.querySelector('.gb-side-nav a[aria-current="page"]');
  // Keep the current page visible in a long sidebar, without moving the page itself.
  const side = $('gb-side');
  if (current && side) {
    const top = current.getBoundingClientRect().top - side.getBoundingClientRect().top + side.scrollTop;
    if (top > side.clientHeight - 80) side.scrollTop = top - side.clientHeight / 2;
  }

  // ---- "On this page": highlight the section in view
  const tocLinks = Array.prototype.slice.call(document.querySelectorAll('.gb-toc a'));
  if (tocLinks.length && 'IntersectionObserver' in window) {
    const byId = {};
    tocLinks.forEach((a) => (byId[a.getAttribute('href').slice(1)] = a));
    const heads = Array.prototype.slice.call(document.querySelectorAll('.gb-body h2[id], .gb-body h3[id]'));
    const visible = new Set();
    const mark = () => {
      let id = null;
      for (const h of heads) {
        if (visible.has(h.id)) {
          id = h.id;
          break;
        }
      }
      if (!id) {
        for (const h of heads) if (h.getBoundingClientRect().top < 120) id = h.id;
      }
      tocLinks.forEach((a) => a.classList.remove('on'));
      if (id && byId[id]) byId[id].classList.add('on');
    };
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => (e.isIntersecting ? visible.add(e.target.id) : visible.delete(e.target.id)));
        mark();
      },
      { rootMargin: '-64px 0px -60% 0px' },
    );
    heads.forEach((h) => io.observe(h));
  }

  // ---- search
  const dialog = $('gb-search');
  const input = $('gb-search-input');
  const list = $('gb-search-results');
  const index = window.ElyDocsIndex || [];
  let results = [];
  let active = 0;
  let lastFocus = null;

  function openSearch() {
    lastFocus = document.activeElement;
    dialog.hidden = false;
    body.classList.add('gb-searching');
    input.value = '';
    run();
    input.focus();
  }
  function closeSearch() {
    dialog.hidden = true;
    body.classList.remove('gb-searching');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function snippet(text, q) {
    const i = text.toLowerCase().indexOf(q);
    if (i < 0) return text.slice(0, 110) + (text.length > 110 ? '...' : '');
    const start = Math.max(0, i - 40);
    return (start > 0 ? '...' : '') + text.slice(start, i + q.length + 70) + (i + q.length + 70 < text.length ? '...' : '');
  }

  function search(q) {
    const words = q.split(/\s+/).filter(Boolean);
    const out = [];
    for (const p of index) {
      const title = p.t.toLowerCase();
      const text = (p.d + ' ' + p.x).toLowerCase();
      let score = 0;
      let ok = true;
      for (const w of words) {
        const inTitle = title.includes(w);
        const inHead = p.h.some((h) => h[1].toLowerCase().includes(w));
        const inText = text.includes(w);
        if (!inTitle && !inHead && !inText) ok = false;
        score += (inTitle ? 6 : 0) + (inHead ? 3 : 0) + (inText ? 1 : 0);
      }
      if (!ok) continue;
      const head = p.h.find((h) => words.every((w) => h[1].toLowerCase().includes(w))) || p.h.find((h) => h[1].toLowerCase().includes(words[0]));
      out.push({ p, score, head, snip: snippet(p.d + ' ' + p.x, words[0]) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 8);
  }

  function run() {
    const q = input.value.trim().toLowerCase();
    while (list.firstChild) list.removeChild(list.firstChild);
    results = q ? search(q) : index.map((p) => ({ p, head: null, snip: p.d }));
    active = 0;
    if (!results.length) {
      list.appendChild(el('li', 'gb-search-empty', 'No results for "' + input.value.trim() + '"'));
      return;
    }
    results.forEach((r, i) => {
      const li = el('li');
      const a = el('a', i === 0 ? 'on' : '');
      a.setAttribute('role', 'option');
      a.href = r.p.u + (r.head ? '#' + r.head[0] : '');
      a.appendChild(el('span', 'gb-r-group', r.p.g));
      a.appendChild(el('span', 'gb-r-title', r.p.t + (r.head ? ' › ' + r.head[1] : '')));
      a.appendChild(el('span', 'gb-r-snip', r.snip));
      a.addEventListener('click', () => closeSearch());
      li.appendChild(a);
      list.appendChild(li);
    });
  }

  function move(d) {
    const links = list.querySelectorAll('a');
    if (!links.length) return;
    links[active].classList.remove('on');
    active = (active + d + links.length) % links.length;
    links[active].classList.add('on');
    links[active].scrollIntoView({ block: 'nearest' });
  }

  $('gb-search-open').addEventListener('click', openSearch);
  input.addEventListener('input', run);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) closeSearch();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      const a = list.querySelectorAll('a')[active];
      if (a) {
        e.preventDefault();
        closeSearch();
        window.location.href = a.href;
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    if (e.key === 'Escape') {
      if (!dialog.hidden) closeSearch();
      else if (body.classList.contains('gb-open')) setMenu(false);
    } else if ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey))) {
      if (dialog.hidden) {
        e.preventDefault();
        openSearch();
      }
    }
  });
})();
