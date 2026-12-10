'use strict';
// The language check of the screenshots (capture.js): what a picture shows must be in the run's language.
//   en: no Hangul may be visible in the picture's area (text, form values and placeholders, the shown choice of a select box).
//   ko: the page's own language must be Korean.
// Both: the window's language (window.I18N.lang, web/i18n.js) must be the run's language.
// The check runs in the page before the picture is taken (pageScan, as an expression for Runtime.evaluate). It looks at what is
// drawn, not at the whole document: a text counts when part of it lies inside the picture's area and inside every box that
// clips it (overflow, scrolling areas), and the element is shown (no display: none, visibility: hidden, opacity 0 or a
// transparent colour). It does not look under other elements: a text covered by an opaque layer still counts.
// Pictures inside the page (img, canvas) are not read; the demo has none with text (the browser tab's page is checked from its
// source by capture.js).

// Hangul: Jamo, compatibility Jamo, Jamo extended A and B, syllables
const HANGUL_CLASS = '\\u1100-\\u11FF\\u3130-\\u318F\\uA960-\\uA97F\\uAC00-\\uD7AF\\uD7B0-\\uD7FF';
const HANGUL = new RegExp('[' + HANGUL_CLASS + ']');
const hasHangul = s => HANGUL.test(String(s || ''));

// Text that may stay in the other script in every picture: the name of a language written in that language (the language
// picker and the switch between the two editions show 「한국어」, as every multilingual program does).
const ALWAYS_ALLOWED = ['한국어'];

// The page side. Runs in the page; returns { lang, scanned, hits: [{ text, at }] }.
function pageScan(opts) {
  /* eslint-disable no-undef */
  const RUN = new RegExp('[' + opts.cls + ']+', 'g');
  const ANY = new RegExp('[' + opts.cls + ']');
  const vw = innerWidth, vh = innerHeight;
  const b = opts.box || { x: 0, y: 0, width: vw, height: vh };
  const AREA = { l: Math.max(0, b.x), t: Math.max(0, b.y), r: Math.min(vw, b.x + b.width), b: Math.min(vh, b.y + b.height) };
  const cut = (p, q) => ({ l: Math.max(p.l, q.l), t: Math.max(p.t, q.t), r: Math.min(p.r, q.r), b: Math.min(p.b, q.b) });
  const seen = p => p.r - p.l >= 2 && p.b - p.t >= 2;
  const allowRe = (opts.allowRe || []).map(s => new RegExp(s));
  const allowed = s => {
    const t = s.replace(/\s+/g, ' ').trim();
    return (opts.allow || []).includes(t) || allowRe.some(r => r.test(t));
  };
  const clips = cs => cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || /\b(paint|strict|content)\b/.test(cs.contain || '');
  const padBox = (el, cs) => {
    const r = el.getBoundingClientRect();
    const n = v => parseFloat(v) || 0;
    return { l: r.left + n(cs.borderLeftWidth), t: r.top + n(cs.borderTopWidth), r: r.right - n(cs.borderRightWidth), b: r.bottom - n(cs.borderBottomWidth) };
  };
  // the box an element's own boxes are cut to by the elements that clip it (a fixed element escapes them all; an absolute one
  // escapes the ones between it and its containing block)
  const outer = new Map(), inner = new Map();
  const boxFor = el => {
    if (!el || el.nodeType !== 1 || el === document.documentElement) return AREA;
    if (outer.has(el)) return outer.get(el);
    const cs = getComputedStyle(el);
    let v;
    if (cs.position === 'fixed') v = AREA;
    else if (cs.position === 'absolute') v = el.offsetParent ? boxForKids(el.offsetParent) : AREA;
    else v = el.parentElement ? boxForKids(el.parentElement) : AREA;
    outer.set(el, v);
    return v;
  };
  // the box an element leaves for what is inside it
  const boxForKids = el => {
    if (!el || el.nodeType !== 1) return AREA;
    if (inner.has(el)) return inner.get(el);
    let v = boxFor(el);
    const cs = getComputedStyle(el);
    if (el !== document.documentElement && el !== document.body && clips(cs)) v = cut(v, padBox(el, cs));
    inner.set(el, v);
    return v;
  };
  const shown = el => {
    if (!el) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const c = getComputedStyle(el).color || '';
    if (/^rgba\(.*,\s*0\)$/.test(c) || c === 'transparent') return false;
    return true;
  };
  const where = el => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 5 && e !== document.body; e = e.parentElement) {
      let s = e.tagName.toLowerCase();
      if (e.id) { s += '#' + e.id; parts.unshift(s); break; }
      const cl = [...e.classList].slice(0, 2).join('.');
      if (cl) s += '.' + cl;
      parts.unshift(s);
    }
    return parts.join(' > ');
  };
  const hits = [], keys = new Set();
  const add = (text, el) => {
    const t = String(text).replace(/\s+/g, ' ').trim();
    if (!t || allowed(t)) return;
    const at = where(el), key = t + '\u0000' + at;
    if (keys.has(key)) return;
    keys.add(key);
    hits.push({ text: t.length > 160 ? t.slice(0, 157) + '…' : t, at });
  };
  // rects: client rects; box: the box that clips them (boxForKids of a text's parent, boxFor of a form control)
  const visibleRect = (rects, clipBox) => {
    const box = cut(AREA, clipBox);
    for (const r of rects) if (seen(cut(box, { l: r.left, t: r.top, r: r.right, b: r.bottom }))) return true;
    return false;
  };
  let scanned = 0;
  // 1. text
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'SELECT', 'TITLE', 'HEAD']);
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    scanned++;
    const data = n.data;
    if (!ANY.test(data)) continue;
    const p = n.parentElement;
    if (!p) continue;
    let skip = false;
    for (let e = p; e; e = e.parentElement) if (SKIP.has(e.tagName)) { skip = true; break; }
    if (skip || !shown(p)) continue;
    // each run of Hangul on its own: a long text may show only its English part
    RUN.lastIndex = 0;
    let m, vis = false;
    while ((m = RUN.exec(data))) {
      range.setStart(n, m.index); range.setEnd(n, m.index + m[0].length);
      if (visibleRect(range.getClientRects(), boxForKids(p))) { vis = true; break; }
    }
    // a text box: the whole visible line is reported, inside its block (one card's text may sit in many nodes)
    if (vis) add(data, p);
  }
  // 2. form controls: the value (or the placeholder of an empty one), and the choice a closed select box shows
  for (const el of document.querySelectorAll('input, textarea, select, button')) {
    let text = '';
    const tag = el.tagName;
    if (tag === 'SELECT') { const o = el.selectedOptions && el.selectedOptions[0]; text = o ? o.text : ''; }
    else if (tag === 'TEXTAREA') text = el.value || el.placeholder || '';
    else if (tag === 'INPUT') {
      const ty = (el.type || 'text').toLowerCase();
      if (['hidden', 'checkbox', 'radio', 'file', 'range', 'color', 'password', 'image'].includes(ty)) continue;
      text = ['button', 'submit', 'reset'].includes(ty) ? el.value : (el.value || el.placeholder || '');
    } else continue; // a <button>'s text is in its text nodes
    if (!ANY.test(text) || !shown(el)) continue;
    if (visibleRect(el.getClientRects(), boxFor(el))) add(text, el);
  }
  const lang = (window.I18N && window.I18N.lang) || document.documentElement.lang || '';
  return { lang, scanned, hits };
}

// The expression capture.js evaluates. box: the picture's area in CSS pixels (null = the whole page); allow: exact texts and
// allowRe: RegExp sources that may stay (always ALWAYS_ALLOWED, plus a shot's own langAllow).
function scanExpr({ box = null, allow = [], allowRe = [] } = {}) {
  const opts = { cls: HANGUL_CLASS, box, allow: [...ALWAYS_ALLOWED, ...allow], allowRe };
  return `(${pageScan.toString()})(${JSON.stringify(opts)})`;
}

// What a scan means for a picture in a run language: a list of problems (empty = the picture may be used).
function verdict(lang, scan) {
  const out = [];
  if (!scan || typeof scan !== 'object') return ['the language check did not run in the page'];
  if (scan.lang && scan.lang !== lang) out.push(`the window is in ${scan.lang}, not ${lang}`);
  if (lang === 'en') for (const h of scan.hits || []) out.push(`Korean in the picture: ${JSON.stringify(h.text)}  (${h.at})`);
  return out;
}

module.exports = { HANGUL, HANGUL_CLASS, hasHangul, ALWAYS_ALLOWED, scanExpr, verdict, pageScan };
