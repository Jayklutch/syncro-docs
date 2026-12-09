// Document viewer with markup: PDF (via pdf.js) and images.
// Markups are stored separately from the file (the original PDF is never changed),
// in page-relative coordinates so they line up at any zoom level or screen size.
import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';
import { api, esc, fmtWhen, toast } from './api.js';
import { icon } from './icons.js';
import { h, openModal, promptDialog, confirmDialog, actionMenu } from './ui.js';
import { editTags } from './tags.js';
import { STAMP_GROUPS, STAMPS, stampSvg, stampBox } from './stamps.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#f59e0b', '#111827', '#a21caf'];
const HL_COLORS = ['#facc15', '#4ade80', '#60a5fa', '#f472b6'];
const WIDTHS = { s: 2, m: 4, l: 7 };          // stroke width, screen px at time of drawing
const HL_WIDTHS = { s: 10, m: 18, l: 28 };
const TEXT_SIZES = { s: 13, m: 18, l: 26 };
const STAMP_SIZES = { s: 22, m: 30, l: 42 };
const SHAPES = [
  { id: 'line', label: 'Line', short: 'Line' }, { id: 'arrow', label: 'Arrow', short: 'Arrow' },
  { id: 'rect', label: 'Rectangle', short: 'Box' }, { id: 'ellipse', label: 'Ellipse', short: 'Ellipse' },
  { id: 'cloud', label: 'Revision cloud', short: 'Cloud' },
];
const DRAW_TOOLS = new Set(['pen', 'highlight', 'shape', 'text', 'stamp', 'comment']);
const MAX_CANVAS_PIXELS = 12e6;   // stay under mobile Safari's canvas memory limits
const MIN_ZOOM = 0.25, MAX_ZOOM = 10;

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const loadPref = (k, d) => { try { return JSON.parse(localStorage.getItem('sd_' + k)) ?? d; } catch { return d; } };
const savePref = (k, v) => { try { localStorage.setItem('sd_' + k, JSON.stringify(v)); } catch { /* private mode */ } };

function distToSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

export async function openViewer(root, docId, { me, onBack, onMore }) {
  const el = h(`<div class="viewer tool-pan">
    <header class="vbar">
      <button class="icon-btn back" aria-label="Back to files">${icon('back')}</button>
      <div class="vtitle"><span class="vname">Loading…</span><span class="vsub"></span></div>
      <button class="icon-btn tags-btn" aria-label="Tags">${icon('tag')}</button>
      <button class="icon-btn comments-btn" aria-label="Comments">${icon('comment')}<span class="dot-count" hidden></span></button>
      <button class="icon-btn more-btn" aria-label="More">${icon('more')}</button>
    </header>
    <div class="vscroll"><div class="vpages"></div></div>
    <div class="pageind" hidden></div>
    <div class="zoomctl">
      <button class="icon-btn" data-z="out" aria-label="Zoom out">${icon('zoomOut', 20)}</button>
      <button class="icon-btn zlabel" data-z="fit" aria-label="Fit width">100%</button>
      <button class="icon-btn" data-z="in" aria-label="Zoom in">${icon('zoomIn', 20)}</button>
    </div>
    <div class="selbar" hidden></div>
    <nav class="vtools" aria-label="Markup tools">
      <button data-tool="pan" title="Scroll & zoom (H)">${icon('hand')}<span>Move</span></button>
      <button data-tool="select" title="Select markups (V)">${icon('select')}<span>Select</span></button>
      <button data-tool="pen" title="Pen (P)">${icon('pen')}<span>Pen</span></button>
      <button data-tool="highlight" title="Highlighter (L)">${icon('highlight')}<span>Highlight</span></button>
      <button data-tool="shape" title="Shapes (S)">${icon('rect')}<span>Shape</span></button>
      <button data-tool="text" title="Text (T)">${icon('text')}<span>Text</span></button>
      <button data-tool="stamp" title="Stamps (K)">${icon('stamp')}<span>Stamp</span></button>
      <button data-tool="comment" title="Comment (C)">${icon('comment')}<span>Comment</span></button>
      <span class="sep"></span>
      <button class="style-btn" title="Colour & size"><span class="swatch"></span><span>Style</span></button>
      <button class="undo-btn" title="Undo (Ctrl+Z)" disabled>${icon('undo')}<span>Undo</span></button>
    </nav>
    <aside class="cpanel" hidden>
      <div class="cpanel-head"><h2>Comments</h2>
        <label class="check sm"><input type="checkbox" class="show-resolved"> Resolved</label>
        <button class="icon-btn cclose" aria-label="Close comments">${icon('x')}</button></div>
      <div class="cpanel-list"></div>
    </aside>
  </div>`);
  root.appendChild(el);

  const $ = (s) => el.querySelector(s);
  const scroller = $('.vscroll');
  const pagesEl = $('.vpages');

  const S = {
    doc: null, pdf: null, kind: 'pdf', pages: [], fit: 1, zoom: 1,
    tool: 'pan', shape: loadPref('shape', 'rect'), stamp: loadPref('stamp', 'cam'),
    style: loadPref('style', { color: COLORS[0], hl: HL_COLORS[0], size: 'm' }),
    annots: new Map(), comments: [], selected: null, undo: [], showResolved: false,
    destroyed: false, drawing: null, pinch: null, touches: 0,
  };
  const scale = () => S.fit * S.zoom;

  // ---------- load ----------
  try {
    S.doc = (await api(`/api/documents/${docId}`)).document;
  } catch (e) {
    $('.vname').textContent = e.message;
    $('.back').addEventListener('click', () => onBack(S.doc));
    return () => el.remove();
  }
  renderTitle();

  const fileUrl = `/api/documents/${docId}/file`;
  if (S.doc.mime === 'application/pdf') {
    S.kind = 'pdf';
    try {
      S.pdf = await pdfjsLib.getDocument({
        url: fileUrl, withCredentials: true, isEvalSupported: false,
        rangeChunkSize: 262144, disableAutoFetch: true,
        cMapUrl: '/vendor/pdfjs-cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs-fonts/',
      }).promise;
    } catch (e) {
      pagesEl.innerHTML = `<div class="vmsg">Couldn't open this PDF (${esc(e.message)}). <a href="${fileUrl}?download=1">Download it</a> instead.</div>`;
    }
    if (S.pdf) {
      for (let n = 1; n <= S.pdf.numPages; n++) {
        const page = await S.pdf.getPage(n);
        const vp = page.getViewport({ scale: 1 });
        S.pages.push(makePage(n, vp.width, vp.height));
        if (S.destroyed) return () => {};
      }
    }
  } else if (S.doc.mime.startsWith('image/')) {
    S.kind = 'img';
    const img = new Image();
    img.decoding = 'async';
    img.src = fileUrl;
    try { await img.decode(); } catch { /* handled below */ }
    if (img.naturalWidth) {
      const p = makePage(1, img.naturalWidth, img.naturalHeight);
      img.className = 'pimg';
      img.alt = S.doc.name;
      p.el.prepend(img);
      S.pages.push(p);
    } else {
      pagesEl.innerHTML = `<div class="vmsg">Couldn't display this image. <a href="${fileUrl}?download=1">Download it</a>.</div>`;
    }
  } else {
    S.kind = 'other';
    pagesEl.innerHTML = `<div class="vmsg">${icon('file', 40)}<p>This file type can't be previewed or marked up in the browser.</p>
      <a class="btn primary" href="${fileUrl}?download=1">${icon('download', 18)} Download ${esc(S.doc.name)}</a></div>`;
    el.classList.add('no-markup');
  }

  // ---------- pages ----------
  function makePage(n, W, H) {
    const pel = h(`<div class="page" data-n="${n}"><svg class="ann" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg"></svg><div class="pins"></div></div>`);
    pagesEl.appendChild(pel);
    return { n, W, H, el: pel, svg: pel.querySelector('svg'), pins: pel.querySelector('.pins'), canvas: null, renderedScale: 0, task: null, visible: false };
  }

  function computeFit() {
    if (!S.pages.length) return;
    const maxW = Math.max(...S.pages.map((p) => p.W));
    const avail = scroller.clientWidth - (window.innerWidth < 700 ? 12 : 48);
    S.fit = Math.max(0.05, avail / maxW);
  }

  function layout() {
    const s = scale();
    for (const p of S.pages) {
      p.el.style.width = `${p.W * s}px`;
      p.el.style.height = `${p.H * s}px`;
    }
    $('.zlabel').textContent = `${Math.round(S.zoom * 100)}%`;
    for (const p of S.pages) if (p.visible) renderPage(p);
  }

  async function renderPage(p) {
    if (S.kind !== 'pdf') return;
    const s = scale();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    let rs = s * dpr;
    if (p.W * p.H * rs * rs > MAX_CANVAS_PIXELS) rs = Math.sqrt(MAX_CANVAS_PIXELS / (p.W * p.H));
    if (Math.abs(p.renderedScale - rs) < 0.001 && p.canvas) return;
    if (p.task) { p.task.cancel(); p.task = null; }
    const want = rs;
    p.pendingScale = want;
    try {
      const page = await S.pdf.getPage(p.n);
      if (p.pendingScale !== want || S.destroyed) return;
      const vp = page.getViewport({ scale: want });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      c.className = 'pcanvas';
      p.task = page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp });
      await p.task.promise;
      p.task = null;
      if (p.pendingScale !== want || S.destroyed) return;
      if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); }
      p.el.prepend(c);
      p.canvas = c;
      p.renderedScale = want;
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') console.warn('render failed', p.n, e);
    }
  }

  function freePage(p) {
    if (p.task) { p.task.cancel(); p.task = null; }
    p.pendingScale = 0;
    if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas.remove(); p.canvas = null; }
    p.renderedScale = 0;
  }

  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const p = S.pages[+en.target.dataset.n - 1];
      if (!p) continue;
      p.visible = en.isIntersecting;
      if (p.visible) renderPage(p);
      else setTimeout(() => { if (!p.visible) freePage(p); }, 1500);
    }
  }, { root: scroller, rootMargin: '150% 0px' });

  // ---------- zoom ----------
  function setZoom(z, cx, cy) {
    // Keep the content point under (cx, cy) — viewport coords — in place.
    z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
    const r = scroller.getBoundingClientRect();
    if (cx === undefined) { cx = r.left + r.width / 2; cy = r.top + r.height / 2; }
    const ox = scroller.scrollLeft + (cx - r.left);
    const oy = scroller.scrollTop + (cy - r.top);
    const ratio = z / S.zoom;
    S.zoom = z;
    layout();
    scroller.scrollLeft = ox * ratio - (cx - r.left);
    scroller.scrollTop = oy * ratio - (cy - r.top);
  }

  el.querySelector('.zoomctl').addEventListener('click', (e) => {
    const b = e.target.closest('[data-z]');
    if (!b) return;
    if (b.dataset.z === 'in') setZoom(S.zoom * 1.3);
    else if (b.dataset.z === 'out') setZoom(S.zoom / 1.3);
    else { setZoom(1); }
  });

  scroller.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(S.zoom * Math.exp(-e.deltaY * 0.0025), e.clientX, e.clientY);
  }, { passive: false });

  // Two-finger pinch zoom + pan (works in every tool).
  const mid = (t) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scroller.addEventListener('touchstart', (e) => {
    S.touches = e.touches.length;
    if (e.touches.length === 2) {
      e.preventDefault();
      abortDrawing();
      const r = scroller.getBoundingClientRect();
      const m = mid(e.touches);
      S.pinch = { d0: dist(e.touches), m0: m, f: 1, m: m, ox: scroller.scrollLeft + m[0] - r.left, oy: scroller.scrollTop + m[1] - r.top };
      pagesEl.style.transformOrigin = `${S.pinch.ox}px ${S.pinch.oy}px`;
    }
  }, { passive: false });
  scroller.addEventListener('touchmove', (e) => {
    if (!S.pinch || e.touches.length < 2) return;
    e.preventDefault();
    const P = S.pinch;
    P.m = mid(e.touches);
    P.f = Math.min(MAX_ZOOM / S.zoom, Math.max(MIN_ZOOM / S.zoom, dist(e.touches) / P.d0));
    pagesEl.style.transform = `translate(${P.m[0] - P.m0[0]}px, ${P.m[1] - P.m0[1]}px) scale(${P.f})`;
  }, { passive: false });
  const endPinch = (e) => {
    S.touches = e.touches.length;
    if (!S.pinch || e.touches.length >= 2) return;
    const P = S.pinch;
    S.pinch = null;
    pagesEl.style.transform = '';
    const r = scroller.getBoundingClientRect();
    S.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, S.zoom * P.f));
    layout();
    scroller.scrollLeft = P.ox * P.f - (P.m[0] - r.left);
    scroller.scrollTop = P.oy * P.f - (P.m[1] - r.top);
  };
  scroller.addEventListener('touchend', endPinch);
  scroller.addEventListener('touchcancel', endPinch);

  // Page indicator
  let indTimer;
  scroller.addEventListener('scroll', () => {
    if (S.pages.length < 2) return;
    const top = scroller.scrollTop + scroller.clientHeight / 3;
    let cur = 1;
    for (const p of S.pages) { if (p.el.offsetTop <= top) cur = p.n; else break; }
    const ind = $('.pageind');
    ind.textContent = `${cur} / ${S.pages.length}`;
    ind.hidden = false;
    clearTimeout(indTimer);
    indTimer = setTimeout(() => { ind.hidden = true; }, 1400);
  }, { passive: true });

  const onResize = () => {
    const oldFit = S.fit;
    computeFit();
    if (Math.abs(oldFit - S.fit) > 0.001) layout();
  };
  window.addEventListener('resize', onResize);

  // ---------- markup rendering ----------
  function pageAnnots(n) {
    const out = [];
    for (const a of S.annots.values()) if (a.page === n) out.push(a);
    return out.sort((a, b) => (a.type === 'highlight' ? 0 : 1) - (b.type === 'highlight' ? 0 : 1) || (a.created_at || '').localeCompare(b.created_at || ''));
  }

  function smoothPath(pts) {
    if (pts.length === 1) return `M${pts[0][0]} ${pts[0][1]}l0.01 0`;
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      d += `Q${pts[i][0]} ${pts[i][1]} ${mx} ${my}`;
    }
    const l = pts[pts.length - 1];
    return d + `L${l[0]} ${l[1]}`;
  }

  function cloudPath(x0, y0, x1, y1, r) {
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
    let d = `M${x0} ${y0}`;
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const L = Math.hypot(bx - ax, by - ay);
      const n = Math.max(1, Math.round(L / (2 * r)));
      const ra = L / n / 2;
      for (let k = 1; k <= n; k++) d += `A${ra} ${ra} 0 0 1 ${ax + (bx - ax) * k / n} ${ay + (by - ay) * k / n}`;
    }
    return d + 'Z';
  }

  // Annotation geometry in page points
  function geom(a, p) {
    const d = a.data, W = p.W, H = p.H;
    const P = (q) => [q[0] * W, q[1] * H];
    switch (a.type) {
      case 'pen': case 'highlight': return { pts: d.points.map(P) };
      case 'line': case 'arrow': return { pts: [P(d.a), P(d.b)] };
      case 'rect': case 'ellipse': case 'cloud': {
        const [ax, ay] = P(d.a), [bx, by] = P(d.b);
        return { box: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)] };
      }
      case 'text': {
        const [x, y] = P(d.p);
        const lines = String(d.text).split('\n');
        const w = Math.max(...lines.map((l) => l.length)) * d.size * 0.56;
        return { box: [x, y, x + w, y + lines.length * d.size * 1.22], lines, x, y };
      }
      case 'stamp': {
        const [x, y] = P(d.p);
        const b = stampBox(d.stamp, d.size);
        return { box: [x - b.w / 2, y - b.h / 2, x + b.w / 2, y + b.h / 2], x, y };
      }
      default: return { box: [0, 0, 0, 0] };
    }
  }

  function bbox(a, p) {
    const g = geom(a, p);
    if (g.box) return g.box;
    const xs = g.pts.map((q) => q[0]), ys = g.pts.map((q) => q[1]);
    const pad = (a.data.w || 0) / 2;
    return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
  }

  function annotSvg(a, p) {
    const d = a.data;
    const g = geom(a, p);
    const c = esc(d.color || '#e11d48');
    const common = `stroke="${c}" stroke-width="${d.w}" fill="none" stroke-linecap="round" stroke-linejoin="round"`;
    let inner = '';
    switch (a.type) {
      case 'pen': inner = `<path d="${smoothPath(g.pts)}" ${common}/>`; break;
      case 'highlight': inner = `<path d="${smoothPath(g.pts)}" ${common} stroke-opacity="0.38" style="mix-blend-mode:multiply"/>`; break;
      case 'line': inner = `<line x1="${g.pts[0][0]}" y1="${g.pts[0][1]}" x2="${g.pts[1][0]}" y2="${g.pts[1][1]}" ${common}/>`; break;
      case 'arrow': {
        const [[x1, y1], [x2, y2]] = g.pts;
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const hl = Math.max(d.w * 4.5, 6);
        const hx = (s) => x2 - hl * Math.cos(ang + s * 0.45), hy = (s) => y2 - hl * Math.sin(ang + s * 0.45);
        const bx = x2 - hl * 0.8 * Math.cos(ang), by = y2 - hl * 0.8 * Math.sin(ang);
        inner = `<line x1="${x1}" y1="${y1}" x2="${bx}" y2="${by}" ${common}/><path d="M${x2} ${y2}L${hx(1)} ${hy(1)}L${hx(-1)} ${hy(-1)}Z" fill="${c}" stroke="${c}" stroke-width="${d.w * 0.6}" stroke-linejoin="round"/>`;
        break;
      }
      case 'rect': { const [x0, y0, x1, y1] = g.box; inner = `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" ${common}/>`; break; }
      case 'ellipse': { const [x0, y0, x1, y1] = g.box; inner = `<ellipse cx="${(x0 + x1) / 2}" cy="${(y0 + y1) / 2}" rx="${(x1 - x0) / 2}" ry="${(y1 - y0) / 2}" ${common}/>`; break; }
      case 'cloud': { const [x0, y0, x1, y1] = g.box; if (x1 - x0 > 0.5 && y1 - y0 > 0.5) inner = `<path d="${cloudPath(x0, y0, x1, y1, d.r || d.w * 4)}" ${common}/>`; break; }
      case 'text':
        inner = `<text font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-weight="600" font-size="${d.size}" fill="${c}" stroke="#fff" stroke-width="${d.size * 0.22}" stroke-linejoin="round" style="paint-order:stroke">${g.lines.map((l, i) => `<tspan x="${g.x}" y="${g.y + d.size * (0.92 + i * 1.22)}">${esc(l) || ' '}</tspan>`).join('')}</text>`;
        break;
      case 'stamp': inner = stampSvg(d.stamp, g.x, g.y, d.size, d.color); break;
      default: break;
    }
    return `<g data-id="${esc(a.id)}">${inner}</g>`;
  }

  function renderAnnots(p) {
    let html = pageAnnots(p.n).map((a) => annotSvg(a, p)).join('');
    const sel = S.selected && S.annots.get(S.selected);
    if (sel && sel.page === p.n) {
      const [x0, y0, x1, y1] = bbox(sel, p);
      const pad = 6 / scale();
      html += `<rect class="selbox" x="${x0 - pad}" y="${y0 - pad}" width="${x1 - x0 + 2 * pad}" height="${y1 - y0 + 2 * pad}" fill="rgba(37,99,235,0.06)" stroke="#2563eb" stroke-width="${1.5 / scale()}" stroke-dasharray="${5 / scale()} ${4 / scale()}"/>`;
    }
    p.svg.innerHTML = html;
  }
  const renderAllAnnots = () => S.pages.forEach(renderAnnots);

  function hitTest(p, pt, tol) {
    const list = pageAnnots(p.n).reverse();
    for (const a of list) {
      const g = geom(a, p);
      if (g.pts) {
        const reach = tol + (a.data.w || 0) / 2;
        if (g.pts.length === 1 && Math.hypot(pt[0] - g.pts[0][0], pt[1] - g.pts[0][1]) <= reach) return a;
        for (let i = 0; i < g.pts.length - 1; i++) if (distToSeg(pt, g.pts[i], g.pts[i + 1]) <= reach) return a;
      } else {
        const [x0, y0, x1, y1] = g.box;
        if (pt[0] >= x0 - tol && pt[0] <= x1 + tol && pt[1] >= y0 - tol && pt[1] <= y1 + tol) return a;
      }
    }
    return null;
  }

  // ---------- markup persistence + undo ----------
  async function saveNew(a, { record = true } = {}) {
    S.annots.set(a.id, a);
    renderAnnots(S.pages[a.page - 1]);
    if (record) pushUndo({ kind: 'add', id: a.id });
    try {
      const r = await api(`/api/documents/${docId}/annotations`, { method: 'POST', body: { id: a.id, page: a.page, type: a.type, data: a.data } });
      S.annots.set(a.id, r.annotation);
    } catch (e) {
      S.annots.delete(a.id);
      renderAnnots(S.pages[a.page - 1]);
      toast(`Markup not saved: ${e.message}`, 'error');
    }
  }

  async function saveUpdate(a, beforeData, { record = true } = {}) {
    if (record) pushUndo({ kind: 'upd', id: a.id, before: beforeData });
    renderAnnots(S.pages[a.page - 1]);
    try { await api(`/api/annotations/${a.id}`, { method: 'PATCH', body: { data: a.data } }); } catch (e) { toast(`Change not saved: ${e.message}`, 'error'); }
  }

  async function removeAnnot(id, { record = true } = {}) {
    const a = S.annots.get(id);
    if (!a) return;
    S.annots.delete(id);
    if (S.selected === id) select(null);
    renderAnnots(S.pages[a.page - 1]);
    if (record) pushUndo({ kind: 'del', annot: a });
    try { await api(`/api/annotations/${id}`, { method: 'DELETE' }); } catch (e) { toast(`Delete not saved: ${e.message}`, 'error'); }
  }

  function pushUndo(op) {
    S.undo.push(op);
    if (S.undo.length > 100) S.undo.shift();
    $('.undo-btn').disabled = false;
  }

  async function undo() {
    const op = S.undo.pop();
    $('.undo-btn').disabled = !S.undo.length;
    if (!op) return;
    if (op.kind === 'add') await removeAnnot(op.id, { record: false });
    else if (op.kind === 'del') await saveNew({ ...op.annot }, { record: false });
    else if (op.kind === 'upd') {
      const a = S.annots.get(op.id);
      if (a) { a.data = op.before; await saveUpdate(a, null, { record: false }); }
    }
  }

  // ---------- selection ----------
  function select(id) {
    const prev = S.selected && S.annots.get(S.selected);
    S.selected = id;
    if (prev) renderAnnots(S.pages[prev.page - 1]);
    const a = id && S.annots.get(id);
    if (a) renderAnnots(S.pages[a.page - 1]);
    renderSelbar();
  }

  function renderSelbar() {
    const bar = $('.selbar');
    const a = S.selected && S.annots.get(S.selected);
    if (!a) { bar.hidden = true; return; }
    const colors = a.type === 'highlight' ? HL_COLORS : COLORS;
    bar.innerHTML = `
      <span class="sel-who">${esc(a.author_name || 'You')}${a.created_at ? ` · ${fmtWhen(a.created_at)}` : ''}</span>
      ${colors.map((c) => `<button class="cdot ${a.data.color === c ? 'on' : ''}" data-c="${c}" style="background:${c}" aria-label="Colour"></button>`).join('')}
      ${a.type === 'text' ? `<button class="icon-btn" data-act="edit" aria-label="Edit text">${icon('edit', 20)}</button>` : ''}
      <button class="icon-btn danger" data-act="del" aria-label="Delete markup">${icon('trash', 20)}</button>`;
    bar.hidden = false;
  }

  $('.selbar').addEventListener('click', async (e) => {
    const a = S.selected && S.annots.get(S.selected);
    if (!a) return;
    const dot = e.target.closest('[data-c]');
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (dot) {
      const before = structuredClone(a.data);
      a.data = { ...a.data, color: dot.dataset.c };
      await saveUpdate(a, before);
      renderSelbar();
    } else if (act === 'del') {
      removeAnnot(a.id);
    } else if (act === 'edit') {
      const t = await promptDialog('Edit text', { value: a.data.text, multiline: true });
      if (t) { const before = structuredClone(a.data); a.data = { ...a.data, text: t.slice(0, 2000) }; saveUpdate(a, before); }
    }
  });

  // ---------- tools ----------
  function setTool(t) {
    S.tool = t;
    el.className = `viewer tool-${t}${S.kind === 'other' ? ' no-markup' : ''}`;
    el.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
    if (t !== 'select') select(null);
    const shapeBtn = el.querySelector('[data-tool="shape"]');
    shapeBtn.querySelector('svg').outerHTML = icon(S.shape);
    shapeBtn.querySelector('span').textContent = SHAPES.find((s) => s.id === S.shape)?.short || 'Shape';
    updateSwatch();
  }

  function updateSwatch() {
    const sw = $('.swatch');
    const c = S.tool === 'highlight' ? S.style.hl : S.style.color;
    sw.style.background = c;
    sw.dataset.size = S.style.size;
  }

  el.querySelector('.vtools').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.classList.contains('undo-btn')) return undo();
    if (b.classList.contains('style-btn')) return openStyle(b);
    const t = b.dataset.tool;
    if (t === 'shape') return pickShape(b);
    if (t === 'stamp') return pickStamp();
    setTool(t);
  });

  function pickShape(anchor) {
    actionMenu(anchor, SHAPES.map((s) => ({
      icon: s.id, label: s.label,
      onClick: () => { S.shape = s.id; savePref('shape', s.id); setTool('shape'); },
    })), 'Shape');
  }

  function pickStamp() {
    const box = h(`<div class="stamp-pick">${STAMP_GROUPS.map((g) => `
      <div class="lbl">${esc(g.name)}</div>
      <div class="stamp-grid">${g.stamps.map((s) => `
        <button class="stamp-opt ${S.stamp === s.id ? 'on' : ''}" data-s="${s.id}" title="${esc(s.title)}">
          <svg viewBox="-34 -22 68 44" width="68" height="44">${stampSvg(s.id, 0, 0, 30)}</svg>
          <span>${esc(s.title)}</span></button>`).join('')}</div>`).join('')}
      <p class="muted small">Pick a stamp, then tap the drawing to place it. Tap again to place more.</p></div>`);
    const m = openModal({ title: 'Stamps', content: box, sheet: true, wide: true });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      S.stamp = b.dataset.s;
      savePref('stamp', S.stamp);
      setTool('stamp');
      m.close();
      toast(`Tap to place: ${STAMPS[S.stamp].title}`);
    });
  }

  function openStyle(anchor) {
    const isHl = S.tool === 'highlight';
    const colors = isHl ? HL_COLORS : COLORS;
    const cur = isHl ? S.style.hl : S.style.color;
    const box = h(`<div class="style-pick">
      <div class="lbl">${isHl ? 'Highlighter colour' : 'Colour'}</div>
      <div class="row">${colors.map((c) => `<button class="cdot big ${c === cur ? 'on' : ''}" data-c="${c}" style="background:${c}" aria-label="${c}"></button>`).join('')}</div>
      <div class="lbl">Size</div>
      <div class="row seg">${['s', 'm', 'l'].map((s) => `<button class="${S.style.size === s ? 'on' : ''}" data-s="${s}">${{ s: 'Small', m: 'Medium', l: 'Large' }[s]}</button>`).join('')}</div>
      <p class="muted small">Applies to new markups. To recolour an existing one, use Select.</p></div>`);
    const m = openModal({ title: 'Style', content: box, sheet: true });
    box.addEventListener('click', (e) => {
      const c = e.target.closest('[data-c]');
      const s = e.target.closest('[data-s]');
      if (c) { if (isHl) S.style.hl = c.dataset.c; else S.style.color = c.dataset.c; }
      if (s) S.style.size = s.dataset.s;
      savePref('style', S.style);
      updateSwatch();
      if (c || s) m.close();
    });
  }

  // ---------- drawing ----------
  const pageOf = (target) => {
    const pe = target.closest?.('.page');
    return pe ? S.pages[+pe.dataset.n - 1] : null;
  };
  const normPt = (e, p) => {
    const r = p.el.getBoundingClientRect();
    return [clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height)];
  };
  const toPts = (q, p) => [q[0] * p.W, q[1] * p.H];

  function abortDrawing() {
    if (!S.drawing) return;
    const d = S.drawing;
    S.drawing = null;
    if (d.preview) d.preview.remove();
    if (d.kind === 'move') { const a = S.annots.get(d.id); if (a) { a.data = d.before; renderAnnots(d.page); } }
  }

  function previewEl(p, a) {
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.innerHTML = annotSvg(a, p);
    p.svg.appendChild(g);
    return g;
  }

  pagesEl.addEventListener('pointerdown', (e) => {
    if (S.kind === 'other' || S.tool === 'pan' || S.pinch) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.pin')) return;
    const p = pageOf(e.target);
    if (!p) return;
    if (!e.isPrimary || S.touches > 1) { abortDrawing(); return; }
    e.preventDefault();
    const q = normPt(e, p);
    const s = scale();
    const st = S.style;

    if (S.tool === 'select') {
      const tol = (e.pointerType === 'touch' ? 16 : 7) / s;
      const hit = hitTest(p, toPts(q, p), tol);
      select(hit ? hit.id : null);
      if (hit) {
        S.drawing = { kind: 'move', page: p, id: hit.id, start: q, before: structuredClone(hit.data), moved: false, pointerId: e.pointerId };
        p.el.setPointerCapture?.(e.pointerId);
      }
      return;
    }

    const base = { id: uid(), page: p.n, author_name: me.name };
    if (S.tool === 'pen' || S.tool === 'highlight') {
      const hl = S.tool === 'highlight';
      const a = { ...base, type: S.tool, data: { points: [[r5(q[0]), r5(q[1])]], color: hl ? st.hl : st.color, w: r5((hl ? HL_WIDTHS : WIDTHS)[st.size] / s) } };
      S.drawing = { kind: 'stroke', page: p, annot: a, last: [e.clientX, e.clientY], preview: previewEl(p, a), pointerId: e.pointerId };
    } else if (S.tool === 'shape') {
      const a = { ...base, type: S.shape, data: { a: q, b: q, color: st.color, w: r5(WIDTHS[st.size] / s) } };
      if (S.shape === 'cloud') a.data.r = r5(10 / s);
      S.drawing = { kind: 'shape', page: p, annot: a, start: [e.clientX, e.clientY], preview: previewEl(p, a), pointerId: e.pointerId };
    } else {
      // text, stamp, comment act on tap (pointerup)
      S.drawing = { kind: 'tap', page: p, q, start: [e.clientX, e.clientY], pointerId: e.pointerId };
    }
    p.el.setPointerCapture?.(e.pointerId);
  });

  pagesEl.addEventListener('pointermove', (e) => {
    const d = S.drawing;
    if (!d || e.pointerId !== d.pointerId) return;
    e.preventDefault();
    const p = d.page;
    const q = normPt(e, p);
    if (d.kind === 'stroke') {
      if (Math.hypot(e.clientX - d.last[0], e.clientY - d.last[1]) < 1.5) return;
      d.last = [e.clientX, e.clientY];
      d.annot.data.points.push([r5(q[0]), r5(q[1])]);
      d.preview.innerHTML = annotSvg(d.annot, p);
    } else if (d.kind === 'shape') {
      d.annot.data.b = [r5(q[0]), r5(q[1])];
      d.preview.innerHTML = annotSvg(d.annot, p);
    } else if (d.kind === 'move') {
      const a = S.annots.get(d.id);
      if (!a) return;
      const dx = q[0] - d.start[0], dy = q[1] - d.start[1];
      if (!d.moved && Math.hypot(dx * p.el.clientWidth, dy * p.el.clientHeight) < 3) return;
      d.moved = true;
      a.data = translateData(a.type, d.before, dx, dy);
      renderAnnots(p);
    }
  });

  function translateData(type, data, dx, dy) {
    const m = (q) => [r5(q[0] + dx), r5(q[1] + dy)];
    const out = structuredClone(data);
    if (out.points) out.points = out.points.map(m);
    if (out.a) out.a = m(out.a);
    if (out.b) out.b = m(out.b);
    if (out.p) out.p = m(out.p);
    return out;
  }

  async function finishDrawing(e) {
    const d = S.drawing;
    if (!d || (e && e.pointerId !== d.pointerId)) return;
    S.drawing = null;
    const p = d.page;
    if (d.kind === 'stroke') {
      d.preview.remove();
      const pts = d.annot.data.points;
      d.annot.data.points = pts.map((q) => [r5(q[0]), r5(q[1])]);
      saveNew(d.annot);
    } else if (d.kind === 'shape') {
      d.preview.remove();
      const { a, b } = d.annot.data;
      const px = Math.hypot((b[0] - a[0]) * p.el.clientWidth, (b[1] - a[1]) * p.el.clientHeight);
      if (px < 6) return;
      d.annot.data.a = [r5(a[0]), r5(a[1])];
      saveNew(d.annot);
    } else if (d.kind === 'move') {
      const a = S.annots.get(d.id);
      if (a && d.moved) saveUpdate(a, d.before);
    } else if (d.kind === 'tap') {
      if (e && Math.hypot(e.clientX - d.start[0], e.clientY - d.start[1]) > 12) return;
      const q = [r5(d.q[0]), r5(d.q[1])];
      const s = scale();
      if (S.tool === 'stamp') {
        saveNew({ id: uid(), page: p.n, author_name: me.name, type: 'stamp', data: { p: q, stamp: S.stamp, size: r5(STAMP_SIZES[S.style.size] / s) } });
      } else if (S.tool === 'text') {
        const t = await promptDialog('Add text', { multiline: true, placeholder: 'Type your note…', okLabel: 'Add' });
        if (t) saveNew({ id: uid(), page: p.n, author_name: me.name, type: 'text', data: { p: q, text: t.slice(0, 2000), size: r5(TEXT_SIZES[S.style.size] / s), color: S.style.color } });
      } else if (S.tool === 'comment') {
        const t = await promptDialog('Add comment', { multiline: true, placeholder: 'Ask a question or leave a note for the team…', okLabel: 'Post' });
        if (t) {
          try {
            const r = await api(`/api/documents/${docId}/comments`, { method: 'POST', body: { page: p.n, x: q[0], y: q[1], body: t } });
            S.comments.push(r.comment);
            renderComments();
            toast('Comment posted');
          } catch (err) { toast(err.message, 'error'); }
        }
      }
    }
  }
  pagesEl.addEventListener('pointerup', finishDrawing);
  pagesEl.addEventListener('pointercancel', () => abortDrawing());

  // ---------- comments ----------
  function threads() {
    const tops = S.comments.filter((c) => !c.parent_id);
    return tops.map((c, i) => ({ ...c, num: i + 1, replies: S.comments.filter((r) => r.parent_id === c.id) }));
  }

  function renderComments() {
    const ts = threads();
    const open = ts.filter((t) => !t.resolved).length;
    const badge = $('.dot-count');
    badge.textContent = open;
    badge.hidden = !open;

    for (const p of S.pages) p.pins.innerHTML = '';
    for (const t of ts) {
      if (t.resolved && !S.showResolved) continue;
      const p = S.pages[t.page - 1];
      if (!p) continue;
      const pin = h(`<button class="pin ${t.resolved ? 'resolved' : ''}" data-id="${t.id}" style="left:${t.x * 100}%;top:${t.y * 100}%" aria-label="Comment ${t.num}">${t.num}</button>`);
      pin.addEventListener('click', (e) => { e.stopPropagation(); openComments(t.id); });
      p.pins.appendChild(pin);
    }

    const list = $('.cpanel-list');
    const visible = ts.filter((t) => S.showResolved || !t.resolved);
    list.innerHTML = visible.length ? '' : `<p class="muted pad">${ts.length ? 'No open comments.' : 'No comments yet. Choose the Comment tool and tap the drawing to add one.'}</p>`;
    for (const t of visible) {
      const mine = t.author_id === me.id;
      const card = h(`<div class="cthread ${t.resolved ? 'resolved' : ''}" data-id="${t.id}">
        <div class="cmeta"><span class="cnum">${t.num}</span><strong>${esc(t.author_name || 'Unknown')}</strong><span class="muted">· p${t.page} · ${fmtWhen(t.created_at)}</span></div>
        <div class="cbody">${esc(t.body)}</div>
        ${t.replies.map((r) => `<div class="creply"><div class="cmeta"><strong>${esc(r.author_name || 'Unknown')}</strong><span class="muted">· ${fmtWhen(r.created_at)}</span>${r.author_id === me.id || me.role === 'admin' ? `<button class="link danger" data-del="${r.id}">Delete</button>` : ''}</div><div class="cbody">${esc(r.body)}</div></div>`).join('')}
        <form class="creply-form"><input class="input" placeholder="Reply…" maxlength="4000"><button class="btn sm" type="submit">Reply</button></form>
        <div class="cactions">
          <button class="link" data-go="${t.id}">Show on drawing</button>
          <button class="link" data-res="${t.id}">${t.resolved ? 'Reopen' : 'Resolve'}</button>
          ${mine || me.role === 'admin' ? `<button class="link danger" data-del="${t.id}">Delete</button>` : ''}
        </div></div>`);
      card.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = e.target.querySelector('input');
        const body = input.value.trim();
        if (!body) return;
        try {
          const r = await api(`/api/documents/${docId}/comments`, { method: 'POST', body: { parent_id: t.id, body } });
          S.comments.push(r.comment);
          renderComments();
          highlightThread(t.id);
        } catch (err) { toast(err.message, 'error'); }
      });
      list.appendChild(card);
    }
  }

  $('.cpanel-list').addEventListener('click', async (e) => {
    const go = e.target.closest('[data-go]');
    const res = e.target.closest('[data-res]');
    const del = e.target.closest('[data-del]');
    if (go) {
      const t = S.comments.find((c) => c.id === +go.dataset.go);
      const p = t && S.pages[t.page - 1];
      if (!p) return;
      if (window.innerWidth < 700) $('.cpanel').hidden = true;
      scroller.scrollTo({
        top: p.el.offsetTop + t.y * p.el.offsetHeight - scroller.clientHeight / 2,
        left: p.el.offsetLeft + t.x * p.el.offsetWidth - scroller.clientWidth / 2, behavior: 'smooth',
      });
      setTimeout(() => {
        const pin = p.pins.querySelector(`[data-id="${t.id}"]`);
        pin?.classList.add('flash');
        setTimeout(() => pin?.classList.remove('flash'), 1600);
      }, 350);
    } else if (res) {
      const t = S.comments.find((c) => c.id === +res.dataset.res);
      try {
        const r = await api(`/api/comments/${t.id}`, { method: 'PATCH', body: { resolved: !t.resolved } });
        Object.assign(t, r.comment);
        renderComments();
      } catch (err) { toast(err.message, 'error'); }
    } else if (del) {
      if (!await confirmDialog('Delete comment?', 'This removes the comment and any replies.', { okLabel: 'Delete', danger: true })) return;
      const id = +del.dataset.del;
      try {
        await api(`/api/comments/${id}`, { method: 'DELETE' });
        S.comments = S.comments.filter((c) => c.id !== id && c.parent_id !== id);
        renderComments();
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  function highlightThread(id) {
    const card = $(`.cthread[data-id="${id}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1600);
  }

  function openComments(focusId) {
    $('.cpanel').hidden = false;
    el.classList.add('cpanel-open');
    requestAnimationFrame(onResize);
    if (focusId) {
      const t = S.comments.find((c) => c.id === focusId);
      if (t?.resolved && !S.showResolved) { S.showResolved = true; $('.show-resolved').checked = true; renderComments(); }
      setTimeout(() => highlightThread(focusId), 50);
    }
  }
  const closeComments = () => { $('.cpanel').hidden = true; el.classList.remove('cpanel-open'); requestAnimationFrame(onResize); };
  $('.comments-btn').addEventListener('click', () => ($('.cpanel').hidden ? openComments() : closeComments()));
  $('.cclose').addEventListener('click', closeComments);
  $('.show-resolved').addEventListener('change', (e) => { S.showResolved = e.target.checked; renderComments(); });

  // ---------- header ----------
  function renderTitle() {
    $('.vname').textContent = S.doc.name;
    $('.vsub').innerHTML = [
      S.doc.breadcrumb?.length ? esc(S.doc.breadcrumb.map((c) => c.name).join(' / ')) : 'Top level',
      ...S.doc.tags.map((t) => `<span class="chip sm">${esc(t)}</span>`),
    ].join(' ');
    document.title = `${S.doc.name} · Syncro Docs`;
  }

  $('.back').addEventListener('click', () => onBack(S.doc));
  $('.tags-btn').addEventListener('click', async () => {
    const d = await editTags(S.doc);
    if (d) { S.doc = { ...S.doc, ...d }; renderTitle(); }
  });
  $('.more-btn').addEventListener('click', (e) => {
    onMore(e.currentTarget, S.doc, async (deleted) => {
      if (deleted === true) return onBack(S.doc);
      S.doc = (await api(`/api/documents/${docId}`)).document;
      renderTitle();
    }, [{
      icon: 'refresh', label: 'Reload markups & comments',
      onClick: async () => { await loadMarkup(); toast('Up to date'); },
    }]);
  });

  // ---------- keyboard ----------
  const onKey = (e) => {
    if (e.target.closest?.('input, textarea, [contenteditable]') || document.querySelector('.overlay')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && S.selected) { e.preventDefault(); removeAnnot(S.selected); return; }
    if (e.key === 'Escape') { abortDrawing(); if (S.selected) select(null); else setTool('pan'); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const map = { h: 'pan', v: 'select', p: 'pen', l: 'highlight', s: 'shape', t: 'text', c: 'comment' };
    const k = e.key.toLowerCase();
    if (k === 'k') pickStamp();
    else if (map[k] && S.kind !== 'other') setTool(map[k]);
    else if (k === '+' || k === '=') setZoom(S.zoom * 1.3);
    else if (k === '-') setZoom(S.zoom / 1.3);
    else if (k === '0') setZoom(1);
  };
  document.addEventListener('keydown', onKey);

  // ---------- go ----------
  async function loadMarkup() {
    const [a, c] = await Promise.all([
      api(`/api/documents/${docId}/annotations`),
      api(`/api/documents/${docId}/comments`),
    ]);
    S.annots = new Map(a.annotations.map((x) => [x.id, x]));
    S.comments = c.comments;
    if (S.selected && !S.annots.has(S.selected)) S.selected = null;
    renderAllAnnots();
    renderComments();
    renderSelbar();
  }

  setTool('pan');
  computeFit();
  layout();
  S.pages.forEach((p) => io.observe(p.el));
  if (S.kind !== 'other') {
    try { await loadMarkup(); } catch (e) { toast(e.message, 'error'); }
  }

  return () => {
    S.destroyed = true;
    io.disconnect();
    window.removeEventListener('resize', onResize);
    document.removeEventListener('keydown', onKey);
    S.pages.forEach(freePage);
    S.pdf?.destroy();
    document.title = 'Syncro Docs';
    el.remove();
  };
}
