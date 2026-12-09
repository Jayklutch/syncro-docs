// Builds a "flattened" PDF: the original document with every markup drawn permanently
// into the page content, plus (optionally) comment pins, a comments summary and a footer.
// Used for as-builts and commissioning packs.
const path = require('path');
const { pathToFileURL } = require('url');
const {
  PDFDocument, StandardFonts, rgb, LineCapStyle, BlendMode,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix,
} = require('pdf-lib');

let stampsModule = null;
async function stamps() {
  // The stamp library is shared with the browser so exports match what staff see on screen.
  if (!stampsModule) stampsModule = await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'stamps.js')).href);
  return stampsModule;
}

const WHITE = rgb(1, 1, 1);
const ACCENT = rgb(0.96, 0.64, 0);
const GREY = rgb(0.6, 0.64, 0.7);
const INK = rgb(0.09, 0.13, 0.17);
const MUTED = rgb(0.4, 0.44, 0.52);

function color(c, fallback = '#e11d48') {
  const m = /^#?([0-9a-f]{6})$/i.exec(c || '') || /^#?([0-9a-f]{6})$/i.exec(fallback);
  const n = parseInt(m[1], 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// Standard PDF fonts only cover Latin characters; swap anything else for '?' rather than failing.
function safeText(font, s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    try { font.encodeText(ch); out += ch; } catch { out += ch === '\t' ? ' ' : '?'; }
  }
  return out;
}

function wrap(font, text, size, maxW) {
  const lines = [];
  for (const para of safeText(font, text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const test = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(test, size) <= maxW || !line) line = test;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

// ---- path builders (SVG syntax, y-down, display points) ----
function smoothPath(pts) {
  if (pts.length === 1) return `M${pts[0][0]} ${pts[0][1]} L${pts[0][0] + 0.01} ${pts[0][1]}`;
  let d = `M${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    d += ` Q${pts[i][0]} ${pts[i][1]} ${(pts[i][0] + pts[i + 1][0]) / 2} ${(pts[i][1] + pts[i + 1][1]) / 2}`;
  }
  const l = pts[pts.length - 1];
  return `${d} L${l[0]} ${l[1]}`;
}

function cloudPath(x0, y0, x1, y1, r) {
  const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
  let d = `M${x0} ${y0}`;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.round(L / (2 * r)));
    const ra = L / n / 2;
    for (let k = 1; k <= n; k++) d += ` A${ra} ${ra} 0 0 1 ${ax + (bx - ax) * k / n} ${ay + (by - ay) * k / n}`;
  }
  return `${d} Z`;
}

const ellipsePath = (cx, cy, rx, ry) => `M${cx - rx} ${cy} A${rx} ${ry} 0 1 0 ${cx + rx} ${cy} A${rx} ${ry} 0 1 0 ${cx - rx} ${cy} Z`;
const roundRectPath = (x, y, w, h, r) => `M${x + r} ${y} L${x + w - r} ${y} A${r} ${r} 0 0 1 ${x + w} ${y + r} L${x + w} ${y + h - r} A${r} ${r} 0 0 1 ${x + w - r} ${y + h} L${x + r} ${y + h} A${r} ${r} 0 0 1 ${x} ${y + h - r} L${x} ${y + r} A${r} ${r} 0 0 1 ${x + r} ${y} Z`;

// Matrix from "display space" (what pdf.js shows: crop box, after /Rotate, y-up, origin bottom-left)
// to the page's own user space.
function displayMatrix(page) {
  const box = page.getCropBox();
  const x0 = box.x, y0 = box.y, w = box.width, h = box.height, x1 = x0 + w, y1 = y0 + h;
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  switch (rot) {
    case 90: return { m: [0, 1, -1, 0, x0 + w, y0], W: h, H: w };
    case 180: return { m: [-1, 0, 0, -1, x1, y1], W: w, H: h };
    case 270: return { m: [0, -1, 1, 0, x0, y1], W: h, H: w };
    default: return { m: [1, 0, 0, 1, x0, y0], W: w, H: h };
  }
}

function drawAnnotation(page, a, W, H, fonts, stampLib) {
  const d = a.data || {};
  const P = (q) => [q[0] * W, q[1] * H];                 // normalised → display points, y-down
  const svg = (p, opts) => page.drawSvgPath(p, { x: 0, y: H, ...opts }); // drawSvgPath flips y for us
  const c = color(d.color);
  const stroke = { borderColor: c, borderWidth: d.w || 2, borderLineCap: LineCapStyle.Round };

  switch (a.type) {
    case 'pen': svg(smoothPath(d.points.map(P)), stroke); break;
    case 'highlight':
      svg(smoothPath(d.points.map(P)), { ...stroke, borderColor: color(d.color, '#facc15'), borderOpacity: 0.38, blendMode: BlendMode.Multiply });
      break;
    case 'line': { const [p1, p2] = [P(d.a), P(d.b)]; svg(`M${p1[0]} ${p1[1]} L${p2[0]} ${p2[1]}`, stroke); break; }
    case 'arrow': {
      const [[x1, y1], [x2, y2]] = [P(d.a), P(d.b)];
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const hl = Math.max(d.w * 4.5, 6);
      const bx = x2 - hl * 0.8 * Math.cos(ang), by = y2 - hl * 0.8 * Math.sin(ang);
      svg(`M${x1} ${y1} L${bx} ${by}`, stroke);
      const hx = (s) => x2 - hl * Math.cos(ang + s * 0.45), hy = (s) => y2 - hl * Math.sin(ang + s * 0.45);
      svg(`M${x2} ${y2} L${hx(1)} ${hy(1)} L${hx(-1)} ${hy(-1)} Z`, { color: c, borderColor: c, borderWidth: d.w * 0.6 });
      break;
    }
    case 'rect': case 'ellipse': case 'cloud': {
      const [ax, ay] = P(d.a), [bx, by] = P(d.b);
      const x0 = Math.min(ax, bx), y0 = Math.min(ay, by), x1 = Math.max(ax, bx), y1 = Math.max(ay, by);
      if (x1 - x0 < 0.5 || y1 - y0 < 0.5) break;
      const p = a.type === 'rect' ? `M${x0} ${y0} L${x1} ${y0} L${x1} ${y1} L${x0} ${y1} Z`
        : a.type === 'ellipse' ? ellipsePath((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2)
          : cloudPath(x0, y0, x1, y1, d.r || d.w * 4);
      svg(p, stroke);
      break;
    }
    case 'text': {
      const [x, y] = P(d.p);
      const size = d.size || 12;
      const font = fonts.bold;
      const lines = String(d.text || '').split('\n').map((l) => safeText(font, l));
      const maxW = Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size)), 1);
      const pad = size * 0.18;
      page.drawRectangle({ x: x - pad, y: H - (y + lines.length * size * 1.22 + pad), width: maxW + pad * 2, height: lines.length * size * 1.22 + pad * 2, color: WHITE, opacity: 0.8 });
      lines.forEach((l, i) => page.drawText(l, { x, y: H - (y + size * (0.92 + i * 1.22)), size, font, color: c }));
      break;
    }
    case 'stamp': drawStamp(page, d, P(d.p), H, fonts, stampLib); break;
    default: break;
  }
}

function drawStamp(page, d, [cx, cy], H, fonts, stampLib) {
  const s = stampLib.STAMPS[d.stamp] || { label: '?', shape: 'circle', color: '#475569' };
  const c = color(d.color || s.color);
  const size = d.size || 20;
  const r = size / 2;
  const sw = size * 0.08;
  const fs = s.shape === 'pill' ? size * 0.5 : size * (s.label.length > 3 ? 0.28 : s.label.length > 2 ? 0.34 : 0.42);
  const shapeOpts = { x: 0, y: H, color: WHITE, borderColor: c, borderWidth: sw };
  switch (s.shape) {
    case 'square': page.drawSvgPath(roundRectPath(cx - r, cy - r, size, size, size * 0.12), shapeOpts); break;
    case 'triangle': page.drawSvgPath(`M${cx} ${cy - size * 0.55} L${cx + size * 0.6} ${cy + size * 0.45} L${cx - size * 0.6} ${cy + size * 0.45} Z`, shapeOpts); break;
    case 'hex': {
      let p = '';
      for (let i = 0; i < 6; i++) { const ang = Math.PI / 3 * i; p += `${i ? 'L' : 'M'}${cx + r * 1.08 * Math.cos(ang)} ${cy + r * 1.08 * Math.sin(ang)} `; }
      page.drawSvgPath(`${p}Z`, shapeOpts);
      break;
    }
    case 'pill': {
      const w = Math.max(size * 1.6, fs * 0.62 * s.label.length + size * 0.7);
      page.drawSvgPath(roundRectPath(cx - w / 2, cy - r * 0.8, w, size * 0.8, size * 0.4), shapeOpts);
      break;
    }
    default: page.drawSvgPath(ellipsePath(cx, cy, r, r), shapeOpts);
  }

  // Label — ✓ and ✗ aren't in the standard fonts, so draw them as vector ticks/crosses.
  const font = fonts.bold;
  let glyph = null;
  let text = s.label;
  if (/^[✓✗]\s/.test(text)) { glyph = text[0]; text = text.slice(2); }
  text = safeText(font, text);
  const tw = font.widthOfTextAtSize(text, fs);
  const gw = glyph ? fs * 0.75 : 0, gap = glyph ? fs * 0.25 : 0;
  const ty = s.shape === 'triangle' ? cy + size * 0.2 : cy;
  let sx = cx - (gw + gap + tw) / 2;
  if (glyph) {
    const g = gw, gy = ty;
    const p = glyph === '✓'
      ? `M${sx + 0.05 * g} ${gy} L${sx + 0.38 * g} ${gy + 0.32 * g} L${sx + 0.95 * g} ${gy - 0.36 * g}`
      : `M${sx + 0.1 * g} ${gy - 0.34 * g} L${sx + 0.9 * g} ${gy + 0.34 * g} M${sx + 0.9 * g} ${gy - 0.34 * g} L${sx + 0.1 * g} ${gy + 0.34 * g}`;
    page.drawSvgPath(p, { x: 0, y: H, borderColor: c, borderWidth: fs * 0.16, borderLineCap: LineCapStyle.Round });
    sx += gw + gap;
  }
  page.drawText(text, { x: sx, y: H - (ty + fs * 0.35), size: fs, font, color: c });
}

function drawPin(page, num, x, y, W, H, fonts, resolved) {
  const r = Math.min(14, Math.max(6, Math.max(W, H) / 110));
  const cx = x + r * 0.75, cy = y - r * 0.75;
  page.drawSvgPath(`M${x} ${y} L${cx - r * 0.2} ${cy + r * 0.6} L${cx + r * 0.6} ${cy + r * 0.2} Z`, { x: 0, y: H, color: resolved ? GREY : ACCENT });
  page.drawSvgPath(ellipsePath(cx, cy, r, r), { x: 0, y: H, color: resolved ? GREY : ACCENT, borderColor: WHITE, borderWidth: r * 0.15 });
  const t = String(num);
  const fs = r * (t.length > 2 ? 0.8 : 1.05);
  page.drawText(t, { x: cx - fonts.bold.widthOfTextAtSize(t, fs) / 2, y: H - (cy + fs * 0.35), size: fs, font: fonts.bold, color: resolved ? WHITE : INK });
}

function drawFooter(page, text, W, H, fonts) {
  const size = Math.min(10, Math.max(5.5, W / 140));
  const t = safeText(fonts.regular, text);
  const tw = fonts.regular.widthOfTextAtSize(t, size);
  const x = W * 0.012, y = H * 0.008 + size * 0.3;
  page.drawRectangle({ x: x - size * 0.3, y: y - size * 0.35, width: tw + size * 0.6, height: size * 1.35, color: WHITE, opacity: 0.85 });
  page.drawText(t, { x, y, size, font: fonts.regular, color: MUTED });
}

function fmtDate(s) {
  const d = s instanceof Date ? s : new Date(String(s).replace(' ', 'T') + 'Z');
  return d.toLocaleString('en-NZ', { timeZone: process.env.DISPLAY_TZ || 'Pacific/Auckland', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function addCommentsPages(pdf, threads, docName, fonts) {
  const [PW, PH] = [595.28, 841.89]; // A4
  const M = 48, maxW = PW - M * 2;
  let page = pdf.addPage([PW, PH]);
  let y = PH - M;
  const need = (h) => { if (y - h < M) { page = pdf.addPage([PW, PH]); y = PH - M; } };
  const line = (text, { size = 10, font = fonts.regular, color: col = INK, indent = 0, gapAfter = 3 } = {}) => {
    for (const l of wrap(font, text, size, maxW - indent)) {
      need(size * 1.3);
      page.drawText(l, { x: M + indent, y: y - size, size, font, color: col });
      y -= size * 1.3;
    }
    y -= gapAfter;
  };
  line('Comments', { size: 18, font: fonts.bold, gapAfter: 2 });
  line(docName, { size: 11, color: MUTED, gapAfter: 14 });
  if (!threads.length) line('No comments on this document.', { color: MUTED });
  for (const t of threads) {
    need(40);
    page.drawLine({ start: { x: M, y: y + 4 }, end: { x: PW - M, y: y + 4 }, thickness: 0.5, color: rgb(0.88, 0.9, 0.92) });
    y -= 6;
    line(`#${t.num}  ·  Page ${t.page}  ·  ${t.author_name || 'Unknown'}  ·  ${fmtDate(t.created_at)}  ·  ${t.resolved ? 'Resolved' : 'Open'}`, { size: 9.5, font: fonts.bold, color: t.resolved ? MUTED : INK });
    line(t.body, { size: 10.5, gapAfter: 4 });
    for (const r of t.replies) {
      line(`${r.author_name || 'Unknown'}  ·  ${fmtDate(r.created_at)}`, { size: 9, font: fonts.bold, color: MUTED, indent: 16, gapAfter: 1 });
      line(r.body, { size: 10, indent: 16, gapAfter: 4 });
    }
    y -= 8;
  }
}

/**
 * @param {object} o
 * @param {Buffer} o.bytes      original file
 * @param {string} o.mime       application/pdf, image/jpeg or image/png
 * @param {Array}  o.annotations
 * @param {Array}  o.comments   flat list (top-level + replies)
 * @param {boolean} o.includeComments
 * @param {string|null} o.footer  footer text, or null for none
 * @param {string} o.docName
 * @returns {Promise<Uint8Array>}
 */
async function buildFlattenedPdf(o) {
  const stampLib = await stamps();
  let pdf;
  let pageInfo; // [{ page, m, W, H }]

  if (o.mime === 'application/pdf') {
    try {
      pdf = await PDFDocument.load(o.bytes, { ignoreEncryption: true, updateMetadata: false });
    } catch (e) {
      const err = new Error(`This PDF couldn't be processed (${e.message})`);
      err.userFacing = true;
      throw err;
    }
    pageInfo = pdf.getPages().map((page) => ({ page, ...displayMatrix(page) }));
  } else if (o.mime === 'image/jpeg' || o.mime === 'image/png') {
    pdf = await PDFDocument.create();
    const img = o.mime === 'image/png' ? await pdf.embedPng(o.bytes) : await pdf.embedJpg(o.bytes);
    // Shrink big photos so the page is a sensible paper-ish size; markups scale with it.
    const k = Math.min(1, 1190 / Math.max(img.width, img.height));
    const page = pdf.addPage([img.width * k, img.height * k]);
    page.drawImage(img, { x: 0, y: 0, width: img.width * k, height: img.height * k });
    pageInfo = [{ page, m: [k, 0, 0, k, 0, 0], W: img.width, H: img.height }];
  } else {
    const err = new Error('Only PDFs and JPG/PNG images can be exported with markups');
    err.userFacing = true;
    throw err;
  }

  const fonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
  };

  const tops = o.comments.filter((c) => !c.parent_id)
    .map((c, i) => ({ ...c, num: i + 1, replies: o.comments.filter((r) => r.parent_id === c.id) }));

  const order = (a) => (a.type === 'highlight' ? 0 : 1);
  const annots = [...o.annotations].sort((a, b) => order(a) - order(b) || String(a.created_at).localeCompare(String(b.created_at)));

  for (let i = 0; i < pageInfo.length; i++) {
    const { page, m, W, H } = pageInfo[i];
    const mine = annots.filter((a) => a.page === i + 1);
    const pins = o.includeComments ? tops.filter((t) => t.page === i + 1) : [];
    if (!mine.length && !pins.length && !o.footer) continue;
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m));
    for (const a of mine) {
      try { drawAnnotation(page, a, W, H, fonts, stampLib); } catch (e) { console.warn('export: skipped markup', a.id, e.message); }
    }
    for (const t of pins) drawPin(page, t.num, t.x * W, t.y * H, W, H, fonts, !!t.resolved);
    if (o.footer) drawFooter(page, `${o.footer}  ·  Page ${i + 1} of ${pageInfo.length}`, W, H, fonts);
    page.pushOperators(popGraphicsState());
  }

  if (o.includeComments) addCommentsPages(pdf, tops, o.docName, fonts);

  pdf.setModificationDate(new Date());
  pdf.setProducer('Syncro Docs');
  return pdf.save({ useObjectStreams: true });
}

module.exports = { buildFlattenedPdf, fmtDate };
