/* The pages' UI language. The server sends this file as /i18n.js with the chosen language and, for English,
   the dictionary in front of it (window.__I18N_BOOT = { lang, dict }); every page loads it before its own scripts.

   Korean is the source and the key (scripts/i18n/scan.js wrapped the pages' Korean text):
     T('저장')                    -> 'Save'
     T('프로젝트 {0}개', n)        -> 'Projects ({0})' with {0} filled in
     T`세션 ${id}`                -> key '세션 {0}'
   A translation picks the word for a count with {n|one|other}: '{0} {0|file|files}' gives '1 file' and '2 files'
   (one when value n is 1, otherwise other; the plain {n} still shows the number).
   A key may carry a note {#...} that tells two uses of the same Korean apart; it is never shown:
   T('고정') is the Pin button, T('고정{#묶음}') the Pinned group of the conversation list, both '고정' in Korean.
   A key with no translation shows the Korean, so a missing entry never breaks a page.
   The static text of the HTML (text nodes, title, placeholder, aria-label ...) is translated while the page is
   parsed, by the same keys with whitespace collapsed. Text that comes later is translated where the code calls T.
   Conversation content is never passed through T. */
(function () {
  'use strict';
  var boot = window.__I18N_BOOT || {};
  var I = window.I18N = { lang: boot.lang === 'en' ? 'en' : 'ko', chosen: boot.chosen || '' };
  I.dict = I.lang === 'ko' ? null : (boot.dict || {});
  I.locale = I.lang === 'en' ? 'en-US' : 'ko-KR';

  function fill(s, vals) {
    if (!vals.length) return s;
    return s.replace(/\{(\d+)\|([^|{}]*)\|([^|{}]*)\}/g, function (m, i, one, other) { return i < vals.length ? (Number(String(vals[i]).replace(/,/g, '')) === 1 ? one : other) : m; })
      .replace(/\{(\d+)\}/g, function (m, i) { return i < vals.length ? String(vals[i]) : m; });
  }
  function bare(s) { return s.indexOf('{#') < 0 ? s : s.replace(/\{#[^{}]*\}/g, ''); }
  function T(first) {
    var vals = Array.prototype.slice.call(arguments, 1);
    if (first == null) return first;
    if (Array.isArray(first) && first.raw) { // tagged template
      var key = first[0], out = bare(first[0]);
      for (var i = 0; i < vals.length; i++) { key += '{' + i + '}' + first[i + 1]; out += String(vals[i]) + bare(first[i + 1]); }
      var t = I.dict && I.dict[key];
      return t != null ? fill(t, vals) : out;
    }
    var s = String(first), tr = I.dict && I.dict[s];
    return fill(tr != null ? tr : bare(s), vals);
  }
  window.T = I.T = T;
  I.fill = fill; I.bare = bare;

  try { document.documentElement.lang = I.lang; } catch (e) { /* no document yet */ }
  if (!I.dict) return;

  var SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, PRE: 1, NOSCRIPT: 1 };
  var ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'data-tip', 'label', 'data-title'];
  var HANGUL = /[ㄱ-ㆎ가-힣]/;
  var norm = function (s) { return s.replace(/\s+/g, ' ').trim(); };
  function skipped(el) {
    for (var x = el; x && x.nodeType === 1; x = x.parentNode) {
      if (SKIP[x.nodeName] || (x.getAttribute && x.getAttribute('data-i18n') === 'skip')) return true;
    }
    return false;
  }
  function textNode(n) {
    var v = n.nodeValue;
    if (!v || !HANGUL.test(v) || skipped(n.parentNode)) return;
    var t = I.dict[norm(v)];
    if (t == null) return;
    var lead = v.match(/^\s*/)[0], trail = v.slice(lead.length).match(/\s*$/)[0];
    n.nodeValue = lead + t + trail;
  }
  function element(el) {
    if (skipped(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var a = el.getAttribute(ATTRS[i]);
      if (a && HANGUL.test(a)) { var t = I.dict[norm(a)]; if (t != null) el.setAttribute(ATTRS[i], t); }
    }
    if (el.nodeName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type) && HANGUL.test(el.value)) { var tv = I.dict[norm(el.value)]; if (tv != null) el.value = tv; }
  }
  function tree(root) {
    if (!root) return;
    if (root.nodeType === 3) { textNode(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) { if (SKIP[root.nodeName]) return; element(root); }
    var w = document.createTreeWalker(root, 5 /* elements and text */, null), n;
    while ((n = w.nextNode())) { if (n.nodeType === 3) textNode(n); else element(n); }
  }
  I.translateTree = tree;
  function title() { if (document.title && HANGUL.test(document.title)) { var t = I.dict[norm(document.title)]; if (t != null) document.title = t; } }

  // while the page is parsed: the static HTML is translated before the page's own script runs
  var mo = new MutationObserver(function (records) {
    for (var r = 0; r < records.length; r++) {
      var added = records[r].addedNodes;
      for (var k = 0; k < added.length; k++) tree(added[k]);
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', function () {
    mo.takeRecords().forEach(function (r) { for (var k = 0; k < r.addedNodes.length; k++) tree(r.addedNodes[k]); });
    mo.disconnect();
    tree(document.body); // a text node the parser grew after it was first seen
    title();
  });
})();
