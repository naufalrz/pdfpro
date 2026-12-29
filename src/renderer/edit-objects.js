// ============================================================================
// EDIT OBJECTS — objek halaman yang bisa disunting: teks dan gambar asli, serta teks, gambar, dan bentuk baru.
// Berkas ini hanya mengurus datanya: dari mesin ke objek layar, dari objek layar ke daftar suntingan, dan
// gambar sementaranya. Tampilan dan perintahnya ada di tools/editor.js.
//
//   { id, kind, origin, pageIndex, xNorm, yNorm, wNorm, hNorm, rotation, opacity, … }
//     kind     'text' | 'image' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'pen' | 'highlight' | 'whiteout' | 'stamp'
//     origin   true untuk objek yang sudah ada di dokumen
//     gone     objek asli yang dihapus
//     scan     teks asli yang dibaca dari gambar hasil pindai
//   Teks   : runs, align, lineHeight, sized (lebarnya ditentukan pengguna), fill (latar, hanya teks baru)
//   Gambar : art { path } atau { dataUrl }, crop, flipH, flipV
//   Bentuk : stroke, fill, weight, dash, radius, label, ends (garis), points (pena); titik-titik dalam satuan kotaknya
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { el, clamp } = S.ui;
  const { textOf } = S.runs;

  const SHAPES = new Set(['rect', 'ellipse', 'line', 'arrow', 'pen', 'highlight', 'whiteout', 'stamp']);
  const isLine = (b) => b.kind === 'line' || b.kind === 'arrow';
  /** Bentuk tanpa isian hanya bisa diklik di garisnya, supaya isi halaman di dalamnya tetap terjangkau. */
  const isHollow = (b) => isLine(b) || b.kind === 'pen' || ((b.kind === 'rect' || b.kind === 'ellipse') && !b.fill);

  const round = (v) => Math.round(v * 1e6) / 1e6;
  const spin = (x, y, degrees) => {
    const r = ((degrees || 0) * Math.PI) / 180;
    return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)];
  };
  const place = (b) => ({ xNorm: round(b.xNorm), yNorm: round(b.yNorm), wNorm: round(b.wNorm), hNorm: round(b.hNorm) });
  const centre = (b, { width, height }) => [(b.xNorm + b.wNorm / 2) * width, (b.yNorm + b.hNorm / 2) * height];

  // ---------------------------------------------------------------------------
  // Dari mesin
  // ---------------------------------------------------------------------------
  const fromParagraph = (pageIndex, { id, xNorm, yNorm, wNorm, hNorm, rotation, runs, align, lineHeight, locked, listMarker, scan }) => ({
    ...{ id, kind: 'text', origin: true, pageIndex, xNorm, yNorm, wNorm, hNorm, rotation, runs, align, lineHeight, opacity: null },
    ...{ locked: locked || null, marker: listMarker || '', scan: Boolean(scan), sized: false, home: { wNorm, hNorm }, lean: [0, 0] },
  });
  const fromImage = (pageIndex, { id, xNorm, yNorm, wNorm, hNorm, rotation, pixelWidth, pixelHeight, dpi, background, print }) => ({
    ...{ id, kind: 'image', origin: true, pageIndex, xNorm, yNorm, wNorm, hNorm, rotation, opacity: null },
    ...{ pixels: [pixelWidth, pixelHeight], print, dpi, background: Boolean(background), crop: null, flipH: false, flipV: false, art: null },
  });

  // ---------------------------------------------------------------------------
  // Letak teks asli
  //
  // Mesin boleh melebarkan atau memanjangkan kotak teks yang isinya bertambah, jadi kotak yang terlihat tidak
  // sama dengan kotak yang diminta. `lean` menyimpan jarak titik tengah keduanya menurut arah teks.
  // ---------------------------------------------------------------------------
  function asked(b, page) {
    const w = b.sized ? b.wNorm : b.home.wNorm;
    const h = b.home.hNorm;
    const [x, y] = centre(b, page);
    const [dx, dy] = spin(b.sized ? 0 : b.lean[0], b.lean[1], b.rotation);
    return { xNorm: round((x - dx) / page.width - w / 2), yNorm: round((y - dy) / page.height - h / 2), wNorm: w, hNorm: h };
  }

  /** Pakai kotak baru (dari mesin atau dari layar ketik) tanpa mengubah letak yang diminta. */
  function fit(b, got, page) {
    const want = b.origin ? asked(b, page) : null;
    Object.assign(b, place({ ...b, ...got }));
    if (!want) return;
    const [x, y] = centre(b, page);
    const [x0, y0] = centre(want, page);
    b.lean = spin(x - x0, y - y0, -(b.rotation || 0));
  }

  // ---------------------------------------------------------------------------
  // Menjadi suntingan untuk mesin
  // ---------------------------------------------------------------------------
  const artOf = ({ art }) => (art.path ? { imagePath: art.path } : { imageDataUrl: art.dataUrl });
  const words = (b) => ({ runs: b.runs.map(({ text, fontFamily, fontSize, bold, italic, underline, color }) => ({ text, fontFamily, fontSize, bold, italic, underline, color })), align: b.align, lineHeight: b.lineHeight });

  function toEdit(b, page) {
    const base = { id: b.id, pageIndex: b.pageIndex, rotation: b.rotation || 0, opacity: b.opacity ?? undefined };
    if (b.kind === 'text') {
      if (!b.origin) return { ...base, type: 'text', ...words(b), xNorm: round(b.xNorm), yNorm: round(b.yNorm), ...(b.sized ? { wNorm: round(b.wNorm), hNorm: round(b.hNorm) } : {}), bgColor: b.fill || undefined };
      if (b.gone) return { id: b.id, pageIndex: b.pageIndex, type: 'text-edit', paragraphId: b.id, runs: [] };
      const { xNorm, yNorm, wNorm } = asked(b, page);
      return { ...base, type: 'text-edit', paragraphId: b.id, ...words(b), xNorm, yNorm, ...(b.sized ? { wNorm: round(wNorm) } : {}) };
    }
    if (b.kind === 'image') {
      if (b.gone) return { id: b.id, pageIndex: b.pageIndex, type: 'image-edit', imageId: b.id, action: 'delete' };
      // Potongan mesin dihitung sebelum pencerminan pengguna, sedangkan pengguna memotong gambar yang dilihatnya.
      const c = b.crop && { left: b.flipH ? b.crop.right : b.crop.left, right: b.flipH ? b.crop.left : b.crop.right, top: b.flipV ? b.crop.bottom : b.crop.top, bottom: b.flipV ? b.crop.top : b.crop.bottom };
      const look = { ...base, ...place(b), flipH: b.flipH, flipV: b.flipV, crop: c || undefined };
      if (!b.origin) return { ...look, type: 'image', ...artOf(b) };
      return { ...look, type: 'image-edit', imageId: b.id, action: b.art ? 'replace' : 'place', ...(b.art ? artOf(b) : {}) };
    }
    const line = { strokeColor: b.stroke || 'none', strokeWidth: b.weight, dash: b.dash === 'solid' ? undefined : b.dash };
    const at = ([u, v]) => [round(b.xNorm + u * b.wNorm), round(b.yNorm + v * b.hNorm)];
    if (isLine(b)) {
      const [[x1Norm, y1Norm], [x2Norm, y2Norm]] = b.ends.map(at);
      return { ...base, type: b.kind, ...line, x1Norm, y1Norm, x2Norm, y2Norm };
    }
    if (b.kind === 'pen') return { ...base, type: 'pen', ...line, points: b.points.map(at).map(([xNorm, yNorm]) => ({ xNorm, yNorm })) };
    const look = { ...base, ...place(b), type: b.kind };
    if (b.kind === 'rect') return { ...look, ...line, fillColor: b.fill || 'none', radiusPt: b.radius || 0 };
    if (b.kind === 'ellipse') return { ...look, ...line, fillColor: b.fill || 'none' };
    if (b.kind === 'stamp') return { ...look, label: b.label, color: b.stroke, strokeWidth: b.weight, radiusPt: 4 };
    return { ...look, fillColor: b.fill };
  }

  /** Teks kosong dan bentuk tanpa garis maupun isian tidak pernah dikirim: mesin akan menolaknya. */
  const isVisible = (b) => (b.kind === 'text' ? b.origin || Boolean(textOf(b.runs).trim()) : b.kind === 'rect' || b.kind === 'ellipse' ? Boolean((b.stroke && b.weight > 0) || b.fill) : true);

  /** @param hidden id objek yang untuk sementara tidak ikut digambar (sedang diseret atau diketik) */
  function toEdits(boxes, pages, { pageIndex = null, hidden = null } = {}) {
    const out = [];
    for (const b of boxes) {
      if (pageIndex !== null && b.pageIndex !== pageIndex) continue;
      if (hidden?.has(b.id)) {
        if (b.origin) out.push(toEdit({ ...b, gone: true }, pages[b.pageIndex]));
      } else if (isVisible(b)) out.push(toEdit(b, pages[b.pageIndex]));
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Gambar sementara, dipakai selama mesin belum menggambar hasilnya
  // ---------------------------------------------------------------------------
  const NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attributes, ...children) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attributes)) if (v !== undefined && v !== null) node.setAttribute(k, v);
    node.append(...children.filter(Boolean));
    return node;
  }

  /** Lengkung halus lewat semua titik; rumusnya sama dengan milik mesin. */
  function curve(p) {
    if (p.length === 1) return `M${p[0]}l0.01 0`;
    if (p.length === 2) return `M${p[0]}L${p[1]}`;
    let d = `M${p[0]}`;
    for (let i = 0; i + 1 < p.length; i++) {
      const [a, b, c, e] = [p[i - 1] || p[i], p[i], p[i + 1], p[i + 2] || p[i + 1]];
      d += `C${b[0] + (c[0] - a[0]) / 6},${b[1] + (c[1] - a[1]) / 6} ${c[0] - (e[0] - b[0]) / 6},${c[1] - (e[1] - b[1]) / 6} ${c}`;
    }
    return d;
  }

  let ruler = null;
  const labelWidth = (text) => {
    ruler ||= document.createElement('canvas').getContext('2d');
    ruler.font = 'bold 100px Arial';
    return ruler.measureText(text).width / 100;
  };

  /**
   * Gambar sebuah bentuk dalam titik PDF, sebesar halaman dan digeser sehingga pas di dalam kotaknya.
   * @param grab lebar daerah klik di sekitar garis (titik PDF): hasilnya tidak terlihat dan hanya untuk diklik
   */
  function picture(b, { width, height }, { grab = 0 } = {}) {
    const [x, y, w, h] = [b.xNorm * width, b.yNorm * height, b.wNorm * width, b.hNorm * height];
    const at = ([u, v]) => [x + u * w, y + v * h];
    const s = b.weight || 0;
    const dash = b.dash === 'dashed' ? `${3.2 * s} ${2.2 * s}` : b.dash === 'dotted' ? `0 ${2.2 * s}` : null;
    const cap = dash && b.dash === 'dashed' ? 'butt' : 'round';
    const line = { fill: 'none', stroke: b.stroke || 'none', 'stroke-width': s, 'stroke-dasharray': dash, 'stroke-linecap': cap, 'stroke-linejoin': 'round' };
    const parts = [];
    if (b.kind === 'rect') parts.push(svg('rect', { x, y, width: w, height: h, rx: b.radius || 0, ...line, fill: b.fill || 'none', 'stroke-linecap': null, 'stroke-linejoin': 'miter' }));
    else if (b.kind === 'ellipse') parts.push(svg('ellipse', { cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2, ...line, fill: b.fill || 'none' }));
    else if (isLine(b)) {
      const [p, q] = b.ends.map(at);
      const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (b.kind === 'line' || length < 0.01) parts.push(svg('path', { d: `M${p}L${q}`, ...line }));
      else {
        const head = Math.min(Math.max(9, s * 4.2), length);
        const [ux, uy] = [(q[0] - p[0]) / length, (q[1] - p[1]) / length];
        const neck = [q[0] - ux * head, q[1] - uy * head];
        parts.push(svg('path', { d: `M${p}L${q[0] - ux * head * 0.9},${q[1] - uy * head * 0.9}`, ...line }));
        parts.push(svg('path', { d: `M${q}L${neck[0] - (uy * head) / 2},${neck[1] + (ux * head) / 2}L${neck[0] + (uy * head) / 2},${neck[1] - (ux * head) / 2}Z`, fill: b.stroke }));
      }
    } else if (b.kind === 'pen') parts.push(svg('path', { d: curve(b.points.map(at)), ...line }));
    else if (b.kind === 'stamp') {
      const label = b.label.toUpperCase();
      const size = Math.max(2, Math.min(h * 0.52, (w - 4 * s - 6) / Math.max(0.1, labelWidth(label))));
      const text = svg('text', { x: x + w / 2, y: y + (h + 0.72 * size) / 2, 'text-anchor': 'middle', 'font-family': 'Arial', 'font-weight': 'bold', 'font-size': size, fill: b.stroke });
      text.textContent = label;
      parts.push(svg('rect', { x: x + s / 2, y: y + s / 2, width: Math.max(0.1, w - s), height: Math.max(0.1, h - s), rx: 4, fill: 'none', stroke: b.stroke, 'stroke-width': s }), text);
    } else parts.push(svg('rect', { x, y, width: w, height: h, fill: b.fill }));
    const node = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: grab ? 'ed-hit' : 'ed-art', 'aria-hidden': 'true' }, ...parts);
    if (grab) for (const p of parts) p.setAttribute('stroke-width', Math.max(grab, s));
    else node.style.opacity = String(b.opacity ?? 1);
    Object.assign(node.style, { left: `calc(var(--pt) * ${-x})`, top: `calc(var(--pt) * ${-y})`, width: `calc(var(--pt) * ${width})`, height: `calc(var(--pt) * ${height})` });
    return node;
  }

  // ---------------------------------------------------------------------------
  // Potongan gambar halaman yang sedang terlihat
  // ---------------------------------------------------------------------------
  const MAX_CUT = 4e6;
  /** Isi sebuah kotak di halaman, ditegakkan menurut putaran kotaknya. */
  function cut(page, b, { width, height }) {
    const full = page.base.width / width;
    const k = full * Math.min(1, Math.sqrt(MAX_CUT / Math.max(1, b.wNorm * width * b.hNorm * height * full * full)));
    const canvas = el('canvas.ed-art');
    canvas.width = Math.max(1, Math.round(b.wNorm * width * k));
    canvas.height = Math.max(1, Math.round(b.hNorm * height * k));
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const [cx, cy] = centre(b, { width, height });
    g.translate(canvas.width / 2, canvas.height / 2);
    g.rotate((-(b.rotation || 0) * Math.PI) / 180);
    g.scale(k / full, k / full);
    g.translate(-cx * full, -cy * full);
    g.drawImage(page.base, 0, 0);
    return canvas;
  }

  /** Warna yang paling banyak muncul: warna kertas di balik tulisan. */
  function paperOf(canvas) {
    const { width, height } = canvas;
    const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
    const step = Math.max(1, Math.floor((width * height) / 6000)) * 4;
    const count = new Map();
    let best = null;
    for (let i = 0; i < data.length; i += step) {
      if (data[i + 3] < 250) continue;
      const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      const hit = count.get(key) || { n: 0, r: 0, g: 0, b: 0 };
      hit.n++;
      hit.r += data[i];
      hit.g += data[i + 1];
      hit.b += data[i + 2];
      count.set(key, hit);
      if (!best || hit.n > best.n) best = hit;
    }
    if (!best) return '#ffffff';
    return `#${[best.r, best.g, best.b].map((v) => Math.round(v / best.n).toString(16).padStart(2, '0')).join('')}`;
  }

  /** Buat warna kertas menjadi bening, supaya tulisan yang diseret tidak membawa kotak putih. */
  function clearPaper(canvas, paper = paperOf(canvas)) {
    const g = canvas.getContext('2d');
    const image = g.getImageData(0, 0, canvas.width, canvas.height);
    const { data } = image;
    const [r, gr, b] = [1, 3, 5].map((i) => parseInt(paper.slice(i, i + 2), 16));
    for (let i = 0; i < data.length; i += 4) {
      const far = Math.max(Math.abs(data[i] - r), Math.abs(data[i + 1] - gr), Math.abs(data[i + 2] - b));
      data[i + 3] = Math.min(data[i + 3], clamp(far * 3, 0, 255));
    }
    g.putImageData(image, 0, 0);
    return canvas;
  }

  S.editObjects = { SHAPES, isLine, isHollow, fromParagraph, fromImage, fit, toEdits, isVisible, picture, cut, paperOf, clearPaper, spin, place };
})();
