// ============================================================================
// Komentar & markup di pembaca: membuat, memilih, memindah, mengubah ukuran, membalas.
// Bentuk objek komentar sama persis dengan pdf-annot-model.js (koordinat 0..1 halaman).
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, icon, iconButton, press, menu, dialog, prompt, field, select, checkbox, colorButton, clamp, formatDate, baseName } = S.ui;

  const PT_TO_MM = 25.4 / 72;
  const MARKUP = new Set(['highlight', 'underline', 'strikeout', 'squiggly']);
  const BOXED = new Set(['rectangle', 'ellipse', 'freetext', 'callout', 'stamp', 'image', 'ink', 'cloud']);
  const TWO_POINT = new Set(['line', 'arrow', 'measure-distance']);
  const VERTEX = new Set(['polygon', 'polyline', 'measure-perimeter', 'measure-area']);
  const FILLABLE = new Set(['rectangle', 'ellipse', 'polygon', 'cloud', 'freetext', 'callout', 'measure-area']);

  const TOOLS = {
    highlight: { label: 'Stabilo', style: { color: '#facc15', opacity: 0.5 } },
    underline: { label: 'Garis bawah', style: { color: '#059669', opacity: 1 } },
    strikeout: { label: 'Coret', style: { color: '#dc2626', opacity: 1 } },
    squiggly: { label: 'Garis bergelombang', style: { color: '#dc2626', opacity: 1 } },
    note: { label: 'Catatan tempel', style: { color: '#facc15', opacity: 1 } },
    freetext: { label: 'Teks', icon: 'text', style: { color: null, interiorColor: null, textColor: '#111827', fontSize: 12, borderWidth: 0, opacity: 1 } },
    callout: { label: 'Teks dengan panah penunjuk', style: { color: '#dc2626', interiorColor: '#ffffff', textColor: '#111827', fontSize: 11, borderWidth: 1, opacity: 1 } },
    ink: { label: 'Pena', icon: 'pen', style: { color: '#dc2626', borderWidth: 2, opacity: 1 } },
    line: { label: 'Garis', style: { color: '#dc2626', borderWidth: 1.5, opacity: 1 } },
    arrow: { label: 'Panah', style: { color: '#dc2626', borderWidth: 1.5, opacity: 1 } },
    rectangle: { label: 'Kotak', style: { color: '#dc2626', interiorColor: null, borderWidth: 1.5, opacity: 1 } },
    ellipse: { label: 'Elips', style: { color: '#dc2626', interiorColor: null, borderWidth: 1.5, opacity: 1 } },
    polygon: { label: 'Poligon', style: { color: '#dc2626', interiorColor: null, borderWidth: 1.5, opacity: 1 } },
    polyline: { label: 'Garis bersambung', style: { color: '#dc2626', borderWidth: 1.5, opacity: 1 } },
    cloud: { label: 'Awan revisi', style: { color: '#dc2626', interiorColor: null, borderWidth: 1.5, opacity: 1 } },
    stamp: { label: 'Stempel', style: { opacity: 1 } },
    image: { label: 'Sisipkan gambar', style: { opacity: 1 } },
    attachment: { label: 'Lampirkan file', icon: 'attach', style: { color: '#2563eb', opacity: 1 } },
    'measure-distance': { label: 'Ukur jarak', icon: 'ruler', style: { color: '#2563eb', borderWidth: 1, opacity: 1 } },
    'measure-perimeter': { label: 'Ukur keliling', icon: 'polyline', style: { color: '#2563eb', borderWidth: 1, opacity: 1 } },
    'measure-area': { label: 'Ukur luas', icon: 'area', style: { color: '#2563eb', interiorColor: '#bfdbfe', borderWidth: 1, opacity: 0.6 } },
  };
  const EXTRA_LABELS = { caret: 'Sisipan', unknown: 'Komentar' };
  R.annotLabel = (type) => TOOLS[type]?.label || EXTRA_LABELS[type] || 'Komentar';
  R.annotIcon = (type) => TOOLS[type]?.icon || (TOOLS[type] ? type.replace('note', 'comment') : 'comment');

  const STAMPS = [
    ['DISETUJUI', '#059669'],
    ['DITOLAK', '#dc2626'],
    ['DITERIMA', '#2563eb'],
    ['LUNAS', '#059669'],
    ['RAHASIA', '#dc2626'],
    ['DRAF', '#6b7280'],
    ['FINAL', '#2563eb'],
    ['TINJAU ULANG', '#d97706'],
    ['SALINAN', '#2563eb'],
    ['SEGERA', '#dc2626'],
    ['BATAL', '#6b7280'],
  ];
  const STATUS = [['none', 'Tanpa status'], ['accepted', 'Diterima'], ['rejected', 'Ditolak'], ['completed', 'Selesai'], ['cancelled', 'Dibatalkan']];
  R.annotStatus = STATUS;

  const styleOf = (type) => ({ ...TOOLS[type]?.style, ...(R.prefs.styles?.[type] || {}) });
  const saveStyle = (type, patch) => R.setPref({ styles: { ...R.prefs.styles, [type]: { ...(R.prefs.styles?.[type] || {}), ...patch } } });

  const A = {};
  R.annot = A;
  let selected = null; // { tab, page, id }
  let clipboard = null; // { text } = penanda di papan klip Windows bahwa komentarlah yang terakhir disalin

  const pageSize = (tab, i) => tab.info.pages[i];
  const find = (tab, pageIndex, id) => R.objectsNow(tab, pageIndex)?.annotations.find((a) => a.id === id) || null;
  A.selected = () => (selected && selected.tab === R.current() ? find(selected.tab, selected.page, selected.id) : null);

  function allowed(tab) {
    if (tab.info.permissions.annotate) return true;
    showToast('Pembuat dokumen ini melarang komentar. Buka kuncinya lewat alat Buka Kunci bila Anda berhak.', 'warning');
    return false;
  }

  // ---------------------------------------------------------------------------
  // Perubahan ke mesin
  // ---------------------------------------------------------------------------
  const send = (tab, actions, label) => R.change(tab, 'sessionAnnotate', { actions, label });

  async function create(tab, spec, { selectAfter = true, label } = {}) {
    if (!allowed(tab)) return null;
    const res = await send(tab, [{ action: 'create', spec: { author: R.author, ...styleOf(spec.type), ...spec } }], label || `Tambah ${R.annotLabel(spec.type).toLowerCase()}`);
    if (!res.ok) return null;
    const id = res.ids[0];
    await R.loadObjects(tab, spec.pageIndex);
    if (selectAfter) A.select(tab, find(tab, spec.pageIndex, id));
    return id;
  }
  A.create = create;

  async function update(tab, ann, patch, label) {
    const res = await send(tab, [{ action: 'update', pageIndex: ann.pageIndex, id: ann.id, patch }], label);
    if (res.ok) await R.loadObjects(tab, ann.pageIndex);
    return res.ok;
  }
  A.update = update;

  A.remove = async (tab, list) => {
    const items = [].concat(list).filter((a) => !a.locked);
    if (!items.length) {
      showToast('Komentar ini dikunci.', 'warning');
      return;
    }
    A.select(tab, null);
    await send(tab, items.map((a) => ({ action: 'delete', pageIndex: a.pageIndex, id: a.id })), items.length > 1 ? `Hapus ${items.length} komentar` : 'Hapus komentar');
  };
  A.reply = (tab, ann, contents) => send(tab, [{ action: 'create', spec: { type: 'note', pageIndex: ann.pageIndex, replyTo: ann.id, author: R.author, contents } }], 'Balas komentar');
  A.setStatus = (tab, ann, status) => send(tab, [{ action: 'create', spec: { type: 'note', pageIndex: ann.pageIndex, replyTo: ann.id, author: R.author, status } }], 'Ubah status komentar');

  // ---------------------------------------------------------------------------
  // Kena-tidaknya kursor pada komentar
  // ---------------------------------------------------------------------------
  const segmentDistance = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };

  function touches(tab, ann, at) {
    const { width: W, height: H } = pageSize(tab, at.page);
    const slack = 5 / tab.view.pxPerPt(at.page) + (ann.borderWidth || 0) / 2;
    const near = (points, closed) => {
      for (let i = 0; i < points.length - (closed ? 0 : 1); i++) {
        const [ax, ay] = points[i];
        const [bx, by] = points[(i + 1) % points.length];
        if (segmentDistance(at.x * W, at.y * H, ax * W, ay * H, bx * W, by * H) <= slack) return true;
      }
      return false;
    };
    const pad = { x: slack / W, y: slack / H };
    const inBox = at.x >= ann.xNorm - pad.x && at.x <= ann.xNorm + ann.wNorm + pad.x && at.y >= ann.yNorm - pad.y && at.y <= ann.yNorm + ann.hNorm + pad.y;
    if (ann.quads?.length) {
      return ann.quads.some((q) => {
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        return at.x >= Math.min(...xs) && at.x <= Math.max(...xs) && at.y >= Math.min(...ys) && at.y <= Math.max(...ys);
      });
    }
    if (ann.type === 'callout' && ann.calloutLine && near(ann.calloutLine, false)) return true;
    if (!inBox) return false;
    if (ann.line) return near([[ann.line[0], ann.line[1]], [ann.line[2], ann.line[3]]], false);
    if (ann.inkList) return ann.inkList.some((stroke) => near(stroke, false) || stroke.length === 1);
    if (ann.vertices) return Boolean(ann.interiorColor) || near(ann.vertices, ann.type !== 'polyline' && ann.type !== 'measure-perimeter');
    if (ann.type === 'rectangle' && !ann.interiorColor && !ann.contents) {
      const { xNorm: x, yNorm: y, wNorm: w, hNorm: h } = ann;
      return near([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true);
    }
    if (ann.type === 'ellipse') {
      const u = (at.x - ann.xNorm - ann.wNorm / 2) / (ann.wNorm / 2 || 1);
      const v = (at.y - ann.yNorm - ann.hNorm / 2) / (ann.hNorm / 2 || 1);
      const r = Math.hypot(u, v);
      const ring = slack / Math.min((ann.wNorm * W) / 2, (ann.hNorm * H) / 2);
      return ann.interiorColor || ann.contents ? r <= 1 + ring : Math.abs(r - 1) <= ring;
    }
    return true;
  }

  A.hit = (tab, at) => {
    if (!tab.view.annotations) return null;
    const list = R.objectsNow(tab, at.page)?.annotations || [];
    for (let i = list.length - 1; i >= 0; i--) if (!list[i].hidden && !list[i].inReplyTo && touches(tab, list[i], at)) return list[i];
    return null;
  };
  A.movable = (ann) => !ann.locked && !MARKUP.has(ann.type);

  // ---------------------------------------------------------------------------
  // Pilihan, bingkai & pegangan
  // ---------------------------------------------------------------------------
  A.select = (tab, ann) => {
    closePopover();
    selected = ann ? { tab, page: ann.pageIndex, id: ann.id } : null;
    if (ann) R.clearSelection(tab);
    redrawFrame(tab);
    syncStyleBar();
    R.emit('annot-selected', tab, ann || null);
    if (ann && ann.type === 'note') openPopover(tab, ann);
  };

  function redrawFrame(tab) {
    document.querySelectorAll('.ann-frame').forEach((n) => n.remove());
    if (!selected || selected.tab !== tab) return;
    const page = tab.view.mounted.get(selected.page);
    const ann = find(tab, selected.page, selected.id);
    if (!page || !ann) return;
    page.overlay.append(frameFor(tab, page, ann));
  }

  const pct = (r) => ({ left: `${r.xNorm * 100}%`, top: `${r.yNorm * 100}%`, width: `${r.wNorm * 100}%`, height: `${r.hNorm * 100}%` });

  function frameFor(tab, page, ann) {
    const frame = el(`div.ann-frame${MARKUP.has(ann.type) ? '.plain' : ''}`, { style: pct(ann) });
    if (ann.locked) frame.append(el('span.ann-lock', {}, icon('lock', 11)));
    const bar = el(
      'div.ann-bar.keep',
      {},
      ann.type === 'freetext' || ann.type === 'callout' ? iconButton('edit', 'Ubah teks (Enter)', () => A.edit(tab, ann)) : null,
      iconButton('comment', ann.replies?.length ? `Komentar dan ${ann.replies.length} balasan` : 'Komentar', () => openPopover(tab, ann)),
      iconButton('trash', 'Hapus (Delete)', () => A.remove(tab, ann), { disabled: ann.locked })
    );
    // Dekat tepi atas halaman, bilah pindah ke bawah bingkai supaya tidak terpotong.
    if (ann.yNorm * page.height < 40) bar.classList.add('below');
    frame.append(bar);
    if (ann.locked || MARKUP.has(ann.type) || ann.type === 'note' || ann.type === 'attachment') return frame;

    const points = TWO_POINT.has(ann.type) && ann.line ? [[ann.line[0], ann.line[1]], [ann.line[2], ann.line[3]]] : VERTEX.has(ann.type) ? ann.vertices : null;
    if (points) {
      points.forEach(([x, y], k) => frame.append(pointHandle(tab, page, ann, points, k, x, y)));
    } else if (BOXED.has(ann.type)) {
      for (const dir of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) frame.append(boxHandle(tab, page, ann, dir, frame));
    }
    return frame;
  }

  /** Jari menggeser komentar yang sudah dipilih dan menarik titiknya. Komentar lain cukup diketuk, supaya menggulir tidak memindahkannya. */
  A.finger = (tab, at, point) => {
    const ann = selected?.tab === tab ? find(tab, selected.page, selected.id) : null;
    const frame = ann && tab.view.root.querySelector('.ann-frame');
    if (!frame) return null;
    const under = at?.inside && A.hit(tab, at);
    const handle = S.nearHandle(frame.querySelectorAll('.ann-dot'), point, frame, under && under.id !== ann.id);
    if (handle) return handle;
    return under && A.movable(ann) && under.id === ann.id ? { use: 'tool', menu: true } : null;
  };

  /** Seret sebuah pegangan; move(at) dipanggil terus, done(at) saat dilepas. Yang dibatalkan kembali seperti semula. */
  function dragHandle(node, tab, pageIndex, move, done) {
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      node.setPointerCapture(e.pointerId);
      const locate = (ev) => {
        const at = tab.view.locate(ev.clientX, ev.clientY);
        if (!at || at.page !== pageIndex) return null;
        return { ...at, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1), shift: ev.shiftKey };
      };
      let last = null;
      const onMove = (ev) => {
        const at = locate(ev);
        if (at) move((last = at));
      };
      const onUp = (ev) => {
        node.removeEventListener('pointermove', onMove);
        node.removeEventListener('pointerup', onUp);
        node.removeEventListener('pointercancel', onUp);
        if (last && ev.type === 'pointerup') done(last);
        else if (last) {
          clearPreview(tab.view.mounted.get(pageIndex));
          redrawFrame(tab);
        }
      };
      node.addEventListener('pointermove', onMove);
      node.addEventListener('pointerup', onUp);
      node.addEventListener('pointercancel', onUp);
    });
    return node;
  }

  function pointHandle(tab, page, ann, points, k, x, y) {
    const node = el('i.ann-dot.keep', { style: { left: `${((x - ann.xNorm) / (ann.wNorm || 1e-6)) * 100}%`, top: `${((y - ann.yNorm) / (ann.hNorm || 1e-6)) * 100}%` } });
    const moved = (at) => points.map((p, i) => (i === k ? [at.x, at.y] : p));
    return dragHandle(
      node,
      tab,
      page.index,
      (at) => preview(tab, page, { ...ann, vertices: ann.line ? undefined : moved(at), line: ann.line ? moved(at).flat() : undefined }),
      (at) => update(tab, ann, ann.line ? { line: moved(at).flat() } : { vertices: moved(at) }, 'Ubah bentuk')
    );
  }

  function boxHandle(tab, page, ann, dir, frame) {
    const keepRatio = ann.type === 'stamp' || ann.type === 'image';
    const node = el(`i.ann-dot.keep.${dir}`);
    const { width: W, height: H } = pageSize(tab, page.index);
    const rectFrom = (at) => {
      let [x0, y0, x1, y1] = [ann.xNorm, ann.yNorm, ann.xNorm + ann.wNorm, ann.yNorm + ann.hNorm];
      if (dir.includes('w')) x0 = Math.min(at.x, x1 - 4 / W);
      if (dir.includes('e')) x1 = Math.max(at.x, x0 + 4 / W);
      if (dir.includes('n')) y0 = Math.min(at.y, y1 - 4 / H);
      if (dir.includes('s')) y1 = Math.max(at.y, y0 + 4 / H);
      if (keepRatio !== at.shift && dir.length === 2) {
        const ratio = (ann.wNorm * W) / (ann.hNorm * H || 1);
        const h = ((x1 - x0) * W) / ratio / H;
        if (dir.includes('n')) y0 = y1 - h;
        else y1 = y0 + h;
      }
      return { xNorm: x0, yNorm: y0, wNorm: x1 - x0, hNorm: y1 - y0 };
    };
    return dragHandle(node, tab, page.index, (at) => Object.assign(frame.style, pct(rectFrom(at))), (at) => update(tab, ann, rectFrom(at), 'Ubah ukuran'));
  }

  let moving = null;
  A.startMove = (tab, ann, at, e) => {
    if (!A.movable(ann) || R.clicks > 1) return false;
    if (!selected || selected.id !== ann.id) A.select(tab, ann);
    moving = { ann, at, dx: 0, dy: 0 };
    return true;
  };
  A.move = (tab, at) => {
    if (!moving || at.page !== moving.at.page) return;
    const { ann } = moving;
    closePopover();
    moving.dx = clamp(at.x - moving.at.x, -ann.xNorm, 1 - ann.xNorm - ann.wNorm);
    moving.dy = clamp(at.y - moving.at.y, -ann.yNorm, 1 - ann.yNorm - ann.hNorm);
    const frame = document.querySelector('.ann-frame');
    if (!frame) return;
    if (!moving.ghost) {
      moving.ghost = ghostOf(tab, ann);
      if (moving.ghost) frame.prepend(moving.ghost);
    }
    Object.assign(frame.style, pct({ ...ann, xNorm: ann.xNorm + moving.dx, yNorm: ann.yNorm + moving.dy }));
  };
  A.endMove = async (tab, at, e, moved) => {
    const done = moving;
    moving = null;
    if (!done) return;
    if (!moved || (!done.dx && !done.dy)) {
      done.ghost?.remove();
      redrawFrame(tab);
      return;
    }
    const { ann, dx, dy } = done;
    const ok = await update(tab, ann, { xNorm: ann.xNorm + dx, yNorm: ann.yNorm + dy, wNorm: ann.wNorm, hNorm: ann.hNorm }, 'Pindahkan komentar');
    if (!ok) redrawFrame(tab);
  };
  A.cancelMove = (tab) => {
    moving = null;
    redrawFrame(tab);
  };

  /** Salinan gambar komentar dari canvas, supaya terlihat ikut bergerak. */
  function ghostOf(tab, ann) {
    const page = tab.view.mounted.get(ann.pageIndex);
    if (!page?.base.width || tab.view.rotation) return null;
    const { width, height } = page.base;
    const [w, h] = [Math.max(1, Math.round(ann.wNorm * width)), Math.max(1, Math.round(ann.hNorm * height))];
    const ghost = el('canvas.ann-ghost');
    ghost.width = w;
    ghost.height = h;
    ghost.getContext('2d').drawImage(page.base, Math.round(ann.xNorm * width), Math.round(ann.yNorm * height), w, h, 0, 0, w, h);
    return ghost;
  }

  // ---------------------------------------------------------------------------
  // Pratinjau saat menggambar
  // ---------------------------------------------------------------------------
  const SVG = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  }

  function preview(tab, page, a) {
    clearPreview(page);
    const [w, h] = [page.width, page.height];
    const layer = svg('svg', { class: 'dv-draw', viewBox: `0 0 ${w} ${h}` });
    const stroke = { stroke: a.color || '#2563eb', 'stroke-width': Math.max(1, (a.borderWidth || 1) * tab.view.pxPerPt(page.index)), fill: a.interiorColor || 'none', 'fill-opacity': 0.35, opacity: a.opacity ?? 1, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
    const path = (points, closed) => svg('path', { ...stroke, d: `M${points.map(([x, y]) => `${(x * w).toFixed(1)},${(y * h).toFixed(1)}`).join('L')}${closed ? 'Z' : ''}`, ...(closed ? {} : { fill: 'none' }) });
    if (a.inkList) a.inkList.forEach((s) => layer.append(path(s, false)));
    else if (a.line) layer.append(path([[a.line[0], a.line[1]], [a.line[2], a.line[3]]], false));
    else if (a.vertices) layer.append(path(a.vertices, a.type === 'polygon' || a.type === 'measure-area'));
    else if (a.type === 'ellipse') layer.append(svg('ellipse', { ...stroke, cx: (a.xNorm + a.wNorm / 2) * w, cy: (a.yNorm + a.hNorm / 2) * h, rx: (a.wNorm / 2) * w, ry: (a.hNorm / 2) * h }));
    else if (a.wNorm !== undefined) layer.append(svg('rect', { ...stroke, x: a.xNorm * w, y: a.yNorm * h, width: a.wNorm * w, height: a.hNorm * h, rx: a.type === 'cloud' ? 8 : 0 }));
    if (a.calloutLine) layer.append(path(a.calloutLine, false));
    page.drawing = layer;
    page.overlay.append(layer);
    if (a.label) {
      page.drawLabel = page.overlay.appendChild(el('div.dv-measure', { style: { left: `${a.labelAt[0] * 100}%`, top: `${a.labelAt[1] * 100}%` } }, a.label));
    }
  }
  function clearPreview(page) {
    page?.drawing?.remove();
    page?.drawLabel?.remove();
    if (page) page.drawing = page.drawLabel = null;
  }

  // Goresan pratinjau tetap tampil sampai mesin selesai menggambar komentar aslinya, supaya tidak berkedip.
  let waiting = []; // { page, nodes, revision }
  function sweep(page) {
    waiting = waiting.filter((w) => {
      if (w.page !== page || w.revision === null || page.revision < w.revision) return true;
      w.nodes.forEach((n) => n.remove());
      return false;
    });
  }
  R.on('painted', (_tab, page) => sweep(page));
  R.on('unmount', (_tab, page) => (waiting = waiting.filter((w) => w.page !== page)));

  async function finish(tab, page, spec, options) {
    const entry = { page, nodes: [page.drawing, page.drawLabel].filter(Boolean), revision: null };
    page.drawing = page.drawLabel = null;
    waiting.push(entry);
    const id = await create(tab, spec, options);
    entry.revision = id ? tab.info.revision : -1;
    if (id) sweep(page);
    else entry.nodes.forEach((n) => n.remove());
    return id;
  }

  // ---------------------------------------------------------------------------
  // Pengukuran
  // ---------------------------------------------------------------------------
  const MM_PER = { mm: 1, cm: 10, m: 1000, km: 1e6, in: 25.4, ft: 304.8 };
  const scaleOf = () => ({ ratio: 1, unit: 'cm', precision: 2, ...R.prefs.measure });
  function measured(tab, type, pageIndex, points) {
    const { width: W, height: H } = pageSize(tab, pageIndex);
    const { ratio, unit, precision } = scaleOf();
    const pts = points.map(([x, y]) => [x * W * PT_TO_MM * ratio, y * H * PT_TO_MM * ratio]);
    let value = 0;
    if (type === 'measure-area') {
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        value += ax * by - bx * ay;
      }
      value = Math.abs(value) / 2 / MM_PER[unit] ** 2;
    } else {
      for (let i = 1; i < pts.length; i++) value += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      value /= MM_PER[unit];
    }
    const text = `${value.toLocaleString('id-ID', { minimumFractionDigits: precision, maximumFractionDigits: precision })} ${unit}${type === 'measure-area' ? '²' : ''}`;
    return { text, value };
  }

  async function measureSettings() {
    const now = scaleOf();
    const ratio = el('input.input', { type: 'number', min: '0.0001', step: 'any', value: String(now.ratio) });
    const unit = select(Object.keys(MM_PER).map((u) => [u, u]), now.unit);
    const precision = select([0, 1, 2, 3, 4].map((n) => [n, String(n)]), now.precision);
    const ok = await dialog({
      title: 'Skala pengukuran',
      width: 420,
      body: [
        field('Skala gambar 1 :', ratio, 'Contoh: 100 untuk denah berskala 1:100. Isi 1 untuk ukuran di kertas.'),
        el('div.field-row', {}, field('Satuan', unit), field('Angka di belakang koma', precision)),
      ],
      actions: [{ label: 'Batal', value: false }, { label: 'Simpan', value: true, primary: true }],
    });
    if (!ok) return;
    if (!(Number(ratio.value) > 0)) showToast('Skala harus lebih besar dari nol.', 'warning');
    else R.setPref({ measure: { ratio: Number(ratio.value), unit: unit.value, precision: Number(precision.value) } });
  }

  // ---------------------------------------------------------------------------
  // Alat: markup teks
  // ---------------------------------------------------------------------------
  A.markSelection = async (tab, type, { openNote = false } = {}) => {
    if (!allowed(tab)) return;
    const parts = await R.selectionQuads(tab);
    if (!parts.length) return;
    R.clearSelection(tab);
    const style = styleOf(type);
    const res = await send(tab, parts.map(({ pageIndex, quads }) => ({ action: 'create', spec: { type, pageIndex, quads, author: R.author, ...style } })), R.annotLabel(type));
    if (!res.ok || !openNote) return;
    await R.loadObjects(tab, parts[0].pageIndex);
    const ann = find(tab, parts[0].pageIndex, res.ids[0]);
    if (ann) {
      A.select(tab, ann);
      openPopover(tab, ann);
    }
  };

  function markupTool(type) {
    let area = null;
    const textDrag = R.tools.select;
    const fallback = R.areaTool({
      onArea: (tab, r) =>
        create(tab, { type, pageIndex: r.pageIndex, quads: [[r.xNorm, r.yNorm, r.xNorm + r.wNorm, r.yNorm, r.xNorm, r.yNorm + r.hNorm, r.xNorm + r.wNorm, r.yNorm + r.hNorm]] }, { selectAfter: false }),
    });
    return {
      cursor: 'text',
      down(tab, at, e) {
        if (!at) return;
        const caret = R.caretAt(tab, at);
        // Tidak ada teks di dekat kursor (mis. hasil scan): sorot area bebas.
        area = !caret || caret.distance > 14;
        if (area) fallback.down(tab, at, e);
        else textDrag.down(tab, at, e, true);
      },
      move: (tab, at, e) => (area ? fallback : textDrag).move(tab, at, e),
      async up(tab, at, e, moved) {
        if (area) {
          fallback.up(tab, at, e, moved);
          return;
        }
        textDrag.cancel(tab);
        if (tab.selection) await A.markSelection(tab, type);
      },
      cancel(tab) {
        fallback.cancel();
        textDrag.cancel(tab);
        if (!area) R.clearSelection(tab);
      },
      off: () => fallback.off(),
      key: escapeTool,
    };
  }
  function escapeTool(tab, e) {
    if (e.key !== 'Escape') return false;
    R.setTool('select');
    return true;
  }

  // ---------------------------------------------------------------------------
  // Alat: bentuk seret
  // ---------------------------------------------------------------------------
  function dragTool(type) {
    let start = null;
    let shape = null;
    const make = (tab, at, e) => {
      const x = clamp(at.x, 0, 1);
      const y = clamp(at.y, 0, 1);
      const { width: W, height: H } = pageSize(tab, start.page);
      if (type === 'line' || type === 'arrow' || type === 'measure-distance') {
        let [dx, dy] = [(x - start.x) * W, (y - start.y) * H];
        if (e.shiftKey) {
          const angle = (Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * Math.PI) / 12;
          const length = Math.hypot(dx, dy);
          [dx, dy] = [Math.cos(angle) * length, Math.sin(angle) * length];
        }
        const line = [start.x, start.y, clamp(start.x + dx / W, 0, 1), clamp(start.y + dy / H, 0, 1)];
        if (type !== 'measure-distance') return { line };
        return { line, label: measured(tab, type, start.page, [[line[0], line[1]], [line[2], line[3]]]).text, labelAt: [line[2], line[3]] };
      }
      let w = x - start.x;
      let h = y - start.y;
      if (e.shiftKey) h = (Math.sign(h) || 1) * ((Math.abs(w) * W) / H);
      return { xNorm: Math.min(start.x, start.x + w), yNorm: Math.min(start.y, start.y + h), wNorm: Math.abs(w), hNorm: Math.abs(h) };
    };
    return {
      cursor: 'crosshair',
      down(tab, at) {
        start = at ? { page: at.page, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1) } : null;
        shape = null;
        if (at) A.select(tab, null);
      },
      move(tab, at, e) {
        if (!start || !at || at.page !== start.page) return;
        shape = make(tab, at, e);
        const page = tab.view.mounted.get(start.page);
        if (page) preview(tab, page, { type, ...styleOf(type), ...shape });
      },
      async up(tab, at, e, moved) {
        const page = start && tab.view.mounted.get(start.page);
        const pageIndex = start?.page;
        const done = shape;
        start = shape = null;
        if (!page) return;
        if (!moved || !done) {
          clearPreview(page);
          return;
        }
        const { label, labelAt, ...geometry } = done;
        const spec = { type, pageIndex, ...geometry };
        if (type === 'measure-distance') Object.assign(spec, { measure: scaleOf(), contents: label });
        await finish(tab, page, spec);
        if (!e.ctrlKey) R.setTool('select');
      },
      cancel(tab) {
        tab.view.mounted.forEach(clearPreview);
        start = shape = null;
      },
      key: escapeTool,
    };
  }

  // ---------------------------------------------------------------------------
  // Alat: pena
  // ---------------------------------------------------------------------------
  function inkTool() {
    let strokes = [];
    let target = null; // { tab, page }
    let timer = null;
    const commit = async () => {
      clearTimeout(timer);
      if (!strokes.length) return;
      const { tab, page } = target;
      const inkList = strokes.filter((s) => s.length > 1);
      strokes = [];
      if (inkList.length) await finish(tab, page, { type: 'ink', pageIndex: page.index, inkList }, { selectAfter: false });
      else clearPreview(page);
    };
    return {
      cursor: 'crosshair',
      commit,
      down(tab, at) {
        if (!at) return;
        clearTimeout(timer);
        const page = tab.view.mounted.get(at.page);
        if (target && target.page !== page) commit();
        target = { tab, page };
        strokes.push([[at.x, at.y]]);
      },
      move(tab, at) {
        if (!target || !at || at.page !== target.page.index || !strokes.length) return;
        strokes[strokes.length - 1].push([clamp(at.x, 0, 1), clamp(at.y, 0, 1)]);
        preview(tab, target.page, { type: 'ink', ...styleOf('ink'), inkList: strokes });
      },
      up() {
        // Goresan berurutan (mis. huruf) digabung menjadi satu komentar.
        timer = setTimeout(commit, 900);
      },
      /** Goresan yang dibatalkan hilang dari layar; goresan sebelumnya yang belum tersimpan tetap ditunggu seperti biasa. */
      cancel(tab) {
        strokes.pop();
        if (!strokes.length) {
          clearPreview(target?.page);
          return;
        }
        preview(tab, target.page, { type: 'ink', ...styleOf('ink'), inkList: strokes });
        timer = setTimeout(commit, 900);
      },
      off: commit,
      key: escapeTool,
    };
  }

  // ---------------------------------------------------------------------------
  // Alat: titik demi titik (poligon, garis bersambung, ukur keliling & luas)
  // ---------------------------------------------------------------------------
  function pointsTool(type) {
    let points = [];
    let target = null;
    const closed = type === 'polygon' || type === 'measure-area';
    const draw = (extra) => {
      const all = extra ? [...points, extra] : points;
      const { tab, page } = target;
      const shape = { type, ...styleOf(type), vertices: all };
      if (type.startsWith('measure') && all.length > 1) Object.assign(shape, { label: measured(tab, type, page.index, all).text, labelAt: all[all.length - 1] });
      preview(tab, page, shape);
    };
    const reset = () => {
      if (target) clearPreview(target.page);
      points = [];
      target = null;
    };
    const complete = async () => {
      const done = { points, target };
      if (!target || points.length < (closed ? 3 : 2)) {
        reset();
        return;
      }
      points = [];
      target = null;
      const spec = { type, pageIndex: done.target.page.index, vertices: done.points };
      if (type.startsWith('measure')) Object.assign(spec, { measure: scaleOf(), contents: measured(done.target.tab, type, spec.pageIndex, done.points).text });
      await finish(done.target.tab, done.target.page, spec);
      R.setTool('select');
    };
    return {
      cursor: 'crosshair',
      on: () => showToast('Klik setiap titik, lalu klik ganda atau tekan Enter untuk selesai.', 'info'),
      up(tab, at, e) {
        if (!at?.inside || R.clicks > 1) return;
        const page = tab.view.mounted.get(at.page);
        if (target && target.page !== page) return;
        target = { tab, page };
        points.push([at.x, at.y]);
        draw();
      },
      hover(tab, at) {
        if (target && at?.page === target.page.index) draw([clamp(at.x, 0, 1), clamp(at.y, 0, 1)]);
      },
      double: complete,
      key(tab, e) {
        if (e.key === 'Enter') complete();
        else if (e.key === 'Backspace' && points.length) {
          points.pop();
          if (points.length) draw();
          else reset();
        } else if (e.key === 'Escape') {
          if (target) reset();
          else R.setTool('select');
        } else return false;
        return true;
      },
      off: reset,
    };
  }

  // ---------------------------------------------------------------------------
  // Alat: catatan, teks, penunjuk, stempel, gambar, lampiran
  // ---------------------------------------------------------------------------
  const centered = (tab, at, w, h) => {
    const size = pageSize(tab, at.page);
    const [wNorm, hNorm] = [Math.min(1, w / size.width), Math.min(1, h / size.height)];
    return { pageIndex: at.page, xNorm: clamp(at.x - wNorm / 2, 0, 1 - wNorm), yNorm: clamp(at.y - hNorm / 2, 0, 1 - hNorm), wNorm, hNorm };
  };
  const clickTool = (run) => ({
    cursor: 'crosshair',
    up(tab, at, e) {
      if (at?.inside) run(tab, at, e);
    },
    key: escapeTool,
  });

  const noteTool = clickTool(async (tab, at) => {
    R.setTool('select');
    const id = await create(tab, { type: 'note', ...centered(tab, at, 20, 20), contents: '' });
    const ann = id && find(tab, at.page, id);
    if (ann) openPopover(tab, ann, { focus: true });
  });

  function textTool(type) {
    let tip = null;
    const area = R.areaTool({
      onArea: (tab, r) => (type === 'callout' ? place(tab, r) : openText(tab, { type, ...r })),
      onClick: (tab, at) => {
        const size = pageSize(tab, at.page);
        const box = { pageIndex: at.page, xNorm: at.x, yNorm: at.y, wNorm: Math.min(180 / size.width, 1 - at.x), hNorm: Math.min(24 / size.height, 1 - at.y) };
        if (type === 'callout') place(tab, { ...box, xNorm: clamp(at.x + 60 / size.width, 0, 1 - box.wNorm), yNorm: clamp(at.y - 60 / size.height, 0, 1) }, at);
        else openText(tab, { type, ...box });
      },
    });
    // Callout: titik tekan menjadi ujung panah, kotak teks berada di titik lepas.
    const place = (tab, r, point = tip) => {
      const size = pageSize(tab, r.pageIndex);
      const end = point || { x: r.xNorm, y: r.yNorm + r.hNorm };
      const w = 150 / size.width;
      const h = 34 / size.height;
      const far = { x: Math.abs(end.x - r.xNorm) > Math.abs(end.x - r.xNorm - r.wNorm) ? r.xNorm : r.xNorm + r.wNorm, y: Math.abs(end.y - r.yNorm) > Math.abs(end.y - r.yNorm - r.hNorm) ? r.yNorm : r.yNorm + r.hNorm };
      const box = { xNorm: clamp(far.x < end.x ? far.x - w : far.x, 0, 1 - w), yNorm: clamp(far.y - h / 2, 0, 1 - h), wNorm: w, hNorm: h };
      const side = end.x < box.xNorm ? box.xNorm : end.x > box.xNorm + w ? box.xNorm + w : box.xNorm + w / 2;
      const edgeY = side === box.xNorm + w / 2 ? (end.y < box.yNorm ? box.yNorm : box.yNorm + h) : box.yNorm + h / 2;
      openText(tab, { type, pageIndex: r.pageIndex, ...box, calloutLine: [[end.x, end.y], [side, edgeY]] });
    };
    return {
      ...area,
      down(tab, at, e) {
        tip = at;
        A.select(tab, null);
        area.down(tab, at, e);
      },
      key: escapeTool,
    };
  }

  /** Kotak ketik langsung di halaman, untuk teks baru maupun mengubah teks lama. */
  let openEditor = null;
  function openText(tab, spec, existing = null) {
    const page = tab.view.mounted.get(spec.pageIndex);
    if (!page || !allowed(tab)) return;
    R.setTool('select');
    const style = existing || { ...styleOf(spec.type) };
    const box = el('textarea.ann-text.keep', { value: existing?.contents || '', spellcheck: false, placeholder: 'Ketik di sini' });
    Object.assign(box.style, pct(spec), {
      fontSize: `calc(${style.fontSize || 12} * var(--pt))`,
      color: style.textColor || '#111827',
      background: style.interiorColor || 'rgba(255,255,255,.92)',
      textAlign: style.align || 'left',
    });
    if (spec.calloutLine) preview(tab, page, { ...styleOf('callout'), calloutLine: spec.calloutLine });
    page.overlay.append(box);
    const size = pageSize(tab, spec.pageIndex);
    let { wNorm, hNorm } = spec;
    const fit = () => {
      if (!box.offsetWidth) return; // layarnya sudah tersembunyi: ukuran terakhir yang berlaku
      box.style.height = 'auto';
      const needed = Math.max(spec.hNorm * page.height, box.scrollHeight + 2);
      box.style.height = `${Math.min(needed, (1 - spec.yNorm) * page.height)}px`;
      hNorm = box.offsetHeight / page.height;
      wNorm = box.offsetWidth / page.width;
    };
    box.addEventListener('input', fit);
    let closed = false;
    const done = async (keep) => {
      if (closed) return;
      closed = true;
      openEditor = null;
      const text = box.value.replace(/\s+$/, '');
      fit();
      box.remove();
      clearPreview(page);
      if (!keep) return;
      if (existing) {
        if (!text) await A.remove(tab, existing);
        else if (text !== existing.contents) await update(tab, existing, { contents: text, xNorm: spec.xNorm, yNorm: spec.yNorm, wNorm, hNorm: Math.max(hNorm, 8 / size.height) }, 'Ubah teks');
      } else if (text) await create(tab, { ...spec, contents: text, wNorm, hNorm });
    };
    box.addEventListener('blur', () => done(true));
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') done(false);
      else if (e.key === 'Enter' && e.ctrlKey) done(true);
    });
    openEditor = done;
    setTimeout(() => {
      box.focus();
      fit();
    }, 0);
  }
  const previousCommit = R.commitPending;
  R.commitPending = async (tab) => {
    await previousCommit?.(tab);
    await R.tools.ink.commit();
    await openEditor?.(true);
    await commitPopover();
  };

  A.edit = (tab, ann) => {
    if (ann.locked) return;
    if (ann.type === 'freetext' || ann.type === 'callout') openText(tab, ann, ann);
    else openPopover(tab, ann, { focus: true });
  };

  // ---- Stempel ----
  let pendingStamp = null;
  const stampTool = clickTool(async (tab, at) => {
    if (!pendingStamp) return;
    const { label, color, details } = pendingStamp;
    const sublabel = details ? [R.author, formatDate(new Date())].filter(Boolean).join(' • ') : '';
    const width = Math.max(110, label.length * 15 + 30, sublabel.length * 4.6 + 24);
    await create(tab, { type: 'stamp', ...centered(tab, at, width, sublabel ? 52 : 38), stamp: { label, sublabel, color }, contents: label });
    R.setTool('select');
  });

  function stampMenu(anchor) {
    const details = R.prefs.stampDetails !== false;
    const use = (label, color) => {
      pendingStamp = { label, color, details: R.prefs.stampDetails !== false };
      R.setTool('stamp', { force: true });
      showToast('Klik posisi stempel di halaman.', 'info');
    };
    const own = R.prefs.ownStamps || [];
    menu(anchor, [
      { node: el('div.stamp-grid', {}, [...STAMPS, ...own].map(([label, color]) => el('button.stamp-chip', { type: 'button', style: { color, borderColor: color }, onclick: () => { S.ui.closeMenu(); use(label, color); } }, label))) },
      '-',
      { label: 'Sertakan Nama & Waktu', checked: details, action: () => R.setPref({ stampDetails: !details }) },
      {
        label: 'Stempel dengan Teks Sendiri',
        icon: 'edit',
        action: async () => {
          const text = await prompt('Stempel baru', { label: 'Tulisan stempel', ok: 'Buat', validate: (v) => (v.trim() ? (v.length > 40 ? 'Paling banyak 40 huruf.' : '') : 'Isi tulisannya.') });
          if (!text) return;
          const label = text.trim().toUpperCase();
          R.setPref({ ownStamps: [[label, '#2563eb'], ...own.filter(([l]) => l !== label)].slice(0, 12) });
          use(label, '#2563eb');
        },
      },
      { label: 'Stempel dari Gambar', icon: 'image', action: () => pickImage() },
    ]);
  }

  // ---- Gambar ----
  let pendingImage = null;
  const imageTool = R.areaTool({
    onArea: (tab, r) => placeImage(tab, r, true),
    onClick: (tab, at) => {
      const size = pageSize(tab, at.page);
      const width = Math.min(pendingImage.width * 0.75, size.width * 0.4);
      placeImage(tab, centered(tab, at, width, (width * pendingImage.height) / pendingImage.width), false);
    },
  });
  async function placeImage(tab, r, fit) {
    if (!pendingImage) return;
    const size = pageSize(tab, r.pageIndex);
    const rect = { ...r };
    if (fit) {
      const scale = Math.min((r.wNorm * size.width) / pendingImage.width, (r.hNorm * size.height) / pendingImage.height);
      rect.wNorm = (pendingImage.width * scale) / size.width;
      rect.hNorm = (pendingImage.height * scale) / size.height;
    }
    await create(tab, { type: 'image', ...rect, image: pendingImage.dataUrl });
    R.setTool('select');
  }
  function loadImage(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ dataUrl, width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }
  async function useImage(dataUrl) {
    pendingImage = dataUrl && (await loadImage(dataUrl));
    if (!pendingImage) {
      showToast('Gambar ini tidak bisa dibaca. Pakai PNG atau JPG.', 'error');
      return;
    }
    R.setTool('image', { force: true });
    showToast('Klik posisi gambar, atau seret kotak untuk menentukan ukurannya.', 'info');
  }
  async function pickImage() {
    const picked = await api.pickSingleImage();
    const file = picked && (await S.pictureFile(picked));
    if (file) await useImage(await api.readImageDataUrl(file));
  }

  // ---- Lampiran ----
  const attachTool = clickTool(async (tab, at) => {
    R.setTool('select');
    const [file] = await api.pickFiles({ title: 'Pilih file yang dilampirkan' });
    if (file) await create(tab, { type: 'attachment', ...centered(tab, at, 14, 20), filePath: file, fileName: baseName(file), contents: baseName(file) });
  });

  // ---------------------------------------------------------------------------
  // Tautan dari teks terpilih
  // ---------------------------------------------------------------------------
  A.linkSelection = async (tab) => {
    const parts = await R.selectionQuads(tab);
    if (!parts.length) return;
    const url = el('input.input', { type: 'text', placeholder: 'https://contoh.co.id', spellcheck: false });
    const page = el('input.input', { type: 'number', min: 1, max: tab.info.pageCount, value: String(tab.view.current + 1) });
    const kind = select([['url', 'Alamat web atau email'], ['page', 'Halaman di dokumen ini']], 'url', () => {
      urlField.hidden = kind.value !== 'url';
      pageField.hidden = kind.value !== 'page';
    });
    const urlField = field('Alamat', url);
    const pageField = field(`Nomor halaman (1–${tab.info.pageCount})`, page);
    pageField.hidden = true;
    const error = el('div.field-error', { role: 'alert' });
    let target = null;
    await dialog({
      title: 'Jadikan tautan',
      width: 440,
      body: [field('Tujuan', kind), urlField, pageField, error],
      actions: [
        { label: 'Batal', value: false },
        {
          label: 'Buat Tautan',
          primary: true,
          value: true,
          run: () => {
            if (kind.value === 'page') {
              const n = Number(page.value);
              if (!(n >= 1 && n <= tab.info.pageCount)) return (error.textContent = 'Halaman itu tidak ada.'), false;
              target = { targetPage: n - 1 };
              return true;
            }
            let value = url.value.trim();
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) value = `mailto:${value}`;
            else if (value && !/^[a-z][a-z0-9+.-]*:/i.test(value)) value = `https://${value}`;
            if (!/^(https?:\/\/[^\s/]+\.[^\s]+|mailto:\S+)/i.test(value)) return (error.textContent = 'Alamat belum lengkap. Contoh: https://contoh.co.id'), false;
            target = { uri: value };
            return true;
          },
        },
      ],
    });
    if (!target) return;
    const links = parts.flatMap(({ pageIndex, quads }) =>
      quads.map((q) => {
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        return { pageIndex, xNorm: Math.min(...xs), yNorm: Math.min(...ys), wNorm: Math.max(...xs) - Math.min(...xs), hNorm: Math.max(...ys) - Math.min(...ys), ...target };
      })
    );
    R.clearSelection(tab);
    const res = await R.change(tab, 'sessionLinks', { add: links });
    if (res.ok) showToast('Tautan dibuat.', 'success');
  };

  /** Semua alamat web dan email yang tertulis di dokumen dijadikan tautan yang bisa diklik. */
  R.linkAddresses = async (tab) => {
    const found = await R.call(tab, 'sessionFindLinks');
    if (!found.ok) return showToast(found.error, 'error');
    if (!found.links.length) return showToast('Tidak ada alamat web atau email yang belum menjadi tautan.', 'info');
    const res = await R.change(tab, 'sessionLinks', { add: found.links, label: 'Jadikan alamat web sebagai tautan' });
    if (res.ok) showToast(`${found.links.length} tautan dibuat. Urungkan dengan Ctrl+Z.`, 'success');
    return undefined;
  };

  // ---------------------------------------------------------------------------
  // Kartu komentar: isi, status, balasan
  // ---------------------------------------------------------------------------
  let popover = null;
  function closePopover() {
    if (!popover) return;
    const done = popover;
    popover = null;
    done.save();
    done.node.remove();
  }
  async function commitPopover() {
    if (popover) await popover.save();
  }
  A.closePopover = closePopover;

  function openPopover(tab, ann, { focus = false } = {}) {
    closePopover();
    const text = el('textarea.textarea', { value: ann.contents || '', rows: 3, placeholder: 'Tulis komentar', 'aria-label': 'Isi komentar', readOnly: Boolean(ann.locked) });
    const reply = el('textarea.textarea.reply', { rows: 1, placeholder: 'Balas', 'aria-label': 'Balasan' });
    const status = select(STATUS, ann.status || 'none', async (value) => {
      await save();
      const res = await A.setStatus(tab, ann, value);
      if (res.ok) reopen();
    });
    status.setAttribute('aria-label', 'Status komentar');
    const save = async () => {
      if (text.value !== (ann.contents || '') && !ann.locked) {
        const contents = text.value;
        ann.contents = contents;
        await update(tab, ann, { contents }, 'Ubah isi komentar');
      }
      // Balasan yang sudah diketik ikut terkirim, sama seperti isi komentarnya.
      const answer = reply.value.trim();
      reply.value = '';
      return answer ? A.reply(tab, ann, answer) : null;
    };
    const sendReply = async () => {
      const res = await save();
      if (res?.ok) reopen();
    };
    const reopen = async () => {
      await R.loadObjects(tab, ann.pageIndex);
      const fresh = find(tab, ann.pageIndex, ann.id);
      if (fresh) openPopover(tab, fresh);
    };
    const node = el(
      'div.ann-card',
      { role: 'dialog', 'aria-label': `${R.annotLabel(ann.type)} dari ${ann.author || 'tanpa nama'}` },
      el(
        'div.ann-card-head',
        {},
        el('strong', {}, ann.author || 'Tanpa nama'),
        el('span', {}, formatDate(ann.modifiedAt || ann.createdAt)),
        iconButton('trash', 'Hapus komentar', () => A.remove(tab, ann), { disabled: ann.locked }),
        iconButton('close', 'Tutup', closePopover)
      ),
      text,
      (ann.replies || []).map((r) =>
        el('div.ann-reply', {}, el('div.ann-card-head', {}, el('strong', {}, r.author || 'Tanpa nama'), el('span', {}, formatDate(r.createdAt)), iconButton('trash', 'Hapus balasan', async () => { await save(); await A.remove(tab, { ...r, pageIndex: ann.pageIndex }); reopen(); })), el('p', {}, r.contents))
      ),
      reply,
      el(
        'div.ann-card-foot',
        {},
        status,
        el('button.btn.btn-sm.btn-primary', { type: 'button', onclick: () => (reply.value.trim() ? sendReply() : closePopover()) }, 'Simpan')
      )
    );
    node.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') closePopover();
      else if (e.key === 'Enter' && e.ctrlKey) (document.activeElement === reply ? sendReply() : closePopover());
    });
    document.body.append(node);
    popover = { node, save, tab, ann };
    placePopover();
    if (focus) text.focus();
  }

  const placePopover = () => popover && placeCard(popover);
  /** Taruh kartu di samping komentarnya, tanpa keluar dari sisi yang menampilkannya. */
  function placeCard({ tab, ann, node }) {
    const a = tab.view.toClient(ann.pageIndex, ann.xNorm, ann.yNorm);
    const b = tab.view.toClient(ann.pageIndex, ann.xNorm + ann.wNorm, ann.yNorm + ann.hNorm);
    const host = tab.view.root.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const right = Math.max(a.x, b.x) + 14;
    const left = Math.min(a.x, b.x) - box.width - 14;
    const x = right + box.width < host.right - 10 ? right : left > host.left + 6 ? left : host.right - box.width - 18;
    node.style.left = `${Math.max(host.left + 6, x)}px`;
    node.style.top = `${clamp(Math.min(a.y, b.y), host.top + 8, Math.max(host.top + 8, host.bottom - box.height - 12))}px`;
  }
  A.placeCard = placeCard;
  R.on('scroll', placePopover);

  A.focus = (tab, ann, { open = false } = {}) => {
    tab.view.reveal(ann.pageIndex, ann);
    R.loadObjects(tab, ann.pageIndex).then(() => {
      const fresh = find(tab, ann.pageIndex, ann.id);
      if (!fresh) return;
      A.select(tab, fresh);
      if (open) openPopover(tab, fresh);
    });
  };

  // ---------------------------------------------------------------------------
  // Salin, tempel, papan ketik, menu klik kanan
  // ---------------------------------------------------------------------------
  A.copySelected = (tab, run) => {
    const ann = A.selected();
    if (!ann) return false;
    if (run) copy(tab, ann);
    return true;
  };

  async function copy(tab, ann) {
    const res = await R.call(tab, 'sessionCopyComment', { pageIndex: ann.pageIndex, id: ann.id });
    if (!res.ok) {
      showToast(res.error, 'error');
      return;
    }
    clipboard = { text: ann.contents || R.annotLabel(ann.type) };
    api.copyText(clipboard.text);
    showToast('Komentar disalin. Tempel dengan Ctrl+V, juga di dokumen lain.', 'info');
  }

  async function paste(tab) {
    if (!allowed(tab)) return;
    const pageIndex = tab.view.current;
    const res = await R.change(tab, 'sessionPasteComment', { pageIndex, author: R.author });
    if (!res.ok) return;
    await R.loadObjects(tab, pageIndex);
    const ann = find(tab, pageIndex, res.ids[0]);
    A.select(tab, ann);
    if (ann) tab.view.reveal(pageIndex, ann);
  }

  document.addEventListener('paste', async (e) => {
    const tab = R.current();
    if (!tab || !R.isVisible() || R.isTyping() || S.ui.isDialogOpen()) return;
    // Tanpa ini tempelannya mendarat di dokumen sebelah, bukan di yang sedang dilihat.
    if (R.looking() !== tab) {
      if (clipboard || e.clipboardData?.files.length) R.tellReadOnly();
      return;
    }
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
    const ours = clipboard && e.clipboardData?.getData('text/plain').replace(/\r\n/g, '\n') === clipboard.text.replace(/\r\n?/g, '\n');
    if (file && !ours) {
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => useImage(reader.result);
      reader.readAsDataURL(file);
    } else if (clipboard) {
      e.preventDefault();
      await paste(tab);
    }
  });

  A.key = (tab, e) => {
    const ann = A.selected();
    if (!ann) return false;
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (e.key === 'Delete' || e.key === 'Backspace') A.remove(tab, ann);
    else if (e.key === 'Escape') A.select(tab, null);
    else if (e.key === 'Enter') A.edit(tab, ann);
    else if (step && A.movable(ann) && !e.altKey) {
      const size = pageSize(tab, ann.pageIndex);
      const d = e.shiftKey ? 10 : 1;
      update(tab, ann, { xNorm: clamp(ann.xNorm + (step[0] * d) / size.width, 0, 1 - ann.wNorm), yNorm: clamp(ann.yNorm + (step[1] * d) / size.height, 0, 1 - ann.hNorm), wNorm: ann.wNorm, hNorm: ann.hNorm }, 'Geser komentar');
    } else return false;
    return true;
  };

  R.contextItems.unshift((tab, at) => {
    const ann = at?.inside ? A.hit(tab, at) : null;
    if (ann) {
      A.select(tab, ann);
      return [
        { label: 'Buka Komentar', icon: 'comment', action: () => openPopover(tab, ann, { focus: true }) },
        ['freetext', 'callout'].includes(ann.type) && { label: 'Ubah Teks', icon: 'edit', action: () => A.edit(tab, ann) },
        { label: 'Salin Komentar', icon: 'copy', action: () => A.copySelected(tab, true) },
        ann.type === 'attachment' && { label: 'Simpan Lampiran', icon: 'download', action: () => R.saveAttachment(tab, ann) },
        { label: 'Kunci', checked: Boolean(ann.locked), action: () => update(tab, ann, { locked: !ann.locked }, ann.locked ? 'Buka kunci komentar' : 'Kunci komentar') },
        { label: 'Hapus', icon: 'trash', danger: true, disabled: ann.locked, action: () => A.remove(tab, ann) },
        '-',
      ].filter(Boolean);
    }
    const marks = tab.selection
      ? [
          { label: 'Stabilo', icon: 'highlight', action: () => A.markSelection(tab, 'highlight') },
          { label: 'Garis Bawah', icon: 'underline', action: () => A.markSelection(tab, 'underline') },
          { label: 'Coret', icon: 'strikeout', action: () => A.markSelection(tab, 'strikeout') },
          { label: 'Jadikan Tautan', icon: 'link', action: () => A.linkSelection(tab) },
        ]
      : [];
    return [
      ...marks,
      at?.inside && { label: 'Tambah Catatan di Sini', icon: 'comment', action: () => noteTool.up(tab, at, {}) },
      clipboard && { label: 'Tempel Komentar', icon: 'copy', action: () => paste(tab) },
    ].filter(Boolean);
  });

  // ---------------------------------------------------------------------------
  // Bilah alat komentar + gaya
  // ---------------------------------------------------------------------------
  for (const type of MARKUP) R.tools[type] = markupTool(type);
  for (const type of ['line', 'arrow', 'rectangle', 'ellipse', 'cloud', 'measure-distance']) R.tools[type] = dragTool(type);
  for (const type of ['polygon', 'polyline', 'measure-perimeter', 'measure-area']) R.tools[type] = pointsTool(type);
  Object.assign(R.tools, { note: noteTool, freetext: textTool('freetext'), callout: textTool('callout'), ink: inkTool(), stamp: stampTool, image: { ...imageTool, key: escapeTool }, attachment: attachTool });

  const toolButtons = new Map();
  const toolButton = (type) => {
    const node = iconButton(R.annotIcon(type), TOOLS[type].label, () => R.setTool(R.tool === type ? 'select' : type));
    toolButtons.set(type, node);
    return node;
  };
  const stampButton = iconButton('stamp', 'Stempel', () => stampMenu(stampButton));
  const imageButton = iconButton('image', 'Sisipkan gambar', () => pickImage());
  const measureButton = iconButton('ruler', 'Ukur', () =>
    menu(measureButton, [
      ...['measure-distance', 'measure-perimeter', 'measure-area'].map((type) => ({ label: TOOLS[type].label, icon: TOOLS[type].icon, checked: R.tool === type, action: () => R.setTool(type) })),
      '-',
      { label: `Skala 1 : ${scaleOf().ratio} (${scaleOf().unit})`, icon: 'settings', action: measureSettings },
    ])
  );
  const styleSlot = el('div.rd-group.style-slot');
  const group = (...nodes) => el('div.rd-group', {}, nodes);
  R.dom.bar2.append(
    group(toolButton('highlight'), toolButton('underline'), toolButton('strikeout'), toolButton('squiggly')),
    group(toolButton('note'), toolButton('freetext'), toolButton('callout')),
    group(toolButton('ink'), toolButton('line'), toolButton('arrow'), toolButton('rectangle'), toolButton('ellipse'), toolButton('polygon'), toolButton('polyline'), toolButton('cloud')),
    group(stampButton, imageButton, toolButton('attachment'), measureButton),
    styleSlot
  );

  function syncStyleBar() {
    const tab = R.current();
    const ann = tab ? A.selected() : null;
    const type = ann?.type || (TOOLS[R.tool] ? R.tool : null);
    for (const [name, node] of toolButtons) press(node, R.tool === name);
    press(stampButton, R.tool === 'stamp');
    press(imageButton, R.tool === 'image');
    press(measureButton, R.tool.startsWith('measure'));
    const style = type && TOOLS[type] ? { ...styleOf(type), ...(ann || {}) } : null;
    if (!style || ann?.locked) {
      styleSlot.replaceChildren();
      return;
    }
    const apply = (patch, label) => {
      saveStyle(type, patch);
      if (ann) update(tab, ann, patch, label);
      else syncStyleBar();
    };
    const has = (key) => key in TOOLS[type].style;
    styleSlot.replaceChildren(
      ...[
        has('color') && colorButton({ label: type === 'freetext' ? 'Warna garis tepi' : 'Warna', value: style.color, allowNone: type === 'freetext', onchange: (color) => apply({ color }, 'Ubah warna') }),
        has('interiorColor') && FILLABLE.has(type) && colorButton({ label: 'Warna isi', value: style.interiorColor, allowNone: true, onchange: (interiorColor) => apply({ interiorColor }, 'Ubah warna isi') }),
        has('textColor') && colorButton({ label: 'Warna teks', value: style.textColor, onchange: (textColor) => apply({ textColor }, 'Ubah warna teks') }),
        has('borderWidth') && labelled('Tebal', select([0, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12].filter((n) => n || type === 'freetext').map((n) => [n, `${n} pt`]), style.borderWidth, (v) => apply({ borderWidth: Number(v) }, 'Ubah tebal garis'))),
        has('fontSize') && labelled('Ukuran huruf', select([8, 9, 10, 11, 12, 14, 16, 18, 24, 32, 48].map((n) => [n, `${n} pt`]), style.fontSize, (v) => apply({ fontSize: Number(v) }, 'Ubah ukuran huruf'))),
        has('opacity') && labelled('Kepekatan', select([0.25, 0.4, 0.5, 0.6, 0.75, 1].map((n) => [n, `${n * 100}%`]), nearest([0.25, 0.4, 0.5, 0.6, 0.75, 1], style.opacity ?? 1), (v) => apply({ opacity: Number(v) }, 'Ubah kepekatan'))),
      ].filter(Boolean)
    );
  }
  const nearest = (list, value) => list.reduce((a, b) => (Math.abs(b - value) < Math.abs(a - value) ? b : a));
  const labelled = (label, node) => {
    node.title = label;
    node.setAttribute('aria-label', label);
    node.classList.add('mini');
    return node;
  };

  R.on('tool', (name) => {
    if (name !== 'select' && R.current()) A.select(R.current(), null);
    if (TOOLS[name] && !R.prefs.commentBar) R.toggleCommentBar(true);
    syncStyleBar();
  });
  R.on('objects', (tab, page) => {
    if (selected?.tab === tab && selected.page === page.index) {
      if (!find(tab, page.index, selected.id)) selected = null;
      redrawFrame(tab);
      syncStyleBar();
    }
  });
  R.on('leave', () => {
    closePopover();
    selected = null;
  });
  R.on('tab', syncStyleBar);
  document.addEventListener('app:view', ({ detail }) => detail !== 'reader' && closePopover());

  /** Nama yang tercatat di komentar. */
  R.askAuthor = async () => {
    const name = await prompt('Nama penulis komentar', { label: 'Nama', value: R.author, hint: 'Nama ini tertulis di setiap komentar dan stempel baru.', ok: 'Simpan', validate: (v) => (v.trim() ? '' : 'Isi nama Anda.') });
    if (name) R.setAuthor(name.trim());
    return R.author;
  };
  Object.assign(A, { checkbox });
})();
