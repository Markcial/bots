#!/usr/bin/env node
// extract-site.mjs: read the visual system of a public web page, free and local (headless Chrome + plain CSS parsing).
// Usage: node scripts/extract-site.mjs <url> [--out=out/extract/<slug>] [--width=1440] [--height=900] [--timeout=45000] [--no-contact]
// Output (in --out): extract.json, EXTRACT.md, brand.draft.json, contact-sheet.png, screenshots/, logos/
// Tags on every value: [read] taken literally from the page or its CSS, [measured] computed or sampled from the rendered page, [inferred] my reading.
// It respects robots.txt and stops at a block or challenge page (exit 3). It never clicks, logs in, solves a challenge or hides its identity.
// Nothing here publishes, sends, buys or spends credits. Exit codes: 0 ok, 2 bad usage or no browser, 3 blocked or disallowed, 4 page failed to load.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'MVS-site-extractor/1.0';
const args = process.argv.slice(2);
const flag = (n, d) => { const a = args.find((x) => x.startsWith('--' + n + '=')); return a ? a.split('=').slice(1).join('=') : d; };
const has = (n) => args.includes('--' + n);
const urlArg = args.find((a) => !a.startsWith('--'));
if (!urlArg) { console.error('usage: node scripts/extract-site.mjs <url> [--out=dir] [--width=1440] [--height=900] [--timeout=45000] [--no-contact]'); process.exit(2); }
let target;
try { target = new URL(/^https?:\/\//i.test(urlArg) ? urlArg : 'https://' + urlArg); } catch { console.error('not a valid URL: ' + urlArg); process.exit(2); }
const W = +flag('width', 1440), H = +flag('height', 900), TIMEOUT = +flag('timeout', 45000);
const slug = (target.hostname + target.pathname).replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60);
const OUT = path.resolve(ROOT, flag('out', 'out/extract/' + slug));
fs.mkdirSync(path.join(OUT, 'screenshots'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'logos'), { recursive: true });
const log = (...a) => console.log(...a);

// ---------- browser ----------
function findBrowser() {
  const c = [];
  if (process.env.CHROME_PATH) c.push(process.env.CHROME_PATH);
  const rem = path.join(ROOT, 'node_modules/.remotion');
  const walk = (d, depth = 0) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isFile() && /^(chrome-headless-shell|chrome)$/.test(e.name)) c.push(p); else if (e.isDirectory() && depth < 5) walk(p, depth + 1); } } catch {} };
  walk(rem);
  c.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  return c.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
}
const exe = findBrowser();
if (!exe) { console.error('No Chrome or Chromium found. Run "bash setup.sh" (Remotion downloads a headless Chrome into node_modules) or set CHROME_PATH.'); process.exit(2); }

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex2 = (n) => Math.round(n).toString(16).padStart(2, '0');
const toHex = (r, g, b) => '#' + hex2(r) + hex2(g) + hex2(b);
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (h) => { const [r, g, b] = hexRgb(h); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
function lab(h) { const [r, g, b] = hexRgb(h).map(lin); const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883; const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116); return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]; }
const dE = (a, b) => { const x = lab(a), y = lab(b); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };
function hsl(h) { const [r, g, b] = hexRgb(h).map((v) => v / 255); const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; const d = mx - mn; const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1)); return { s, l }; }
const isSat = (h) => { const { s, l } = hsl(h); return s > 0.35 && l > 0.15 && l < 0.88; };
const share = (n, tot) => (tot ? Math.round((n / tot) * 1000) / 10 : 0);
function cluster(map, thr = 3) { // map hex -> weight; merge near duplicates (delta E < thr) into the heaviest one
  const items = Object.entries(map).filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]);
  const reps = [];
  for (const [h, w] of items) { const r = reps.find((x) => dE(x.hex, h) < thr); if (r) { r.weight += w; if (h !== r.hex) r.merged.push(h); } else reps.push({ hex: h, weight: w, merged: [] }); }
  return reps;
}
const firstFamily = (stack) => { const m = (stack || '').match(/^\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/); return (m && (m[1] || m[2] || m[3] || '').trim()) || ''; };
const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', '-apple-system', 'blinkmacsystemfont']);
const SYSTEM_RE = /^(helveticaneue|helvetica neue|lucida|segoe|sf pro|sfmono|sf mono|gill sans|avenir|menlo|monaco|consolas|courier|georgia|palatino|optima|futura|american typewriter|apple |arial|helvetica|times|verdana|tahoma|trebuchet|roboto$|noto sans$|ubuntu|cantarell|liberation|dejavu)/;
const SYSTEM = new Set(['arial', 'helvetica', 'helvetica neue', 'times new roman', 'times', 'georgia', 'verdana', 'tahoma', 'trebuchet ms', 'courier new', 'courier', 'segoe ui', 'roboto', 'menlo', 'consolas', 'monaco', 'sf pro text', 'sf pro display', 'apple color emoji', 'segoe ui emoji', 'noto sans', 'ubuntu', 'cantarell', 'liberation sans', 'dejavu sans']);

// ---------- robots.txt ----------
async function robots(u) {
  try {
    const res = await fetch(new URL('/robots.txt', u), { headers: { 'user-agent': TOKEN }, signal: AbortSignal.timeout(10000) });
    const txt = res.ok ? await res.text() : '';
    if (!res.ok || !/user-agent\s*:/i.test(txt)) return { status: 'no robots.txt', http: res.status, allowed: true };
    const groups = []; let cur = null, lastUa = false;
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.replace(/#.*/, '').trim(); const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
      const k = m[1].toLowerCase(), v = m[2].trim();
      if (k === 'user-agent') { if (!lastUa) { cur = { uas: [], rules: [] }; groups.push(cur); } cur.uas.push(v.toLowerCase()); lastUa = true; }
      else if ((k === 'allow' || k === 'disallow') && cur) { cur.rules.push({ allow: k === 'allow', p: v }); lastUa = false; } else lastUa = false;
    }
    const g = groups.find((x) => x.uas.some((a) => a !== '*' && TOKEN.toLowerCase().includes(a))) || groups.find((x) => x.uas.includes('*'));
    if (!g) return { status: 'robots.txt has no rule for us', http: 200, allowed: true };
    const p = u.pathname + u.search; let best = null;
    for (const r of g.rules) {
      if (!r.p) continue;
      const re = new RegExp('^' + r.p.replace(/[.+?^$\{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
      if (re.test(p) && (!best || r.p.length > best.p.length || (r.p.length === best.p.length && r.allow))) best = r;
    }
    return { status: best && !best.allow ? 'disallowed by robots.txt (' + best.p + ')' : 'allowed by robots.txt', http: 200, allowed: !(best && !best.allow) };
  } catch (e) { return { status: 'robots.txt not readable (' + (e.name || e.message) + ')', allowed: true }; }
}

// ---------- CSS parsing (plain text, no browser) ----------
function parseCss(text) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, ''); const out = [];
  const skipStr = (s, i) => { const q = s[i]; i++; while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; } return i; };
  (function block(s, at) {
    let i = 0;
    while (i < s.length) {
      let j = i; while (j < s.length && s[j] !== '{' && s[j] !== ';') { if (s[j] === '"' || s[j] === "'") j = skipStr(s, j); j++; }
      if (j >= s.length) break; if (s[j] === ';') { i = j + 1; continue; }
      const pre = s.slice(i, j).trim(); let d = 1, m = j + 1;
      while (m < s.length && d > 0) { const c = s[m]; if (c === '"' || c === "'") m = skipStr(s, m); else if (c === '{') d++; else if (c === '}') d--; m++; }
      const body = s.slice(j + 1, m - 1);
      if (pre.startsWith('@')) { const n = pre.split(/[\s({]/)[0].toLowerCase(); if (['@media', '@supports', '@layer', '@container', '@scope', '@starting-style'].includes(n)) block(body, [...at, pre]); else out.push({ at, selector: pre, body }); }
      else out.push({ at, selector: pre, body });
      i = m;
    }
  })(text, []);
  return out;
}
function decls(body) {
  const res = []; let cur = '', depth = 0, q = null;
  for (let i = 0; i < body.length; i++) { const c = body[i]; if (q) { cur += c; if (c === '\\') { cur += body[++i] || ''; } else if (c === q) q = null; continue; } if (c === '"' || c === "'") { q = c; cur += c; continue; } if (c === '(') depth++; if (c === ')') depth--; if (c === ';' && depth === 0) { res.push(cur); cur = ''; } else cur += c; }
  if (cur.trim()) res.push(cur);
  return res.map((d) => { const k = d.indexOf(':'); return k < 0 ? null : [d.slice(0, k).trim(), d.slice(k + 1).trim().replace(/\s*!important$/i, '')]; }).filter(Boolean);
}

// ---------- in-page collector (runs in the browser; must be self-contained) ----------
function collect(opts) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const ctx = cv.getContext('2d', { willReadFrequently: true });
  const cache = new Map();
  const toRGBA = (v) => {
    if (!v) return null; if (cache.has(v)) return cache.get(v);
    let out = null; ctx.fillStyle = '#010203'; ctx.fillStyle = v; const a = ctx.fillStyle;
    if (a !== '#010203' || /^(#010203|rgb\(1, 2, 3\))$/i.test(v.trim())) { ctx.clearRect(0, 0, 1, 1); ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; out = [d[0], d[1], d[2], d[3] / 255]; }
    cache.set(v, out); return out;
  };
  const hx = (c) => '#' + [c[0], c[1], c[2]].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('');
  const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const add = (m, k, w) => { m[k] = (m[k] || 0) + w; };
  const px = (s) => { const m = /^(-?[\d.]+)px$/.exec(s || ''); return m ? +m[1] : null; };
  const all = []; let shadowRoots = 0;
  (function walk(root) { for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) { shadowRoots++; walk(el.shadowRoot); } if (all.length > 7000) return; } })(document);
  // cookie / consent overlays are not part of the brand: leave them out of the numbers
  const skip = new Set(); let overlays = 0;
  for (const el of document.querySelectorAll('[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="onetrust" i],[class*="onetrust" i],[id*="cmp" i],[role="dialog"],[aria-modal="true"]')) {
    const p = getComputedStyle(el).position; if ((p === 'fixed' || p === 'sticky' || el.getAttribute('role') === 'dialog') && el.getBoundingClientRect().width > 150) { overlays++; skip.add(el); el.querySelectorAll('*').forEach((c) => skip.add(c)); }
  }
  const bgOf = new Map();
  const bgInfo = (el) => { if (bgOf.has(el)) return bgOf.get(el); const cs = getComputedStyle(el); const c = toRGBA(cs.backgroundColor); const r = { c: c && c[3] > 0.01 ? c : null, img: cs.backgroundImage && cs.backgroundImage !== 'none' }; bgOf.set(el, r); return r; };
  const effBg = (el) => {
    const layers = []; let img = false; let n = el;
    while (n && n.nodeType === 1) { const b = bgInfo(n); if (b.img) img = true; if (b.c) { layers.push(b.c); if (b.c[3] >= 0.99) break; } n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null; }
    let base = [255, 255, 255]; if (layers.length && layers[layers.length - 1][3] >= 0.99) base = layers.pop();
    for (let i = layers.length - 1; i >= 0; i--) { const l = layers[i]; base = [l[0] * l[3] + base[0] * (1 - l[3]), l[1] * l[3] + base[1] * (1 - l[3]), l[2] * l[3] + base[2] * (1 - l[3])]; }
    return { hex: hx(base), img };
  };
  const bg = {}, fg = {}, deco = {}, border = {}, svgFill = {}, link = {}, head = {}, fonts = {}, fontsByTag = {}, radius = {}, shadow = {}, space = {}, maxw = {}, sizes = {}, typeKey = {}, pairs = {}, btnKey = {};
  let totalText = 0, totalArea = 0, tailwind = 0, imgBg = 0;
  const vw = innerWidth;
  for (const el of all) {
    if (skip.has(el)) continue; const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'meta', 'link', 'head', 'title', 'template', 'defs', 'clippath', 'lineargradient', 'stop', 'symbol'].includes(tag)) continue;
    const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue;
    if (r.right <= 0 || r.left >= vw || r.bottom <= 0) continue; // off-screen (skip links, hidden menus)
    const area = Math.min(r.width, vw) * Math.min(r.height, 3000); const cls = typeof el.className === 'string' ? el.className : '';
    if (/(^|\s)(bg|text|px|py|flex|grid|rounded|border)-/.test(cls)) tailwind++;
    const isSvgShape = el.namespaceURI === 'http://www.w3.org/2000/svg';
    const bgc = toRGBA(cs.backgroundColor);
    if (bgc && bgc[3] > 0.05 && !isSvgShape) { const par = el.parentElement; const pe = par ? effBg(par).hex : '#ffffff'; if (bgc[3] < 0.99 || hx(bgc) !== pe) { add(bg, hx(bgc), area); totalArea += area; } }
    if (cs.backgroundImage !== 'none') imgBg++;
    for (const side of ['Top', 'Left']) { if (px(cs['border' + side + 'Width']) > 0 && cs['border' + side + 'Style'] !== 'none') { const c = toRGBA(cs['border' + side + 'Color']); if (c && c[3] > 0.2) add(border, hx(c), 1); } }
    if (isSvgShape && ['path', 'circle', 'rect', 'polygon', 'ellipse'].includes(tag)) { const c = toRGBA(cs.fill); if (c && c[3] > 0.2 && cs.fill !== 'none') add(svgFill, hx(c), Math.max(1, Math.min(r.width * r.height, 20000))); }
    if (/underline/.test(cs.textDecorationLine) || px(cs.outlineWidth) > 0) { const dc = toRGBA(/underline/.test(cs.textDecorationLine) ? cs.textDecorationColor : cs.outlineColor); if (dc && dc[3] > 0.3) add(deco, hx(dc), 1); }
    let tl = 0; for (const n of el.childNodes) if (n.nodeType === 3) tl += n.textContent.trim().length;
    if (tl > 0 && !isSvgShape) {
      totalText += tl; const fc = toRGBA(cs.color); const fh = hx(fc || [0, 0, 0]); add(fg, fh, tl);
      if (/^h[1-6]$/.test(tag)) add(head, fh, tl); if (tag === 'a') add(link, fh, tl);
      const stack = cs.fontFamily; add(fonts, stack, tl); (fontsByTag[tag] = fontsByTag[tag] || {}); add(fontsByTag[tag], stack, tl);
      const fs = px(cs.fontSize), fw = cs.fontWeight; add(sizes, String(fs), tl);
      const k = tag + '|' + fs + '|' + fw; if (!typeKey[k]) typeKey[k] = { tag, size: fs, weight: fw, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, transform: cs.textTransform, family: stack, chars: 0, n: 0, sample: (el.textContent || '').trim().slice(0, 50) }; typeKey[k].chars += tl; typeKey[k].n++;
      const e = effBg(el); const a = fc ? fc[3] : 1;
      const eb = hexRgb(e.hex); const fr = fc ? [fc[0] * a + eb[0] * (1 - a), fc[1] * a + eb[1] * (1 - a), fc[2] * a + eb[2] * (1 - a)] : [0, 0, 0];
      const pk = hx(fr) + '|' + e.hex + '|' + (e.img ? 'img' : ''); const large = fs >= 24 || (fs >= 18.66 && +fw >= 700);
      if (!pairs[pk]) pairs[pk] = { fg: hx(fr), bg: e.hex, imageBehind: e.img, chars: 0, large, sample: (el.textContent || '').trim().slice(0, 40), tag }; pairs[pk].chars += tl; if (!large) pairs[pk].large = false;
    }
    const isBtn = tag === 'button' || el.getAttribute('role') === 'button' || (tag === 'a' && /btn|button|cta/i.test(cls));
    if (isBtn && bgc && bgc[3] > 0.5) { const k = hx(bgc) + '|' + hx(toRGBA(cs.color) || [0, 0, 0]) + '|' + cs.borderTopLeftRadius; if (!btnKey[k]) btnKey[k] = { bg: hx(bgc), fg: hx(toRGBA(cs.color) || [0, 0, 0]), radius: cs.borderTopLeftRadius, padding: cs.padding, fontSize: cs.fontSize, fontWeight: cs.fontWeight, sample: (el.textContent || '').trim().slice(0, 30), n: 0 }; btnKey[k].n++; }
    const hasBox = (bgc && bgc[3] > 0.05) || px(cs.borderTopWidth) > 0 || ['img', 'button', 'input', 'textarea', 'select', 'video'].includes(tag);
    if (hasBox && !isSvgShape) { const rd = cs.borderTopLeftRadius; if (rd && rd !== '0px') add(radius, rd, 1); else add(radius, '0px', 1); }
    if (cs.boxShadow && cs.boxShadow !== 'none') add(shadow, cs.boxShadow, 1);
    for (const p of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'rowGap', 'columnGap']) { const v = px(cs[p]); if (v && v > 0 && v < 400) add(space, String(Math.round(v * 10) / 10), 1); }
    const mw = px(cs.maxWidth); if (mw && mw >= 500 && mw < vw + 1) add(maxw, String(mw), 1);
  }
  const loaded = []; try { document.fonts.forEach((f) => { if (f.status === 'loaded') loaded.push({ family: f.family.replace(/^["']|["']$/g, ''), weight: f.weight, style: f.style }); }); } catch (e) {}
  const sheets = [], toFetch = [];
  for (const s of document.styleSheets) { try { const t = [...s.cssRules].map((r) => r.cssText).join('\n'); sheets.push({ href: s.href || 'inline', text: t }); } catch (e) { if (s.href) toFetch.push(s.href); } }
  try { for (const sr of document.querySelectorAll('*')) { if (sr.shadowRoot) for (const s of sr.shadowRoot.adoptedStyleSheets || []) { try { sheets.push({ href: 'shadow-adopted', text: [...s.cssRules].map((r) => r.cssText).join('\n') }); } catch (e) {} } } } catch (e) {}
  const root = getComputedStyle(document.documentElement);
  const bodyCs = getComputedStyle(document.body);
  const pageBg = (() => { const b = toRGBA(bodyCs.backgroundColor), h = toRGBA(root.backgroundColor); if (b && b[3] > 0.5) return { hex: hx(b), from: 'body' }; if (h && h[3] > 0.5) return { hex: hx(h), from: 'html' }; return { hex: '#ffffff', from: 'browser default (no page background set)' }; })();
  add(bg, pageBg.hex, vw * Math.max(innerHeight, 900));
  const meta = (n) => (document.querySelector('meta[name="' + n + '"],meta[property="' + n + '"]') || {}).content || null;
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch (e) { return null; } };
  const icons = [...document.querySelectorAll('link[rel*="icon" i],link[rel="mask-icon"]')].map((l) => ({ kind: (l.rel || '').toLowerCase(), url: abs(l.getAttribute('href')), sizes: l.sizes ? l.sizes.value : l.getAttribute('sizes'), type: l.type || null })).filter((x) => x.url);
  const fontLinks = [...document.querySelectorAll('link[href]')].map((l) => l.href).filter((h) => /fonts\.googleapis|fonts\.gstatic|fonts\.bunny|use\.typekit|fast\.fonts|fonts\.adobe|cloud\.typography|use\.fontawesome|kit\.fontawesome|rsms\.me\/inter/i.test(h));
  const preloads = [...document.querySelectorAll('link[rel="preload"][as="font"]')].map((l) => l.href);
  const manifest = document.querySelector('link[rel="manifest"]'); const manifestUrl = manifest ? abs(manifest.getAttribute('href')) : null;
  const cand = new Map();
  const addC = (el, why) => { if (!el || skip.has(el)) return; const r = el.getBoundingClientRect(); if (r.width < 14 || r.height < 8 || r.width > 520 || r.height > 200) return; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return; const prev = cand.get(el); if (prev) { prev.why.add(why); return; } cand.set(el, { el, why: new Set([why]), top: r.top + scrollY }); };
  document.querySelectorAll('header img, header svg, nav img, nav svg, [role="banner"] img, [role="banner"] svg, a[href="/"] img, a[href="/"] svg, a[rel="home"] img, a[rel="home"] svg, img[alt*="logo" i], img[src*="logo" i], svg[class*="logo" i], svg[id*="logo" i], [class*="logo" i] img, [class*="logo" i] svg, [id*="logo" i] img, [id*="logo" i] svg, svg[aria-label*="logo" i], svg[role="img"]').forEach((el) => { if (el.parentElement && el.parentElement.closest('svg')) return; addC(el, 'header/nav/logo selector'); });
  document.querySelectorAll('a[class*="logo" i],a[class*="brand" i],[class*="logo" i],[class*="brand" i]').forEach((el) => { const cs = getComputedStyle(el); if (cs.backgroundImage && /url\(/.test(cs.backgroundImage)) addC(el, 'css background-image'); });
  const logos = [...cand.values()].map((c) => {
    const el = c.el, r = el.getBoundingClientRect(), tag = el.tagName.toLowerCase(); const inHead = !!el.closest('header,nav,[role="banner"]'); const home = !!el.closest('a[href="/"],a[rel="home"]');
    const score = (c.top < 220 ? 3 : 0) + (inHead ? 3 : 0) + (home ? 3 : 0) + (/logo/i.test((el.getAttribute('class') || '') + (el.getAttribute('alt') || '') + (el.getAttribute('src') || '') + (el.id || '')) ? 3 : 0) + (r.width >= 60 && r.width <= 300 ? 1 : 0);
    const o = { tag, why: [...c.why], score, rect: { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) }, alt: el.getAttribute('alt') || el.getAttribute('aria-label') || null };
    if (tag === 'img') { o.src = el.currentSrc || el.src; o.natural = [el.naturalWidth, el.naturalHeight]; }
    else if (tag === 'svg') { const html = el.outerHTML; o.svg = html.length < 250000 ? html : null; o.usesSprite = /<use[^>]+href/i.test(html) && !/<path|<circle|<rect|<polygon/i.test(html); }
    else { const m = /url\(["']?([^"')]+)/.exec(getComputedStyle(el).backgroundImage); o.src = m ? abs(m[1]) : null; }
    const ev = home || /logo|brand/i.test((el.getAttribute('class') || '') + (el.getAttribute('alt') || '') + (el.getAttribute('src') || '') + (el.id || '') + (el.getAttribute('aria-label') || ''));
    return { o, el, ev, inBtn: !!el.closest('button,[role="button"]') };
  }).filter((x) => x.o.score >= 4 && !x.inBtn && (x.ev || x.o.rect.w >= 48)).sort((a, b) => b.o.score - a.o.score).slice(0, 6);
  logos.forEach((l, i) => l.el.setAttribute('data-mvs-logo', String(i)));
  const hints = { generator: meta('generator'), nextjs: !!document.querySelector('#__next,script#__NEXT_DATA__'), nuxt: !!document.querySelector('#__nuxt'), reactRoot: !!document.querySelector('#root,#app'), tailwindClasses: tailwind, shadowRoots, cookieOverlaysIgnored: overlays, elementsWalked: all.length, elementsCapped: all.length > 7000, backgroundImages: imgBg };
  return {
    title: document.title, lang: document.documentElement.lang || null, description: meta('description'), themeColor: meta('theme-color'), colorScheme: { meta: meta('color-scheme'), css: root.colorScheme }, ogImage: meta('og:image') && abs(meta('og:image')), twitterImage: meta('twitter:image') && abs(meta('twitter:image')), msTile: meta('msapplication-TileImage') && abs(meta('msapplication-TileImage')),
    pageBg, rootFontSize: root.fontSize, bodyFont: bodyCs.fontFamily, bodySize: bodyCs.fontSize, bodyColor: hx(toRGBA(bodyCs.color) || [0, 0, 0]), docHeight: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight),
    bg, fg, deco, border, svgFill, link, head, fonts, fontsByTag, radius, shadow, space, maxw, sizes, typeKey: Object.values(typeKey), pairs: Object.values(pairs), buttons: Object.values(btnKey), totalText, totalArea,
    loaded, sheets, toFetch, icons, fontLinks, preloads, manifestUrl, logos: logos.map((l) => l.o), hints,
  };
}
// second small in-page call: resolve custom properties on :root to final values and colours
function resolveVars(names) {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const ctx = cv.getContext('2d', { willReadFrequently: true });
  const root = getComputedStyle(document.documentElement); const out = {};
  const col = (v) => { ctx.fillStyle = '#010203'; ctx.fillStyle = v; if (ctx.fillStyle === '#010203' && !/#010203/i.test(v)) return null; ctx.clearRect(0, 0, 1, 1); ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; if (d[3] < 5) return null; return '#' + [d[0], d[1], d[2]].map((n) => n.toString(16).padStart(2, '0')).join(''); };
  for (const n of names) {
    const v = root.getPropertyValue(n).trim(); if (!v) continue; let hex = null;
    if (/^[\d.]+\s+[\d.]+%\s+[\d.]+%(\s*\/\s*[\d.%]+)?$/.test(v)) hex = col('hsl(' + v + ')');
    else if (/^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/.test(v)) hex = col('rgb(' + v.replace(/\s+/g, ',') + ')');
    else if (!/^[\d.]+(px|rem|em|%|s|ms)?$/.test(v) && v.length < 80 && !/[,]\s*[a-z-]+\s*$/i.test(v)) hex = col(v);
    out[n] = { value: v, hex };
  }
  return out;
}

// ---------- downloads ----------
async function download(url, base) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': TOKEN, accept: '*/*' }, signal: AbortSignal.timeout(15000), redirect: 'follow' });
    if (!res.ok) return { ok: false, http: res.status };
    const buf = Buffer.from(await res.arrayBuffer()); if (buf.length > 6e6) return { ok: false, error: 'larger than 6 MB' };
    const ct = (res.headers.get('content-type') || '').split(';')[0]; const ext = ({ 'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico', 'image/avif': 'avif' })[ct] || (new URL(url).pathname.match(/\.(svg|png|jpe?g|webp|gif|ico|avif)$/i) || [])[1] || 'bin';
    const file = base + '.' + ext.toLowerCase(); fs.writeFileSync(file, buf);
    return { ok: true, file: path.relative(OUT, file), bytes: buf.length, contentType: ct, dims: dims(buf, ext) };
  } catch (e) { return { ok: false, error: e.name === 'TimeoutError' ? 'timeout' : String(e.message || e).slice(0, 80) }; }
}
function dims(buf, ext) {
  try {
    if (buf.slice(1, 4).toString() === 'PNG') return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    if (buf.slice(0, 3).toString() === 'GIF') return [buf.readUInt16LE(6), buf.readUInt16LE(8)];
    if (buf[0] === 0xff && buf[1] === 0xd8) { let i = 2; while (i < buf.length) { if (buf[i] !== 0xff) { i++; continue; } const m = buf[i + 1]; if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)]; i += 2 + buf.readUInt16BE(i + 2); } }
    if (/svg/.test(ext)) { const s = buf.toString('utf8', 0, 2000); const vb = /viewBox\s*=\s*["']([\d.\s-]+)["']/.exec(s); if (vb) { const p = vb[1].trim().split(/\s+/).map(Number); return [p[2], p[3]]; } }
    if (buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) { const n = buf.readUInt16LE(4); let best = [0, 0]; for (let i = 0; i < n; i++) { const w = buf[6 + i * 16] || 256, h = buf[7 + i * 16] || 256; if (w > best[0]) best = [w, h]; } return best; }
  } catch {}
  return null;
}

// ---------- main ----------
const started = Date.now();
const report = { tool: TOKEN, url: target.href, date: new Date().toISOString(), viewport: [W, H], status: 'ok', gaps: [], conflicts: [] };
const gap = (s) => report.gaps.push(s);
const rb = await robots(target); report.robots = rb;
log('robots:', rb.status);
const browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--font-render-hinting=none'] });
report.browser = await browser.version();
const writeAndExit = (code) => { fs.writeFileSync(path.join(OUT, 'extract.json'), JSON.stringify(report, null, 2)); fs.writeFileSync(path.join(OUT, 'EXTRACT.md'), '# Site design extraction (stopped)\n\n- URL: ' + report.url + '\n- Status: **' + report.status + '**\n- Detail: ' + (report.detail || '') + '\n- robots.txt: ' + rb.status + '\n\nNothing was bypassed. Ask the owner for the files instead (logo, colours, fonts), or for an exported brand guide.\n'); return code; };
if (!rb.allowed) { await browser.close(); report.status = 'disallowed-by-robots'; report.detail = rb.status; log('STOP: ' + rb.status); process.exit(writeAndExit(3)); }
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome') + ' ' + TOKEN; await page.setUserAgent(ua); report.userAgent = ua;
let resp;
try { resp = await page.goto(target.href, { waitUntil: 'networkidle2', timeout: TIMEOUT }); }
catch (e) { try { resp = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: TIMEOUT }); gap('The page never went network-idle in ' + TIMEOUT / 1000 + ' s; measured after DOMContentLoaded plus a pause.'); await sleep(3000); } catch (e2) { await browser.close(); report.status = 'load-failed'; report.detail = String(e2.message).slice(0, 200); log('FAILED to load: ' + report.detail); process.exit(writeAndExit(4)); } }
report.http = resp ? resp.status() : null; report.finalUrl = page.url();
await sleep(1500);
const probe = await page.evaluate(() => ({ title: document.title, text: (document.body ? document.body.innerText : '').slice(0, 1500), len: (document.body ? document.body.innerText : '').length }));
const blockedTitle = /just a moment|attention required|access denied|are you (a )?(human|robot)|captcha|verify you are human|security check|403 forbidden|request blocked|pardon our interruption/i.test(probe.title);
const blockedBody = probe.len < 900 && /captcha|verify you are human|enable javascript and cookies|checking your browser|unusual traffic|access denied/i.test(probe.text);
if ([401, 403, 429, 503].includes(report.http) || blockedTitle || blockedBody) {
  await page.screenshot({ path: path.join(OUT, 'screenshots/blocked-page.png') }).catch(() => {});
  await browser.close(); report.status = 'blocked'; report.detail = 'HTTP ' + report.http + ', title "' + probe.title + '". The site refused or challenged an automated visit. I did not try to get around it.'; log('STOP: ' + report.detail); process.exit(writeAndExit(3));
}
const scrollAll = (fr) => fr.evaluate(async () => { const h = () => Math.max(document.body.scrollHeight, document.documentElement.scrollHeight); let y = 0; while (y < Math.min(h(), 14000)) { window.scrollTo(0, y); y += 600; await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); await new Promise((r) => setTimeout(r, 400)); });
await scrollAll(page);
let ctx = page.mainFrame(), framedUrl = null;
const mainLen = await page.evaluate(() => (document.body ? document.body.innerText.length : 0));
if (mainLen < 200) { let bestF = null, bestLen = 199; for (const f of page.frames()) { if (f === page.mainFrame() || !/^https?:/.test(f.url())) continue; try { const n = await f.evaluate(() => (document.body ? document.body.innerText.length : 0)); if (n > bestLen) { bestLen = n; bestF = f; } } catch {} } if (bestF) { ctx = bestF; framedUrl = bestF.url(); } }
if (framedUrl) { const rb2 = await robots(new URL(framedUrl)); if (!rb2.allowed) { await browser.close(); report.status = 'disallowed-by-robots'; report.detail = 'the content is a frame from ' + framedUrl + ': ' + rb2.status; log('STOP: ' + report.detail); process.exit(writeAndExit(3)); } await scrollAll(ctx); report.framedContent = framedUrl; gap('The visible content is a frame from another address (' + framedUrl + '). The numbers describe that frame; the outer page has almost no content of its own.'); }
const baseUrl = framedUrl ? new URL(framedUrl) : target;
await sleep(800);
await page.screenshot({ path: path.join(OUT, 'screenshots/above-the-fold.png') });
const data = await ctx.evaluate(collect, {});
const docH = data.docHeight; const cap = 12000;
try { await page.screenshot({ path: path.join(OUT, 'screenshots/full-page.png'), fullPage: docH <= cap, clip: docH > cap ? { x: 0, y: 0, width: W, height: cap } : undefined, captureBeyondViewport: true }); if (docH > cap) gap('Page is ' + docH + ' px tall; the full-page screenshot stops at ' + cap + ' px.'); } catch (e) { gap('Full-page screenshot failed: ' + String(e.message).slice(0, 80)); }
for (let i = 0; i < data.logos.length; i++) { try { await ctx.evaluate(() => window.scrollTo(0, 0)); const h = await ctx.$('[data-mvs-logo="' + i + '"]'); if (h) { await h.screenshot({ path: path.join(OUT, 'logos/rendered-' + (i + 1) + '.png') }); data.logos[i].renderedFile = 'logos/rendered-' + (i + 1) + '.png'; } } catch {} }

// ---------- stylesheets: custom properties, @font-face ----------
const texts = data.sheets.map((s) => ({ href: s.href, text: s.text }));
const fetched = []; const queue = [...new Set(data.toFetch)].slice(0, 30);
for (const h of queue) { try { const res = await fetch(h, { headers: { 'user-agent': TOKEN }, signal: AbortSignal.timeout(15000) }); if (res.ok) { const t = (await res.text()).slice(0, 3e6); texts.push({ href: h, text: t }); fetched.push(h);
  for (const m of t.matchAll(/@import\s+(?:url\()?["']?([^"')\s;]+)/g)) { if (queue.length < 40) { try { const u = new URL(m[1], h).href; if (!queue.includes(u)) queue.push(u); } catch {} } } } else gap('Stylesheet not readable (HTTP ' + res.status + '): ' + h); } catch (e) { gap('Stylesheet not readable (' + (e.name || 'error') + '): ' + h); } }
const fontFaces = new Map(), vars = []; let darkRules = 0, darkVars = 0;
for (const s of texts) {
  for (const rule of parseCss(s.text)) {
    const isDark = rule.at.some((a) => /prefers-color-scheme\s*:\s*dark/i.test(a)); if (isDark) darkRules++;
    if (/^@font-face/i.test(rule.selector)) { const d = Object.fromEntries(decls(rule.body).map(([k, v]) => [k.toLowerCase(), v])); const fam = (d['font-family'] || '').replace(/^["']|["']$/g, ''); if (!fam) continue; const urls = [...(d.src || '').matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => { try { return new URL(m[1], s.href.startsWith('http') ? s.href : baseUrl.href).href; } catch { return m[1]; } }).filter((u) => !u.startsWith('data:')); const k = fam + '|' + (d['font-weight'] || '400') + '|' + (d['font-style'] || 'normal'); if (!fontFaces.has(k)) fontFaces.set(k, { family: fam, weight: d['font-weight'] || '400', style: d['font-style'] || 'normal', display: d['font-display'] || null, src: urls.slice(0, 2), from: s.href }); continue; }
    if (rule.selector.startsWith('@')) continue;
    for (const [k, v] of decls(rule.body)) if (k.startsWith('--')) { vars.push({ name: k, value: v, selector: rule.selector.slice(0, 80), media: rule.at.join(' ').slice(0, 80), dark: isDark }); if (isDark) darkVars++; }
  }
}
const rootNames = [...new Set(vars.filter((v) => !v.dark && /(^|,)\s*(:root|html|body|:host|\*)\s*(,|$)/i.test(v.selector)).map((v) => v.name))].slice(0, 400);
const resolved = await ctx.evaluate(resolveVars, rootNames);
await browser.close();

// ---------- aggregate ----------
const sumW = (m) => Object.values(m).reduce((a, b) => a + b, 0);
const bgC = cluster(data.bg, 1.5), fgC = cluster(data.fg), brC = cluster(data.border), svC = cluster(data.svgFill), lkC = cluster(data.link), hdC = cluster(data.head);
const sumBg = sumW(data.bg), sumFg = sumW(data.fg), sumBr = sumW(data.border), sumSv = sumW(data.svgFill);
const rank = (cl, tot, n = 10) => cl.slice(0, n).map((c) => ({ hex: c.hex, share: share(c.weight, tot), merged: c.merged.slice(0, 4) }));
const colours = {
  pageBackground: { ...data.pageBg, origin: 'measured' },
  textColours: { origin: 'measured', note: 'share of visible text characters', list: rank(fgC, sumFg) },
  backgroundFills: { origin: 'measured', note: 'share of painted background area (flat colours only, gradients and images are not counted)', list: rank(bgC, sumBg) },
  borders: { origin: 'measured', list: rank(brC, sumBr, 6) },
  svgFills: { origin: 'measured', list: rank(svC, sumSv, 6) },
  linkColours: { origin: 'measured', list: rank(lkC, sumW(data.link), 4) },
  headingColours: { origin: 'measured', list: rank(hdC, sumW(data.head), 4) },
  buttons: data.buttons.sort((a, b) => b.n - a.n).slice(0, 6).map((b) => ({ ...b, origin: 'measured' })),
  themeColorMeta: data.themeColor ? { value: data.themeColor, origin: 'read' } : null,
};
const tokens = []; const seenTok = new Set();
for (const v of vars) { if (v.dark) continue; const r = resolved[v.name]; if (!r || seenTok.has(v.name)) continue; seenTok.add(v.name); tokens.push({ name: v.name, raw: v.value.slice(0, 90), resolved: r.value.slice(0, 60), hex: r.hex, selector: v.selector, origin: 'read (declaration) + measured (resolved by the browser)' }); }
const isScaleTok = (t) => /-scale-|--wp--preset--color|--bs-(blue|indigo|purple|pink|red|orange|yellow|green|teal|cyan|gray)/i.test(t.name) ? 1 : 0;
const colourTokens = tokens.filter((t) => t.hex && !/^--(tw-|radix-|chakra-|wp--preset--gradient|framer-)/i.test(t.name)).sort((a, b) => isScaleTok(a) - isScaleTok(b));
colours.cssCustomProperties = { origin: 'read', total: tokens.length, colourTokens: colourTokens.slice(0, 40), darkModeTokensDeclared: darkVars };
const seenHex = [...bgC, ...fgC, ...brC, ...svC, ...lkC, ...hdC, ...cluster(data.deco), ...data.buttons.map((b) => ({ hex: b.bg }))].map((x) => x.hex);
const seenOnPage = (h) => seenHex.some((x) => dE(x, h) < 4);
const acc = {};
const bump = (h, w, why) => { if (!isSat(h)) return; const k = Object.keys(acc).find((x) => dE(x, h) < 4) || h; acc[k] = acc[k] || { hex: k, score: 0, why: new Set() }; acc[k].score += w; acc[k].why.add(why); };
for (const b of data.buttons) bump(b.bg, 50 * b.n, 'button background');
for (const x of lkC) bump(x.hex, 12 * (x.weight / Math.max(1, sumW(data.link))) * 10, 'link colour');
for (const x of svC) bump(x.hex, 8 * (x.weight / Math.max(1, sumSv)) * 10, 'svg fill');
for (const x of bgC) bump(x.hex, 6 * (x.weight / Math.max(1, sumBg)) * 10 + 12, 'background fill');
for (const x of brC) bump(x.hex, 10 * (x.weight / Math.max(1, sumBr)), 'border colour');
for (const x of hdC) bump(x.hex, 10, 'heading colour');
for (const x of cluster(data.deco)) bump(x.hex, 12, 'underline or outline colour');
const tokBumped = new Set(); const notSeen = [];
for (const t of colourTokens) {
  if (/error|danger|warn|success|destructive|info|invalid|valid/i.test(t.name) || /-scale-|--wp--preset|--bs-(blue|indigo|purple|pink|red|orange|yellow|green|teal|cyan|gray)/i.test(t.name) || !isSat(t.hex)) continue;
  if (!seenOnPage(t.hex)) { notSeen.push({ name: t.name, hex: t.hex }); continue; }
  if (tokBumped.has(t.hex)) continue; tokBumped.add(t.hex); bump(t.hex, /primary|brand|accent|main/i.test(t.name) ? 15 : 5, 'named ' + t.name);
}
const accents = Object.values(acc).sort((a, b) => b.score - a.score).slice(0, 5).map((a) => ({ hex: a.hex, score: Math.round(a.score), seenAs: [...a.why], origin: 'inferred' }));
colours.declaredNotSeen = { origin: 'read', note: 'saturated colours declared as CSS variables but not seen on this page (framework defaults or other pages)', list: notSeen.slice(0, 8) };
colours.accentCandidates = accents;
const pageBg = data.pageBg.hex;
const surfTok = colourTokens.find((t) => /surface|card|panel|elevat|paper/i.test(t.name) && dE(t.hex, pageBg) > 1);
const surface = surfTok ? { hex: surfTok.hex, via: 'css token ' + surfTok.name } : (bgC.filter((c) => dE(c.hex, pageBg) > 3 && !isSat(c.hex) && c.weight / Math.max(1, sumBg) > 0.01).sort((a, b) => dE(a.hex, pageBg) - dE(b.hex, pageBg))[0] || null);
const mostText = fgC[0] ? fgC[0].hex : data.bodyColor;
const textTop = hdC[0] && ratio(hdC[0].hex, pageBg) >= 4.5 ? hdC[0].hex : mostText;
colours.roles = { origin: 'inferred', background: pageBg, surface: surface ? surface.hex : null, surfaceFrom: surface ? (surface.via || 'flat fill closest to the page background') : null, text: textTop, mutedText: dE(mostText, textTop) > 5 ? mostText : null, primary: accents[0] ? accents[0].hex : null, accent: accents[1] ? accents[1].hex : null };

const faces = [...fontFaces.values()];
const gFonts = data.fontLinks.filter((h) => /googleapis|bunny/.test(h)).flatMap((h) => { try { return new URL(h).searchParams.getAll('family').map((f) => f.split(':')[0]); } catch { return []; } });
const stackRank = Object.entries(data.fonts).sort((a, b) => b[1] - a[1]).map(([stack, w]) => ({ stack, share: share(w, data.totalText), first: firstFamily(stack) }));
const declared = new Set([...faces.map((f) => f.family.toLowerCase()), ...data.loaded.map((f) => f.family.toLowerCase()), ...gFonts.map((f) => f.toLowerCase())]);
const tagStack = (t) => { const m = data.fontsByTag[t]; if (!m) return null; const e = Object.entries(m).sort((a, b) => b[1] - a[1])[0]; return e ? { stack: e[0], first: firstFamily(e[0]) } : null; };
const fonts = {
  body: { ...(tagStack('p') || { stack: data.bodyFont, first: firstFamily(data.bodyFont) }), origin: 'measured' },
  headings: Object.fromEntries(['h1', 'h2', 'h3'].map((t) => [t, tagStack(t)]).filter(([, v]) => v)), headingsOrigin: 'measured',
  button: tagStack('button'), code: tagStack('code') || tagStack('pre'),
  stacksByTextShare: stackRank.slice(0, 6),
  declaredFontFaces: faces.slice(0, 40).map((f) => ({ ...f, origin: 'read' })), fontFaceTotal: faces.length,
  loadedByBrowser: [...new Map(data.loaded.map((f) => [f.family + f.weight + f.style, f])).values()].slice(0, 30).map((f) => ({ ...f, origin: 'measured' })),
  hostedLinks: data.fontLinks.map((h) => ({ url: h, origin: 'read' })), preloaded: data.preloads,
};
const usedFirst = [...new Set(stackRank.slice(0, 6).map((s) => s.first).filter(Boolean))];
fonts.usedFirstFamilies = usedFirst.map((f) => { const low = f.toLowerCase(); const hosted = declared.has(low) ? (gFonts.map((x) => x.toLowerCase()).includes(low) ? 'Google Fonts link' : 'page (@font-face / loaded)') : GENERIC.has(low) ? 'generic or system stack' : (SYSTEM.has(low) || SYSTEM_RE.test(low)) ? 'system font (not shipped by the site)' : 'unknown: not found in the CSS I could read, and not a common system font'; return { family: f, source: hosted, licence: gFonts.map((x) => x.toLowerCase()).includes(low) ? 'unknown: check before reuse (families served by Google Fonts are usually SIL OFL or Apache-2.0)' : 'unknown: check before reuse', origin: 'inferred' }; });

const tk = data.typeKey; const best = (tag) => tk.filter((t) => t.tag === tag).sort((a, b) => b.chars - a.chars)[0];
const scale = {}; for (const t of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'a', 'button', 'small', 'label']) { const b = best(t); if (b) scale[t] = { size: b.size + 'px', weight: b.weight, lineHeight: b.lineHeight, letterSpacing: b.letterSpacing, transform: b.transform, sample: b.sample }; }
const sizeRank = Object.entries(data.sizes).map(([s, w]) => ({ px: +s, share: share(w, data.totalText) })).sort((a, b) => b.share - a.share).slice(0, 8);
const typeScale = { origin: 'measured', rootFontSize: data.rootFontSize, body: { size: data.bodySize }, byTag: scale, mostUsedSizesByTextShare: sizeRank, ratioH1ToBody: scale.h1 && scale.p ? Math.round((parseFloat(scale.h1.size) / parseFloat(scale.p.size)) * 100) / 100 : null };

const rdTot = sumW(data.radius); const radius = Object.entries(data.radius).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([v, n]) => ({ value: v, share: share(n, rdTot) }));
const spEntries = Object.entries(data.space).map(([v, n]) => ({ px: +v, n })).sort((a, b) => b.n - a.n); const spTot = spEntries.reduce((a, b) => a + b.n, 0);
const mult = (m) => share(spEntries.filter((e) => e.px % m === 0).reduce((a, b) => a + b.n, 0), spTot);
const spacing = { origin: 'measured', mostUsedPx: spEntries.slice(0, 10).map((e) => ({ px: e.px, share: share(e.n, spTot) })), multipleOf4Share: mult(4), multipleOf8Share: mult(8), baseUnitGuess: mult(8) >= 70 ? '8 px grid (inferred)' : mult(4) >= 70 ? '4 px grid (inferred)' : 'no clear grid (inferred)' };
const shadows = Object.entries(data.shadow).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v, n]) => ({ value: v.slice(0, 120), n }));
const containers = Object.entries(data.maxw).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([v, n]) => ({ maxWidthPx: +v, n }));
const shape = { radius: { origin: 'measured', note: 'border-radius of boxes, buttons, inputs and images', list: radius }, spacing, shadows: { origin: 'measured', list: shadows }, containerMaxWidth: { origin: 'measured', list: containers } };

const pm = new Map(); for (const p of data.pairs) { const k = p.fg + '|' + p.bg + '|' + p.imageBehind; const e = pm.get(k); if (e) { e.chars += p.chars; if (!p.large) e.large = false; } else pm.set(k, { ...p }); }
const pairList = [...pm.values()].sort((a, b) => b.chars - a.chars);
const contrast = pairList.slice(0, 10).map((p) => { const r = ratio(p.fg, p.bg); const need = p.large ? 3 : 4.5; return { fg: p.fg, bg: p.bg, ratio: Math.round(r * 100) / 100, needs: need, aa: r >= need, textShare: share(p.chars, data.totalText), sample: p.sample, backgroundHasImage: p.imageBehind || r < 1.3, origin: 'measured' }; });

const logoOut = []; const dlJobs = [];
data.logos.forEach((l, i) => { const base = path.join(OUT, 'logos/candidate-' + (i + 1) + '-' + l.tag); if (l.svg && !l.usesSprite) { fs.writeFileSync(base + '.svg', l.svg.includes('xmlns') ? l.svg : l.svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')); logoOut.push({ kind: 'inline svg in page', rank: i + 1, file: path.relative(OUT, base + '.svg'), rendered: l.renderedFile, rect: l.rect, alt: l.alt, why: l.why, origin: 'read (markup) + measured (position)', note: 'currentColor and CSS-set fills may look different outside the page: check the rendered PNG' }); }
  else if (l.src) dlJobs.push(download(l.src, base).then((d) => logoOut.push({ kind: l.tag === 'img' ? 'img in page' : 'css background image', rank: i + 1, url: l.src, ...d, rendered: l.renderedFile, rect: l.rect, alt: l.alt, why: l.why, origin: 'read (URL) + measured (position)' })));
  else logoOut.push({ kind: 'svg that uses a sprite or has no downloadable source', rank: i + 1, usesSprite: true, rendered: l.renderedFile, rect: l.rect, alt: l.alt, why: l.why, origin: 'measured', note: 'only the rendered PNG is available' }); });
const metaLogos = []; const seenU = new Set();
const pushMeta = (kind, url, extra = {}) => { if (!url || seenU.has(url)) return; seenU.add(url); let foreign = false; try { const h = new URL(url).hostname.replace(/^www\./, ''); const b = baseUrl.hostname.replace(/^www\./, ''); foreign = !(h === b || h.endsWith('.' + b) || b.endsWith('.' + h)); } catch {} metaLogos.push({ kind, url, ...extra, ...(foreign ? { note: 'served from another host: may be the platform default, not the brand' } : {}) }); };
for (const ic of data.icons) pushMeta(ic.kind.includes('apple') ? 'apple-touch-icon' : ic.kind.includes('mask') ? 'mask-icon' : 'favicon', ic.url, { sizes: ic.sizes });
pushMeta('og:image', data.ogImage); pushMeta('twitter:image', data.twitterImage); pushMeta('ms tile image', data.msTile);
if (!data.icons.length) pushMeta('favicon (default /favicon.ico, may not exist)', new URL('/favicon.ico', baseUrl).href);
let man = null; if (data.manifestUrl) { try { const res = await fetch(data.manifestUrl, { headers: { 'user-agent': TOKEN }, signal: AbortSignal.timeout(10000) }); if (res.ok) { man = await res.json(); for (const ic of (man.icons || []).slice(0, 4)) pushMeta('manifest icon', new URL(ic.src, data.manifestUrl).href, { sizes: ic.sizes }); } } catch {} }
let mi = 0; for (const m of metaLogos.slice(0, 12)) { mi++; dlJobs.push(download(m.url, path.join(OUT, 'logos/meta-' + String(mi).padStart(2, '0') + '-' + m.kind.replace(/[^a-z0-9]+/gi, '-'))).then((d) => logoOut.push({ ...m, ...d, origin: 'read' }))); }
await Promise.all(dlJobs);
logoOut.sort((a, b) => (a.rank || 99) - (b.rank || 99));
if (man) colours.manifest = { name: man.name || man.short_name || null, themeColor: man.theme_color || null, backgroundColor: man.background_color || null, origin: 'read' };

// ---------- gaps and conflicts ----------
if (data.totalText < 200) gap('Very little text was visible (' + data.totalText + ' characters). The page may be an app shell that needs a login or user action; the numbers describe only what is shown.');
if (data.pageBg.from.startsWith('browser default')) gap('No page background is set; white is the browser default, so "background" is an assumption.');
if (data.hints.cookieOverlaysIgnored) gap(data.hints.cookieOverlaysIgnored + ' cookie or dialog overlay(s) were left out of the numbers, but they still show in the screenshots. I did not click anything.');
if (data.hints.shadowRoots) gap(data.hints.shadowRoots + ' open shadow root(s) were read; closed ones cannot be read.');
if (data.hints.elementsCapped) gap('The page has more than 7000 elements; only the first 7000 were measured.');
if (data.hints.backgroundImages > 5) gap(data.hints.backgroundImages + ' elements use gradients or background images. Their colours are not in the palette and text over them has no reliable contrast.');
if (darkRules || darkVars) gap('The CSS has ' + darkRules + ' dark-mode rule block(s) (prefers-color-scheme: dark) and ' + darkVars + ' dark-mode variable(s). Only the light appearance was measured.');
if (!logoOut.length) gap('No logo candidate found in the header or in the page icons.');
if (logoOut.some((l) => l.usesSprite)) gap('A logo uses an SVG sprite reference; only its rendered screenshot was saved.');
if (logoOut.filter((l) => l.ok === false).length) gap(logoOut.filter((l) => l.ok === false).length + ' icon or logo file(s) could not be downloaded (see extract.json).');
for (const c of contrast.filter((x) => !x.aa && !x.backgroundHasImage).slice(0, 4)) report.conflicts.push('Text ' + c.fg + ' on ' + c.bg + ' has contrast ' + c.ratio + ':1 (needs ' + c.needs + ':1) and covers ' + c.textShare + '% of the text (e.g. "' + c.sample + '").');
const hf = new Set(Object.values(fonts.headings).map((h) => h.first)); if (hf.size > 1) report.conflicts.push('Headings use more than one family: ' + [...hf].join(', ') + '.');
for (const f of fonts.usedFirstFamilies) if (f.source.startsWith('unknown')) report.conflicts.push('Font "' + f.family + '" is used but not found in the CSS I could read and is not a common system font (it may be declared inside a component or another origin, or the browser falls back to the next family in the stack).');
if (colours.backgroundFills.list.length + colours.svgFills.list.length > 18) report.conflicts.push('Many distinct fill colours: the palette is wide or inconsistent.');
if (colours.roles.primary && colourTokens.length) { const named = colourTokens.find((t) => /primary|brand/i.test(t.name) && !/error|danger|warn|success|destructive|info|invalid|valid|text-link|-scale-/i.test(t.name) && t.hex && isSat(t.hex) && seenOnPage(t.hex)); if (named && dE(named.hex, colours.roles.primary) > 12) report.conflicts.push('CSS token ' + named.name + ' (' + named.hex + ') differs from the most visible accent (' + colours.roles.primary + '). Ask the owner which one is the brand colour.'); }
gap('Measured on one page at ' + W + ' px wide, light appearance, no hover or focus states, no mobile layout. Other pages may differ.');
gap('Fonts are named, not licensed: the licence of every font is unknown until checked.');

Object.assign(report, { page: { title: data.title, lang: data.lang, description: data.description, finalUrl: report.finalUrl, http: report.http, docHeight: docH, hints: data.hints, colorScheme: data.colorScheme }, colours, fonts, typeScale, shape, contrast, logos: { fromPage: logoOut.filter((l) => l.rank), fromMeta: logoOut.filter((l) => !l.rank) }, stylesheets: { read: texts.length, fetched: fetched.length }, screenshots: { aboveTheFold: 'screenshots/above-the-fold.png', fullPage: 'screenshots/full-page.png' }, seconds: Math.round((Date.now() - started) / 100) / 10 });

// draft in the brand.json shape (NOT written to brand/; the owner confirms first)
const today = new Date().toISOString().slice(0, 10);
const prim = colours.roles.primary || textTop; const onPrim = ratio('#ffffff', prim) >= ratio('#000000', prim) ? '#FFFFFF' : '#000000';
const hd = fonts.headings.h1 || fonts.headings.h2 || fonts.body; const bd = fonts.body;
const srcOf = (fam) => (fonts.usedFirstFamilies.find((f) => f.family === fam) || {}).source || 'unknown';
const draft = { brand: data.title ? data.title.split(/[|\u2013\u2014-]/)[0].trim().slice(0, 40) : target.hostname, slug, version: 1, status: 'draft', extractedFrom: target.href, updated: today,
  palette: { primary: prim, accent: colours.roles.accent || prim, background: pageBg, ink: textTop, surface: colours.roles.surface || pageBg, onPrimary: onPrim },
  roles: { primary: 'inferred: most visible saturated colour (buttons, links, svg)', accent: 'inferred: second saturated colour', background: 'measured: page background', ink: 'measured: most used text colour', surface: 'inferred: largest other flat fill', onPrimary: 'inferred: black or white, whichever reads better on primary' },
  pairs: [{ fg: 'ink', bg: 'background', use: 'body text', min: 4.5 }, { fg: 'primary', bg: 'background', use: 'accent shapes', min: 3 }, { fg: 'ink', bg: 'surface', use: 'text on cards', min: 4.5 }, { fg: 'onPrimary', bg: 'primary', use: 'button labels', min: 4.5 }],
  type: { heading: { family: hd.first, weight: parseInt((scale.h1 || scale.h2 || {}).weight) || 700, license: 'UNKNOWN: check before reuse', source: srcOf(hd.first), checked: today }, body: { family: bd.first, weight: parseInt((scale.p || {}).weight) || 400, license: 'UNKNOWN: check before reuse', source: srcOf(bd.first), checked: today }, scale: 'measured: h1 ' + ((scale.h1 || {}).size || '?') + ', body ' + data.bodySize },
  logo: { file: (logoOut.find((l) => l.file && l.rank) || logoOut.find((l) => l.file) || {}).file || null, minSizePx: 32, clearSpace: 'to be decided with the owner', onBackgrounds: 'to be decided with the owner', notes: 'Original file extracted from the site. Do not redraw it.' },
  dos: [], donts: [], references: [{ what: 'Source site', why: 'extracted by ' + TOKEN, link: target.href }],
  gaps: report.gaps, conflicts: report.conflicts,
  changelog: [{ date: today, change: 'Draft extracted from ' + target.href + '; awaiting the owner', approvedBy: 'n/a (draft)' }] };
fs.writeFileSync(path.join(OUT, 'brand.draft.json'), JSON.stringify(draft, null, 2));
fs.writeFileSync(path.join(OUT, 'extract.json'), JSON.stringify(report, null, 2));

// ---------- markdown ----------
const B = String.fromCharCode(96);
const c = (s) => B + s + B;
const sw = (l) => l.map((x) => c(x.hex) + ' ' + x.share + '%' + (x.merged.length ? ' (merged ' + x.merged.length + ' near-duplicates)' : '')).join(', ') || 'none';
const md = [];
md.push('# Site design extraction: ' + (data.title || target.hostname));
md.push('');
md.push('- URL: ' + target.href + (report.finalUrl !== target.href ? ' (final: ' + report.finalUrl + ')' : ''));
md.push('- Date: ' + report.date + '  |  Browser: ' + report.browser + '  |  Viewport: ' + W + 'x' + H + '  |  HTTP ' + report.http + '  |  ' + report.seconds + ' s');
md.push('- robots.txt: ' + rb.status);
md.push('- Tags: **[read]** literal in the page or its CSS, **[measured]** computed or sampled from the rendered page, **[inferred]** my reading. Extraction only: nothing was redesigned.');
md.push('');
md.push('## Screenshots');
md.push('- Above the fold: ' + c('screenshots/above-the-fold.png') + '  |  Full page: ' + c('screenshots/full-page.png') + '  |  Contact sheet: ' + c('contact-sheet.png'));
md.push('');
md.push('## Colours');
md.push('- Page background [measured, from ' + data.pageBg.from + ']: ' + c(pageBg));
md.push('- Text colours [measured, share of characters]: ' + sw(colours.textColours.list.slice(0, 6)));
md.push('- Background fills [measured, share of painted area]: ' + sw(colours.backgroundFills.list.slice(0, 8)));
if (colours.svgFills.list.length) md.push('- SVG fills [measured]: ' + sw(colours.svgFills.list.slice(0, 6)));
if (colours.borders.list.length) md.push('- Borders [measured]: ' + sw(colours.borders.list.slice(0, 4)));
if (colours.linkColours.list.length) md.push('- Link colours [measured]: ' + sw(colours.linkColours.list));
if (colours.buttons.length) md.push('- Buttons [measured]: ' + colours.buttons.map((b) => c(b.bg) + ' with text ' + c(b.fg) + ', radius ' + b.radius + ' ("' + b.sample + '")').join('; '));
if (data.themeColor) md.push('- theme-color meta [read]: ' + c(data.themeColor));
md.push('- Inferred roles [inferred]: primary ' + c(colours.roles.primary || '?') + ', accent ' + c(colours.roles.accent || '?') + ', surface ' + c(colours.roles.surface || '?') + ', text ' + c(colours.roles.text) + (colours.roles.mutedText ? ', muted text ' + c(colours.roles.mutedText) : '') + ', background ' + c(pageBg));
md.push('- Accent candidates [inferred]: ' + (accents.map((a) => c(a.hex) + ' (' + a.seenAs.join(', ') + ')').join('; ') || 'none: the page looks monochrome'));
md.push('');
md.push('### CSS custom properties that are colours [read; value resolved by the browser]');
if (colourTokens.length) { md.push('| Name | Declared | Resolved |'); md.push('| --- | --- | --- |'); for (const t of colourTokens.slice(0, 30)) md.push('| ' + c(t.name) + ' | ' + t.raw.replace(/\|/g, '/') + ' | ' + c(t.hex) + ' |'); md.push(''); md.push(tokens.length + ' custom properties declared on :root, ' + colourTokens.length + ' resolve to colours.'); } else md.push('None found (' + tokens.length + ' custom properties on :root).');
md.push('');
md.push('## Fonts');
md.push('- Body [measured]: ' + c(fonts.body.stack));
for (const [t, v] of Object.entries(fonts.headings)) md.push('- ' + t + ' [measured]: ' + c(v.stack));
if (fonts.code) md.push('- Code [measured]: ' + c(fonts.code.stack));
md.push('- Families in use, with where they come from [inferred]:');
for (const f of fonts.usedFirstFamilies) md.push('  - ' + f.family + ': ' + f.source + '. Licence: unknown, check.');
if (fonts.hostedLinks.length) md.push('- Font hosting links [read]: ' + fonts.hostedLinks.map((h) => h.url).slice(0, 4).join(' ; '));
if (faces.length) md.push('- @font-face [read] (' + faces.length + ' total): ' + faces.slice(0, 8).map((f) => f.family + ' ' + f.weight + (f.style !== 'normal' ? ' ' + f.style : '')).join(', '));
md.push('- Loaded by the browser [measured]: ' + (fonts.loadedByBrowser.map((f) => f.family + ' ' + f.weight).slice(0, 10).join(', ') || 'none reported'));
md.push('');
md.push('## Type scale [measured]');
md.push('| Element | Size | Weight | Line height | Letter spacing | Sample |'); md.push('| --- | --- | --- | --- | --- | --- |');
for (const [t, v] of Object.entries(scale)) md.push('| ' + t + ' | ' + v.size + ' | ' + v.weight + ' | ' + v.lineHeight + ' | ' + v.letterSpacing + ' | ' + v.sample.replace(/\|/g, '/') + ' |');
md.push('- Root font size ' + data.rootFontSize + '; most used sizes: ' + sizeRank.slice(0, 5).map((s) => s.px + 'px ' + s.share + '%').join(', ') + (typeScale.ratioH1ToBody ? '; h1 is ' + typeScale.ratioH1ToBody + 'x body' : ''));
md.push('');
md.push('## Shape and spacing hints');
md.push('- Border radius [measured]: ' + (radius.map((r) => r.value + ' (' + r.share + '%)').join(', ') || 'none'));
md.push('- Spacing [measured]: most used ' + spacing.mostUsedPx.slice(0, 6).map((s) => s.px + 'px').join(', ') + '; ' + spacing.multipleOf8Share + '% are multiples of 8, ' + spacing.multipleOf4Share + '% of 4; ' + spacing.baseUnitGuess);
if (containers.length) md.push('- Content max-width [measured]: ' + containers.map((x) => x.maxWidthPx + 'px').join(', '));
if (shadows.length) md.push('- Shadows [measured]: ' + shadows.map((s) => c(s.value)).join('; '));
md.push('');
md.push('## Contrast of the main text/background pairs [measured, WCAG 2.1]');
md.push('| Text | Background | Ratio | Needs | Result | Text share | Example |'); md.push('| --- | --- | --- | --- | --- | --- | --- |');
for (const x of contrast) md.push('| ' + c(x.fg) + ' | ' + c(x.bg) + (x.backgroundHasImage ? ' (+image or hidden)' : '') + ' | ' + x.ratio + ' | ' + x.needs + ' | ' + (x.backgroundHasImage ? 'not reliable' : x.aa ? 'pass' : '**FAIL**') + ' | ' + x.textShare + '% | ' + x.sample.replace(/\|/g, '/') + ' |');
md.push('');
md.push('## Logo candidates');
for (const l of report.logos.fromPage) md.push('- #' + l.rank + ' ' + l.kind + ' [' + l.origin + ']: ' + (l.file ? c(l.file) : l.url || 'no file') + (l.ok === false ? ' (download failed: ' + (l.http || l.error) + ')' : '') + (l.rendered ? ', rendered ' + c(l.rendered) : '') + (l.dims ? ', ' + l.dims.join('x') : '') + ', at ' + l.rect.x + ',' + l.rect.y + ' size ' + l.rect.w + 'x' + l.rect.h + (l.alt ? ', alt "' + l.alt + '"' : ''));
if (!report.logos.fromPage.length) md.push('- None found in the header.');
md.push('- Icons and share images [read]:');
for (const l of report.logos.fromMeta) md.push('  - ' + l.kind + (l.sizes ? ' ' + l.sizes : '') + ': ' + (l.ok ? c(l.file) + ' ' + (l.dims ? l.dims.join('x') + ' ' : '') + '(' + Math.round(l.bytes / 1024) + ' KB)' : 'not downloaded (' + (l.http || l.error) + ')') + (l.note ? ' (' + l.note + ')' : '') + '  <' + l.url + '>');
md.push('');
md.push('## Gaps');
for (const g of report.gaps) md.push('- ' + g);
md.push('');
md.push('## Conflicts');
if (report.conflicts.length) for (const x of report.conflicts) md.push('- ' + x); else md.push('- None detected by the script. That does not mean there are none.');
md.push('');
md.push('## Next step');
md.push('Show this to the owner. Nothing goes into ' + c('brand/') + ' until they confirm. ' + c('brand.draft.json') + ' is a starting point in the brand book format, with unknown font licences marked.');
fs.writeFileSync(path.join(OUT, 'EXTRACT.md'), md.join('\n'));

// ---------- contact sheet ----------
if (!has('no-contact')) {
  const b64 = (f) => { try { const p = path.join(OUT, f); const ext = path.extname(f).slice(1).replace('jpg', 'jpeg').replace('svg', 'svg+xml').replace('ico', 'x-icon'); return 'data:image/' + ext + ';base64,' + fs.readFileSync(p).toString('base64'); } catch { return null; } };
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const sws = [...colours.backgroundFills.list.slice(0, 5), ...colours.textColours.list.slice(0, 3), ...colours.svgFills.list.slice(0, 2), ...accents.map((a) => ({ hex: a.hex, share: 'accent' }))].filter((x, i, a) => a.findIndex((y) => y.hex === x.hex) === i).slice(0, 12);
  const logoImgs = [...report.logos.fromPage.map((l) => l.rendered || l.file), ...report.logos.fromMeta.filter((l) => l.ok && /(png|jpg|svg|webp|ico)$/.test(l.file)).slice(0, 3).map((l) => l.file)].filter(Boolean).slice(0, 5).map(b64).filter(Boolean);
  const html = '<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:28px;width:1160px;background:#f6f5f2;color:#161616;font:14px/1.4 system-ui,sans-serif}h1{font-size:22px;margin:0 0 4px}small,.m{color:#666;font-size:12px}.row{display:flex;gap:24px;margin-top:20px}.col{flex:1}.sw{display:inline-block;width:92px;margin:0 8px 10px 0;vertical-align:top}.sw i{display:block;height:54px;border:1px solid #0003;border-radius:6px}.sw b{display:block;font:12px ui-monospace,monospace;margin-top:3px}img.shot{width:100%;border:1px solid #0003;border-radius:6px}table{border-collapse:collapse;font-size:12px;width:100%}td,th{padding:3px 6px;border-bottom:1px solid #0001;text-align:left}.lg{display:inline-flex;align-items:center;justify-content:center;width:150px;height:84px;margin:0 8px 8px 0;border:1px solid #0003;border-radius:6px}.lg img{max-width:130px;max-height:64px}.f{background:#fff;border-radius:6px;padding:8px 10px;margin-bottom:8px;border:1px solid #0002}.ok{color:#0a7a34}.no{color:#b00020;font-weight:700}</style>' +
    '<h1>' + esc(data.title || target.hostname) + '</h1><small>' + esc(target.href) + ' | extracted ' + esc(report.date.slice(0, 10)) + ' | ' + esc(TOKEN) + '. Not a redesign: what the site shows today.</small>' +
    '<div class="row"><div class="col" style="flex:1.3"><img class="shot" src="' + b64('screenshots/above-the-fold.png') + '"></div><div class="col"><b>Colours</b><div style="margin-top:8px">' + sws.map((x) => '<span class="sw"><i style="background:' + x.hex + '"></i><b>' + x.hex + '</b><span class="m">' + (x.share === 'accent' ? 'accent (inferred)' : x.share + '%') + '</span></span>').join('') + '</div><b>Logo candidates</b><div style="margin-top:8px">' + (logoImgs.length ? logoImgs.map((s, i) => '<span class="lg" style="background:' + (i % 2 ? '#222' : '#fff') + '"><img src="' + s + '"></span>').join('') : '<span class="m">none found</span>') + '</div></div></div>' +
    '<div class="row"><div class="col"><b>Fonts</b>' + [['body', fonts.body.stack], ...Object.entries(fonts.headings).map(([k, v]) => [k, v.stack])].map(([k, v]) => '<div class="f"><span class="m">' + esc(k) + '</span><br>' + esc(v) + '</div>').join('') + '<span class="m">' + esc(fonts.usedFirstFamilies.map((f) => f.family + ': ' + f.source).join(' | ')) + '</span></div>' +
    '<div class="col"><b>Type scale</b><table><tr><th>el</th><th>size</th><th>weight</th><th>line</th></tr>' + Object.entries(scale).slice(0, 8).map(([t, v]) => '<tr><td>' + t + '</td><td>' + v.size + '</td><td>' + v.weight + '</td><td>' + v.lineHeight + '</td></tr>').join('') + '</table><p class="m">radius ' + esc(radius.slice(0, 3).map((r) => r.value).join(', ')) + ' | ' + esc(spacing.baseUnitGuess) + '</p></div>' +
    '<div class="col"><b>Contrast (text on background)</b><table><tr><th>text</th><th>bg</th><th>ratio</th><th></th></tr>' + contrast.slice(0, 6).map((x) => '<tr><td><span style="color:' + x.fg + ';background:' + x.bg + ';padding:0 4px">Aa</span> ' + x.fg + '</td><td>' + x.bg + '</td><td>' + x.ratio + '</td><td class="' + (x.aa ? 'ok' : 'no') + '">' + (x.backgroundHasImage ? '?' : x.aa ? 'pass' : 'FAIL') + '</td></tr>').join('') + '</table></div></div>' +
    '<p class="m" style="margin-top:16px">Gaps: ' + esc(report.gaps.slice(0, 3).join(' | ')) + '</p>';
  const br2 = await puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  const pg = await br2.newPage(); await pg.setViewport({ width: 1216, height: 800 }); await pg.setContent(html, { waitUntil: 'load' });
  await pg.screenshot({ path: path.join(OUT, 'contact-sheet.png'), fullPage: true }); await br2.close();
}
log('OK ' + OUT); log('  EXTRACT.md  extract.json  brand.draft.json  contact-sheet.png  screenshots/  logos/');
log('  gaps: ' + report.gaps.length + ', conflicts: ' + report.conflicts.length + ', ' + report.seconds + ' s');
