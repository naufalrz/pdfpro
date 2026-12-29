// Edit PDF: teks dan gambar asli diubah langsung di halaman; teks, gambar, dan bentuk baru bisa ditambahkan.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const O = S.editObjects;
  const { kit, showToast } = S;
  const { el, icon, iconButton, menu, announce, clamp, baseName, dialog } = S.ui;
  const { textOf, tidy, splice, styleAt, common } = S.runs;

  const MM = 25.4 / 72;
  const PX = 0.75; // satu piksel gambar pada 96 dpi, dalam titik PDF
  const DRAFT = 'draft';
  const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
  const isText = (b) => b.kind === 'text';
  const isImage = (b) => b.kind === 'image';
  const isBoxy = (b) => b.kind === 'rect' || b.kind === 'ellipse';

  // [kunci, ikon, nama, petunjuk]
  const ACTS = [
    ['select', 'cursor', 'Pilih', 'Klik teks untuk mengubahnya. Seret teks atau gambar untuk memindahkannya.'],
    ['text', 'text', 'Teks', 'Klik di halaman lalu ketik, atau seret untuk menentukan lebarnya.'],
    ['image', 'image', 'Gambar', ''],
    ['find', 'search', 'Cari', ''],
    ['whiteout', 'eraser', 'Tutup', 'Seret menutupi bagian yang tidak ingin terlihat.'],
    ['highlight', 'highlight', 'Stabilo', 'Seret di atas bagian yang ingin disorot.'],
    ['stamp', 'stamp', 'Stempel', 'Klik atau seret di halaman.'],
    ['pen', 'pen', 'Pena', 'Gambar bebas di halaman.'],
    ['rect', 'rectangle', 'Kotak', 'Seret di halaman. Tahan Shift untuk persegi.'],
    ['ellipse', 'ellipse', 'Elips', 'Seret di halaman. Tahan Shift untuk lingkaran.'],
    ['line', 'line', 'Garis', 'Seret dari ujung ke ujung. Tahan Shift untuk arah lurus.'],
    ['arrow', 'arrow', 'Panah', 'Seret dari pangkal ke ujung panah. Tahan Shift untuk arah lurus.'],
  ];
  const NAMES = { text: 'Teks', image: 'Gambar', rect: 'Kotak', ellipse: 'Elips', line: 'Garis', arrow: 'Panah', pen: 'Coretan', highlight: 'Stabilo', whiteout: 'Penutup', stamp: 'Stempel' };
  const LABELS = ['DISETUJUI', 'DITOLAK', 'LUNAS', 'DITERIMA', 'DRAF', 'RAHASIA', 'SALINAN', 'ASLI', 'BATAL', 'SEGERA'];
  const CLICK_SIZE = { rect: [120, 72], ellipse: [120, 72], highlight: [120, 16], whiteout: [120, 16], stamp: [150, 44] };
  /** Objek asli bisa disentuh pada alat ini; pada alat gambar halaman hanya menjadi alasnya. */
  const TOUCHES = new Set(['select', 'text', 'find']);

  const shape = (kind, extra) => ({ kind, stroke: '#dc2626', fill: null, weight: 2, dash: 'solid', radius: 0, opacity: 1, ...extra });
  const firstStyles = () => ({
    text: { kind: 'text', runs: [{ text: '', fontFamily: 'Arial', fontSize: 12, bold: false, italic: false, underline: false, color: '#111827' }], align: 'left', lineHeight: 1.2, fill: null, opacity: 1 },
    rect: shape('rect'),
    ellipse: shape('ellipse', { stroke: '#2563eb' }),
    line: shape('line'),
    arrow: shape('arrow', { weight: 2.5 }),
    pen: shape('pen', { stroke: '#1e2a5a' }),
    highlight: shape('highlight', { stroke: null, fill: '#facc15', opacity: 0.4 }),
    whiteout: shape('whiteout', { stroke: null }),
    stamp: shape('stamp', { stroke: '#059669', label: LABELS[0], opacity: 0.9 }),
  });

  const pageOf = (t, b) => t.viewer.pages[b.pageIndex];
  const isBarred = (t) => t.doc?.permissions?.modify === false;

  // ---------------------------------------------------------------------------
  // Membaca teks dan gambar asli, hanya untuk halaman yang sedang dilihat
  // ---------------------------------------------------------------------------
  async function readPage(t, pageIndex) {
    const { doc } = t;
    const [words, pictures] = await Promise.all([api.extractEditableTextLines({ ...t.source, pageIndexes: [pageIndex] }), api.listPageImages({ ...t.source, pageIndex })]);
    if (t.doc !== doc) return;
    const texts = words.pages?.[0]?.paragraphs || [];
    const list = [...(pictures.images || []).map((g) => O.fromImage(pageIndex, g)), ...texts.map((p) => O.fromParagraph(pageIndex, p))];
    for (const b of list) t.originals.set(b.id, b);
    t.read.set(pageIndex, { list, scanned: words.ok && !texts.length && list.some((b) => b.background), error: words.error || pictures.error || '', stuck: [words.code, pictures.code].includes('PAGE_STUCK') });
    const page = t.viewer.mounted.get(pageIndex);
    if (page) t.boxes.drawPage(page);
    showPage(t);
  }

  async function readPages(t) {
    if (t.reading) return;
    t.reading = true;
    for (;;) {
      const next = t.state === 'ready' && t.doc && !isBarred(t) ? [...t.viewer.mounted.keys()].filter((i) => !t.read.has(i)).sort((a, b) => Math.abs(a - t.viewer.current) - Math.abs(b - t.viewer.current))[0] : undefined;
      if (next === undefined) break;
      await readPage(t, next);
    }
    t.reading = false;
  }

  /** Huruf yang paling banyak dipakai di halaman, supaya teks baru langsung serasi dengan isinya. */
  function pageStyle(t, pageIndex) {
    const count = new Map();
    let best = null;
    for (const b of t.read.get(pageIndex)?.list || []) {
      for (const r of b.runs || []) {
        const key = `${r.fontFamily}|${r.fontSize}|${r.color}`;
        const hit = count.get(key) || { n: 0, r };
        hit.n += r.text.length;
        count.set(key, hit);
        if (!best || hit.n > best.n) best = hit;
      }
    }
    return best ? { fontFamily: best.r.fontFamily, fontSize: Math.round(best.r.fontSize * 2) / 2, color: best.r.color } : null;
  }

  // ---------------------------------------------------------------------------
  // Pratinjau: hanya halaman yang suntingannya berubah yang digambar ulang
  // ---------------------------------------------------------------------------
  /** Kotak yang menentukan isi halaman: yang sudah diubah, ditambah objek asli yang sedang diseret, diketik, atau dipotong. */
  function shownBoxes(t) {
    const list = t.boxes.boxes.map((b) => (b.id === t.crop?.id ? t.crop.box : b));
    const taken = new Set(list.map((b) => b.id));
    for (const id of new Set([...t.hiding, t.crop?.id])) if (!taken.has(id) && t.originals.has(id)) list.push(id === t.crop?.id ? t.crop.box : t.originals.get(id));
    return list;
  }
  const editsOn = (t, pageIndex) => O.toEdits(shownBoxes(t), t.viewer.pages, { pageIndex, hidden: t.hiding });

  // Gambar yang ditempel bisa berukuran jutaan huruf; untuk membandingkan cukup panjang dan ujungnya.
  const keyOf = (edits) => JSON.stringify(edits, (k, v) => (k === 'imageDataUrl' && v ? `${v.length}${v.slice(-64)}` : v));

  function repaint(t) {
    if (!t.doc) return;
    const keys = new Map();
    for (const i of new Set(shownBoxes(t).map((b) => b.pageIndex))) {
      const edits = editsOn(t, i);
      if (edits.length) keys.set(i, keyOf(edits));
    }
    const pages = [...new Set([...keys.keys(), ...t.keys.keys()])].filter((i) => keys.get(i) !== t.keys.get(i));
    t.keys = keys;
    if (pages.length) t.viewer.refresh(pages);
  }

  /** Kotak teks mengikuti ukuran sebenarnya menurut mesin. */
  function measureTexts(t, pageIndex, boxes, sent) {
    if (keyOf(editsOn(t, pageIndex)) !== sent) return; // sudah berubah lagi sejak pratinjau diminta
    for (const [id, got] of Object.entries(boxes)) {
      const b = t.boxes.boxes.find((x) => x.id === id);
      if (!b || !isText(b) || b.gone || t.hiding.has(id) || !got.wNorm) continue;
      O.fit(b, got, pageOf(t, b));
      const node = t.boxes.nodes.get(id);
      if (node) {
        t.boxes.place(b, node);
        t.boxes.dress(id, node);
      }
    }
    t.keys.set(pageIndex, keyOf(editsOn(t, pageIndex)));
    t.sheet.show();
  }

  // ---------------------------------------------------------------------------
  // Objek yang sedang diseret diangkat dari halaman dan digambar di kotaknya
  // ---------------------------------------------------------------------------
  function lift(t, b, kind) {
    const page = t.viewer.mounted.get(b.pageIndex);
    const size = pageOf(t, b);
    t.hiding.add(b.id);
    if (O.SHAPES.has(b.kind)) t.lifted.set(b.id, { draw: (now) => O.picture(now, pageOf(t, now)) });
    else if (isText(b) && kind === 'resize') {
      const view = new S.TextEditor({ runs: b.runs, align: b.align, lineHeight: b.lineHeight, marker: b.marker, scan: b.scan });
      view.destroy();
      t.lifted.set(b.id, { draw: () => view.root, placed: () => view.settle() });
    } else if (page) {
      const art = O.cut(page, b, size);
      if (isText(b)) O.clearPaper(art);
      t.lifted.set(b.id, { draw: () => art });
    }
    t.boxes.refresh(b.id);
  }

  /** Halaman dengan hasil terbaru sudah tergambar: gambar sementara dilepas. */
  function land(t, page) {
    page.overlay.querySelectorAll(':scope > .ed-curtain').forEach((n) => n.remove());
    for (const id of [...t.lifted.keys()]) {
      if (t.hiding.has(id) || (t.boxes.get(id) && t.boxes.get(id).pageIndex !== page.index)) continue;
      t.lifted.delete(id);
      if (t.live?.id !== id) t.boxes.refresh(id);
    }
  }

  // ---------------------------------------------------------------------------
  // Mengetik
  // ---------------------------------------------------------------------------
  /** Teks asli yang hanya satu baris boleh melebar ke samping; selebihnya turun baris di lebar kotaknya. */
  const isSingleLine = (t, b) => !b.sized && (!b.origin || b.hNorm * pageOf(t, b).height < 1.7 * Math.max(...b.runs.map((r) => r.fontSize)));

  function startText(t, id, at = null) {
    const b = t.boxes.get(id);
    if (!b || !isText(b) || t.live?.id === id) return;
    if (b.locked) {
      showToast(b.locked, 'info');
      return;
    }
    stopText(t);
    const page = t.viewer.mounted.get(b.pageIndex);
    const view = new S.TextEditor({
      ...{ runs: b.runs, align: b.align, lineHeight: b.lineHeight, marker: b.marker, scan: b.scan, wrap: !isSingleLine(t, b) },
      onStyle: () => t.live && t.sheet.show(),
      onChange: () => {
        t.setDirty(true);
        t.hideResult();
        t.sync();
      },
      onExit: (why) => {
        stopText(t);
        t.viewer.root.focus({ preventScroll: true });
        if (why !== 'escape') step(t, why === 'next' ? 1 : -1);
      },
    });
    // Huruf lama ditutup warna kertasnya sampai halaman tanpa huruf itu selesai digambar.
    if (b.origin && page) view.root.style.background = O.paperOf(O.cut(page, b, pageOf(t, b)));
    if (b.fill) view.root.style.background = b.fill;
    // Teks tanpa lebar tetap melebar sampai dekat tepi halaman, lalu turun baris.
    const { width, height } = pageOf(t, b);
    const room = b.rotation ? Math.max(width, height) : Math.max(40, width * (1 - b.xNorm) - 12);
    if (view.root.matches('.free')) view.root.style.maxWidth = `calc(var(--pt) * ${room})`;
    t.live = { id, view, room, doc: t.doc, pageIndex: b.pageIndex };
    t.hiding.add(id);
    t.boxes.select([id]);
    t.boxes.refresh(id);
    view.focus(at);
    repaint(t);
    t.sync();
  }

  /** Isi dan ukuran ketikan yang sedang terbuka di kotak `b`, seperti yang akan dipakai begitu selesai mengetik. */
  function typedSoFar(t, { view, room }, b) {
    const page = pageOf(t, b);
    const size = view.measure();
    const full = !b.origin && !b.sized && size.width >= room - 0.5;
    return {
      words: { runs: view.runs, align: view.align, lineHeight: view.lineHeight, sized: b.sized || full },
      box: { wNorm: b.sized || !isSingleLine(t, b) ? b.wNorm : Math.max(b.origin ? b.wNorm : 0, size.width / page.width), hNorm: size.height / page.height },
      blank: !view.text.trim(),
    };
  }

  /** Yang benar-benar akan ditulis: kotak yang sudah kosong lagi bukan pekerjaan yang perlu disimpan. */
  const hasEdits = (t) => t.boxes.boxes.some(O.isVisible) || Boolean(t.live?.view.changed);

  /** Selesai mengetik: hasilnya menjadi satu langkah di riwayat. */
  function stopText(t) {
    const { live } = t;
    if (!live) return;
    const { id, view } = live;
    const b = t.boxes.get(id);
    const typed = live.doc === t.doc && b ? typedSoFar(t, live, b) : null;
    t.live = null;
    t.hiding.delete(id);
    if (!typed) {
      view.destroy();
      view.root.remove();
      return;
    }
    const page = pageOf(t, b);
    const node = t.boxes.nodes.get(id);
    const mounted = t.viewer.mounted.get(b.pageIndex);
    const { words, box, blank } = typed;
    view.destroy();
    if (mounted && node && !blank) {
      // Ketikan tetap terlihat sampai mesin selesai menggambar halaman.
      const curtain = el('div.ed-curtain');
      t.boxes.place(b, curtain);
      curtain.append(view.root);
      mounted.overlay.append(curtain);
    } else view.root.remove();
    if (id === DRAFT) {
      t.boxes.boxes = t.boxes.boxes.filter((x) => x !== b);
      t.boxes.redraw();
      if (blank) t.boxes.select([]);
      else t.boxes.add({ ...b, ...words, ...box });
      if (!blank) learn(t, { ...b, ...words });
    } else if (blank) t.boxes.remove([id]);
    else if (view.changed) {
      t.boxes.update([id], (now) => {
        O.fit(now, { ...O.place(now), ...box }, page);
        return words;
      });
    } else t.boxes.refresh(id);
    repaint(t);
    t.setDirty(hasEdits(t));
    t.sheet.show();
    t.sync();
  }

  /** @param at { page, x, y }; wNorm > 0 = lebar sudah ditentukan */
  function newText(t, at, wNorm = 0, runs = null) {
    stopText(t);
    const style = t.style.text;
    const { width, height } = t.viewer.pages[at.page];
    const size = style.runs[0].fontSize;
    const draft = {
      ...structuredClone(style), id: DRAFT, pageIndex: at.page, rotation: 0, marker: '', origin: false, sized: wNorm > 0,
      xNorm: clamp(at.x, 0, 0.98), yNorm: clamp(at.y - (0.55 * size) / height, 0, 0.99), wNorm: wNorm || 2 / width, hNorm: (1.1 * size) / height,
    };
    if (runs) {
      t.boxes.add({ ...draft, runs });
      return;
    }
    t.boxes.boxes.push(draft);
    t.boxes.refresh(DRAFT);
    if (t.act === 'text') setAct(t, 'select');
    startText(t, DRAFT);
  }

  /** Objek berikutnya atau sebelumnya menurut urutan baca. */
  function step(t, direction) {
    const list = t.boxes.onPage(t.viewer.current).filter((b) => !b.background).sort((a, b) => a.yNorm - b.yNorm || a.xNorm - b.xNorm);
    if (!list.length) return;
    const at = list.findIndex((b) => t.boxes.selection.has(b.id));
    const next = list[(at + direction + list.length) % list.length] || list[0];
    t.boxes.select([next.id]);
    t.viewer.reveal(next.pageIndex, next);
  }

  // ---------------------------------------------------------------------------
  // Menggambar objek baru
  // ---------------------------------------------------------------------------
  /** Objek menurut tarikan penunjuk sejauh ini; null bila belum layak digambar. */
  function strokeBox(t, s, done = false) {
    const { width: W, height: H } = t.viewer.pages[s.page];
    const base = { ...t.style[s.act], pageIndex: s.page, rotation: 0 };
    if (s.act === 'pen') {
      // Sekali klik menjadi titik. Kotaknya paling sedikit setebal goresannya: yang tanpa lebar tidak bisa diklik atau diubah ukurannya.
      const span = (values, length) => {
        const [low, high] = [Math.min(...values), Math.max(...values)];
        const size = Math.max(high - low, Math.max(1, base.weight) / length);
        return [clamp((low + high - size) / 2, 0, 1 - size), size];
      };
      const [x, w] = span(s.points.map((p) => p.x), W);
      const [y, h] = span(s.points.map((p) => p.y), H);
      const dash = s.points.length > 1 ? base.dash : 'solid'; // titik tidak bisa putus-putus
      return { ...base, dash, xNorm: x, yNorm: y, wNorm: w, hNorm: h, points: s.points.map((p) => [(p.x - x) / w, (p.y - y) / h]) };
    }
    if (!s.moved) {
      const size = done && CLICK_SIZE[s.act];
      if (!size) return null;
      const [wNorm, hNorm] = [Math.min(0.9, size[0] / W), Math.min(0.9, size[1] / H)];
      return { ...base, xNorm: clamp(s.from.x - wNorm / 2, 0, 1 - wNorm), yNorm: clamp(s.from.y - hNorm / 2, 0, 1 - hNorm), wNorm, hNorm };
    }
    let [dx, dy] = [(s.to.x - s.from.x) * W, (s.to.y - s.from.y) * H];
    const line = s.act === 'line' || s.act === 'arrow';
    if (s.shift && line) {
      const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(dx, dy);
      [dx, dy] = [Math.round(Math.cos(angle) * length * 1e3) / 1e3, Math.round(Math.sin(angle) * length * 1e3) / 1e3];
    } else if (s.shift) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      [dx, dy] = [Math.sign(dx || 1) * side, Math.sign(dy || 1) * side];
    }
    const area = { xNorm: s.from.x + Math.min(0, dx) / W, yNorm: s.from.y + Math.min(0, dy) / H, wNorm: Math.abs(dx) / W, hNorm: Math.abs(dy) / H };
    if (line) return Math.hypot(dx, dy) < 3 ? null : { ...base, ...area, ends: [[dx < 0 ? 1 : 0, dy < 0 ? 1 : 0], [dx < 0 ? 0 : 1, dy < 0 ? 0 : 1]] };
    return Math.abs(dx) < 2 || Math.abs(dy) < 2 ? null : { ...base, ...area };
  }

  /** Penutup memakai warna kertas di tempat itu, jadi tidak terlihat sebagai kotak putih di halaman berwarna. */
  function paperAt(t, b) {
    const page = t.viewer.mounted.get(b.pageIndex);
    return page ? O.paperOf(O.cut(page, b, pageOf(t, b))) : '#ffffff';
  }

  /** Jari menggambar dengan alat gambar dan menarik tepi potongan. Teks baru cukup diketuk, jadi dengan alat Teks jari tetap menggulir. */
  function finger(t, { target, x, y }) {
    if (t.crop) return S.nearHandle(t.crop.node.querySelectorAll('.bx-h'), { x, y }, t.crop.node) || (t.crop.node.contains(target) ? { use: 'tool' } : null);
    if (t.state !== 'ready' || !t.previewing || isBarred(t) || t.act === 'select' || t.act === 'find') return null;
    if (t.boxes.selection.has(t.boxes.boxOf(target)?.id)) return null;
    return t.act === 'text' ? { use: 'page', zoom: false } : { use: 'tool', freehand: t.act === 'pen' };
  }

  function press(t, e) {
    if (e.button !== 0 || t.state !== 'ready' || !t.previewing || t.crop || isBarred(t)) return;
    const { root } = t.viewer;
    if (t.live) {
      if (t.live.view.root.contains(e.target)) return;
      stopText(t);
    }
    if (t.act === 'select' || t.act === 'find') return;
    const r = root.getBoundingClientRect();
    if (e.target === root && (e.clientX - r.left > root.clientWidth || e.clientY - r.top > root.clientHeight)) return;
    const over = t.boxes.boxOf(e.target);
    if (over && (t.boxes.selection.has(over.id) || (t.act === 'text' && isText(over)))) return;
    const at = t.viewer.locate(e.clientX, e.clientY);
    if (!at?.inside) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    root.focus({ preventScroll: true });
    root.setPointerCapture(e.pointerId);
    t.boxes.select([]);
    t.stroke = { act: t.act, page: at.page, from: at, to: at, points: [at], x: e.clientX, y: e.clientY, moved: false, shift: e.shiftKey, art: null };
  }

  function pull(t, e) {
    const s = t.stroke;
    if (!s) return;
    const { width: W, height: H } = t.viewer.pages[s.page];
    s.moved ||= Math.hypot(e.clientX - s.x, e.clientY - s.y) > 3;
    s.shift = e.shiftKey;
    for (const step of s.act === 'pen' ? e.getCoalescedEvents?.() || [e] : [e]) {
      const p = t.viewer.locateOn(s.page, step.clientX, step.clientY);
      s.to = { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) };
      const last = s.points[s.points.length - 1];
      if (s.act === 'pen' && Math.hypot((s.to.x - last.x) * W, (s.to.y - last.y) * H) > 0.7) s.points.push(s.to);
    }
    const page = t.viewer.mounted.get(s.page);
    s.art?.remove();
    const box = s.act === 'text' ? null : strokeBox(t, s);
    if (!page || (!box && s.act !== 'text')) return;
    if (s.act === 'text') {
      s.art = el('div.bx-new');
      t.boxes.place({ xNorm: Math.min(s.from.x, s.to.x), yNorm: Math.min(s.from.y, s.to.y), wNorm: Math.abs(s.to.x - s.from.x), hNorm: Math.abs(s.to.y - s.from.y) }, s.art);
    } else {
      if (s.act === 'whiteout') box.fill ||= '#ffffff';
      s.art = el('div.ed-live', {}, O.picture(box, t.viewer.pages[s.page]));
      t.boxes.place(box, s.art);
    }
    page.overlay.append(s.art);
  }

  function drop(t) {
    const s = t.stroke;
    if (!s) return;
    t.stroke = null;
    s.art?.remove();
    if (s.act === 'text') {
      const wide = s.moved && Math.abs(s.to.x - s.from.x) * t.viewer.pages[s.page].width > 20;
      newText(t, wide ? { page: s.page, x: Math.min(s.from.x, s.to.x), y: Math.min(s.from.y, s.to.y) + (0.55 * t.style.text.runs[0].fontSize) / t.viewer.pages[s.page].height } : s.from, wide ? Math.abs(s.to.x - s.from.x) : 0);
      return;
    }
    const box = strokeBox(t, s, true);
    if (!box) return;
    if (s.act === 'whiteout') box.fill ||= paperAt(t, box);
    const [made] = t.boxes.add(box);
    t.lifted.set(made.id, { draw: (b) => O.picture(b, pageOf(t, b)) });
    t.boxes.refresh(made.id);
  }

  /** Ujung garis diseret sendiri-sendiri. */
  function moveEnd(t, b, start, key, at, e) {
    const { width: W, height: H } = pageOf(t, b);
    const own = key === 'p1' ? 0 : 1;
    const [u, v] = start.ends[1 - own];
    const fixed = [(start.xNorm + u * start.wNorm) * W, (start.yNorm + v * start.hNorm) * H];
    let [x, y] = [at.x * W, at.y * H];
    if (e.shiftKey) {
      const angle = Math.round(Math.atan2(y - fixed[1], x - fixed[0]) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(x - fixed[0], y - fixed[1]);
      [x, y] = [fixed[0] + Math.cos(angle) * length, fixed[1] + Math.sin(angle) * length];
    }
    const [x0, y0] = [Math.min(x, fixed[0]), Math.min(y, fixed[1])];
    const [w, h] = [Math.abs(x - fixed[0]), Math.abs(y - fixed[1])];
    const unit = ([px, py]) => [w > 1e-6 ? (px - x0) / w : 0, h > 1e-6 ? (py - y0) / h : 0];
    const ends = own === 0 ? [unit([x, y]), unit(fixed)] : [unit(fixed), unit([x, y])];
    Object.assign(b, { xNorm: x0 / W, yNorm: y0 / H, wNorm: w / W, hNorm: h / H, ends });
  }

  // ---------------------------------------------------------------------------
  // Gambar
  // ---------------------------------------------------------------------------
  const IMAGE_FILE = /\.(png|jpe?g|bmp|gif|tiff?|webp|hei[cf])$/i;

  /** Ukuran gambar dalam piksel. Format yang tidak dikenal Chromium (TIFF) ditanyakan ke mesin. */
  async function sizeOf(t, path) {
    const url = await api.readImageDataUrl(path);
    if (!url) return null;
    const image = new Image();
    image.src = url;
    const known = await image.decode().then(() => true, () => false);
    if (known && image.naturalWidth) return { w: image.naturalWidth, h: image.naturalHeight };
    const { width, height } = t.viewer.pages[0];
    const res = await api.applyCanvasEdits({ ...t.source, previewOnly: true, previewPageIndex: 0, previewMaxEdge: 64, edits: [{ id: 'ukur', type: 'image', pageIndex: 0, xNorm: 0, yNorm: 0, wNorm: 0.5, imagePath: path }] });
    const box = res.ok && res.boxes?.ukur;
    return box ? { w: 600, h: (600 * box.hNorm * height) / (0.5 * width) } : null;
  }

  function middle(t) {
    const r = t.viewer.root.getBoundingClientRect();
    const at = t.viewer.locate(r.left + r.width / 2, r.top + r.height / 2);
    return { page: at.page, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1) };
  }

  async function placeImages(t, paths, at = middle(t)) {
    const { doc } = t;
    const made = [];
    for (const [i, picked] of paths.entries()) {
      const path = await S.pictureFile(picked);
      if (!path) continue;
      const size = await sizeOf(t, path);
      if (t.doc !== doc) return;
      if (!size) {
        showToast(`${baseName(path)} tidak bisa dibaca sebagai gambar.`, 'error');
        continue;
      }
      const { width: W, height: H } = t.viewer.pages[at.page];
      const k = Math.min(PX, (W * 0.6) / size.w, (H * 0.6) / size.h);
      const [wNorm, hNorm] = [(size.w * k) / W, (size.h * k) / H];
      made.push({
        kind: 'image', pageIndex: at.page, rotation: 0, opacity: 1, art: { path }, pixels: [size.w, size.h], crop: null, flipH: false, flipV: false,
        xNorm: clamp(at.x - wNorm / 2 + i * 0.02, 0, 1 - wNorm), yNorm: clamp(at.y - hNorm / 2 + i * 0.02, 0, 1 - hNorm), wNorm, hNorm,
      });
    }
    if (!made.length) return;
    setAct(t, 'select');
    t.boxes.add(made);
    t.viewer.root.focus({ preventScroll: true });
  }

  async function addImages(t) {
    const paths = await api.pickFiles({ title: 'Pilih Gambar', filters: kit.IMAGES, multi: true });
    if (paths.length && t.state === 'ready') await placeImages(t, paths);
  }

  /** Gambar pengganti memakai tempat gambar lama, tanpa mengubah perbandingan sisinya. */
  async function replaceImage(t) {
    const [b] = t.boxes.selected();
    const [picked] = await api.pickFiles({ title: 'Pilih Gambar Pengganti', filters: kit.IMAGES });
    const path = picked && (await S.pictureFile(picked));
    if (!path || !t.boxes.get(b.id)) return;
    const size = await sizeOf(t, path);
    if (!size) {
      showToast(`${baseName(path)} tidak bisa dibaca sebagai gambar.`, 'error');
      return;
    }
    const { width: W, height: H } = pageOf(t, b);
    const k = Math.min((b.wNorm * W) / size.w, (b.hNorm * H) / size.h);
    const [wNorm, hNorm] = [(size.w * k) / W, (size.h * k) / H];
    t.boxes.update([b.id], { art: { path }, pixels: [size.w, size.h], dpi: null, crop: null, flipH: false, flipV: false, xNorm: b.xNorm + (b.wNorm - wNorm) / 2, yNorm: b.yNorm + (b.hNorm - hNorm) / 2, wNorm, hNorm });
  }

  async function exportImage(t) {
    const [b] = t.boxes.selected();
    const outputPath = await t.saveAs(`_gambar_hal${b.pageIndex + 1}`, { ext: 'png' });
    if (outputPath) await t.work(() => api.extractPageImage({ ...t.source, pageIndex: b.pageIndex, imageId: b.id, outputPath }), { keepDirty: true, describe: () => 'Gambar disimpan dengan mutu aslinya' });
  }

  /** Salinan gambar asli membutuhkan datanya; diambil sekali lalu dipakai bersama oleh semua langkah riwayat. */
  function fetchArt(t) {
    for (const b of t.boxes.boxes) {
      const { art } = b;
      if (!art?.from || art.dataUrl || art.pending) continue;
      art.pending = api.extractPageImage({ ...t.source, pageIndex: art.page, imageId: art.from }).then((res) => {
        art.pending = null;
        if (res.ok) art.dataUrl = res.dataUrl;
        else {
          showToast(res.error, 'error');
          t.boxes.forget((x) => x.art === art);
        }
        repaint(t);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Memotong gambar
  // ---------------------------------------------------------------------------
  const NO_CROP = { left: 0, top: 0, right: 0, bottom: 0 };
  /** Letak bagian yang terlihat di dalam gambar utuh, atau sebaliknya. */
  function cropBox(full, c, { width: W, height: H }) {
    const [w, h] = [full.wNorm * (1 - c.left - c.right), full.hNorm * (1 - c.top - c.bottom)];
    const [dx, dy] = O.spin(((c.left - c.right) / 2) * full.wNorm * W, ((c.top - c.bottom) / 2) * full.hNorm * H, full.rotation);
    return { xNorm: full.xNorm + full.wNorm / 2 + dx / W - w / 2, yNorm: full.yNorm + full.hNorm / 2 + dy / H - h / 2, wNorm: w, hNorm: h };
  }
  function uncropped(b, c, { width: W, height: H }) {
    const [w, h] = [b.wNorm / (1 - c.left - c.right), b.hNorm / (1 - c.top - c.bottom)];
    const [dx, dy] = O.spin(((c.right - c.left) / 2) * w * W, ((c.bottom - c.top) / 2) * h * H, b.rotation);
    return { xNorm: b.xNorm + b.wNorm / 2 + dx / W - w / 2, yNorm: b.yNorm + b.hNorm / 2 + dy / H - h / 2, wNorm: w, hNorm: h };
  }

  function startCrop(t) {
    const [b] = t.boxes.selected();
    const page = b && t.viewer.mounted.get(b.pageIndex);
    if (!page || t.crop) return;
    const size = pageOf(t, b);
    const view = { ...(b.crop || NO_CROP) };
    const box = { ...b, ...uncropped(b, view, size), crop: null };
    const hole = el('div.ed-crop-hole');
    const win = el('div.ed-crop-in', {}, ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((h) => el(`i.bx-h.${h}`, { dataset: { h } })));
    const node = el('div.ed-crop', {}, el('div.ed-crop-shade', {}, hole), win);
    t.boxes.place(box, node);
    const draw = () => {
      for (const n of [hole, win]) Object.assign(n.style, { left: `${view.left * 100}%`, top: `${view.top * 100}%`, right: `${view.right * 100}%`, bottom: `${view.bottom * 100}%` });
    };
    let grab = null;
    const local = (e) => {
      const at = t.viewer.locateOn(b.pageIndex, e.clientX, e.clientY);
      const [x, y] = O.spin((at.x - box.xNorm - box.wNorm / 2) * size.width, (at.y - box.yNorm - box.hNorm / 2) * size.height, -box.rotation);
      return { u: x / (box.wNorm * size.width) + 0.5, v: y / (box.hNorm * size.height) + 0.5 };
    };
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      node.setPointerCapture(e.pointerId);
      t.viewer.root.focus({ preventScroll: true });
      grab = { handle: e.target.closest('.bx-h')?.dataset.h || 'move', at: local(e), view: { ...view } };
    });
    node.addEventListener('pointermove', (e) => {
      if (!grab) return;
      const { u, v } = local(e);
      const { handle, view: old } = grab;
      const least = 0.03;
      if (handle === 'move') {
        const dx = clamp(u - grab.at.u, -old.left, old.right);
        const dy = clamp(v - grab.at.v, -old.top, old.bottom);
        Object.assign(view, { left: old.left + dx, right: old.right - dx, top: old.top + dy, bottom: old.bottom - dy });
      } else {
        if (handle.includes('w')) view.left = clamp(u, 0, 1 - view.right - least);
        if (handle.includes('e')) view.right = clamp(1 - u, 0, 1 - view.left - least);
        if (handle.includes('n')) view.top = clamp(v, 0, 1 - view.bottom - least);
        if (handle.includes('s')) view.bottom = clamp(1 - v, 0, 1 - view.top - least);
      }
      draw();
    });
    node.addEventListener('pointerup', () => (grab = null));
    node.addEventListener('pointercancel', () => {
      if (grab) Object.assign(view, grab.view);
      grab = null;
      draw();
    });
    draw();
    page.overlay.append(node);
    t.crop = { id: b.id, box, node, view, page: size };
    t.viewer.root.classList.add('ed-cropping');
    t.viewer.root.focus({ preventScroll: true });
    repaint(t);
    t.sheet.show();
    t.sync();
  }

  function stopCrop(t, apply = true) {
    const { crop } = t;
    if (!crop) return;
    t.crop = null;
    crop.node.remove();
    t.viewer.root.classList.remove('ed-cropping');
    const cut = Object.values(crop.view).some((v) => v > 0.002);
    const now = t.boxes.get(crop.id);
    if (apply && now && !same(now.crop || NO_CROP, cut ? crop.view : NO_CROP)) t.boxes.update([crop.id], { ...cropBox(crop.box, crop.view, crop.page), crop: cut ? { ...crop.view } : null });
    repaint(t);
    t.sheet.show();
    t.sync();
  }

  // ---------------------------------------------------------------------------
  // Papan klip
  // ---------------------------------------------------------------------------
  const COPIED = 'Objek dari PDF Studio Pro';
  function copyObjects(t, cut = false) {
    if (!t.boxes.copy()) return false;
    t.copied = t.boxes.clipboard.filter(isText).map((b) => `${b.marker ? `${b.marker} ` : ''}${textOf(b.runs)}`).join('\n') || COPIED;
    api.copyText(t.copied);
    if (cut) t.boxes.remove(t.boxes.selected().filter((b) => !b.locked).map((b) => b.id));
    return true;
  }

  /** Yang terakhir disalin menang: objek dari halaman, gambar tangkapan layar, atau teks dari aplikasi lain. */
  async function pasteAnything(t, data) {
    const text = (data?.getData('text/plain') || '').replace(/\r\n?/g, '\n');
    if (t.boxes.clipboard?.length && text === t.copied) {
      t.boxes.paste();
      return;
    }
    if (text.trim()) {
      newText(t, middle(t), Math.max(...text.split('\n').map((l) => l.length)) > 60 ? 0.6 : 0, [{ ...t.style.text.runs[0], text: text.trim() }]);
      return;
    }
    if ([...(data?.files || [])].some((f) => f.type.startsWith('image/') && !api.getPathForFile(f))) {
      const res = await api.clipboardImageFile();
      if (res.ok) await placeImages(t, [res.filePath]);
    }
  }

  /** Salinan selalu menjadi objek baru, juga bila sumbernya objek asli di dokumen. */
  function cloneObject(t, b) {
    const { gone, locked, home, lean, marker, scan, ...copy } = b;
    Object.assign(copy, { origin: false, opacity: b.opacity ?? 1 });
    if (isText(b) && b.origin) {
      if (marker) copy.runs = tidy([{ ...b.runs[0], text: `${marker} ` }, ...b.runs]);
      copy.sized = !isSingleLine(t, b);
      if (copy.sized) copy.wNorm += 1 / pageOf(t, b).width; // selisih pembulatan lebar huruf tidak boleh memindahkan kata ke baris baru
    }
    if (isImage(b) && !b.art) Object.assign(copy, { art: { from: b.id, page: b.pageIndex }, background: false });
    return copy;
  }

  // ---------------------------------------------------------------------------
  // Alat yang sedang dipakai
  // ---------------------------------------------------------------------------
  function setAct(t, act) {
    t.act = act;
    t.viewer.root.dataset.act = act;
    for (const b of t.palette.children) {
      b.classList.toggle('on', b.dataset.key === act);
      b.setAttribute('aria-pressed', String(b.dataset.key === act));
    }
    t.hint.textContent = ACTS.find(([key]) => key === act)[3];
    t.hint.hidden = !t.hint.textContent;
    t.finder.node.hidden = act !== 'find';
    if (act !== 'find') t.marks.set([]);
    t.boxes.redraw();
    t.sheet.show();
    showPage(t);
  }

  function pickAct(t, act) {
    if (t.state !== 'ready' || isBarred(t)) return;
    stopText(t);
    stopCrop(t);
    if (act === 'image') {
      addImages(t);
      return;
    }
    const next = act === t.act ? 'select' : act;
    if (!TOUCHES.has(next)) t.boxes.select([]);
    if (next === 'text' && !t.styleChosen) Object.assign(t.style.text.runs[0], pageStyle(t, t.viewer.current) || {});
    if (next === 'text') t.boxes.select([]);
    setAct(t, next);
    if (next === 'find') t.finder.focus();
    t.sync();
  }

  // ---------------------------------------------------------------------------
  // Lembar sifat
  // ---------------------------------------------------------------------------
  /** Sifat yang baru dipilih dipakai juga untuk objek berikutnya dari jenis yang sama. */
  function learn(t, b) {
    const next = t.style[b.kind];
    if (!next || b.origin) return;
    for (const key of Object.keys(next)) if (key !== 'kind' && key !== 'runs' && b[key] !== undefined) next[key] = b[key];
    if (isText(b)) {
      next.runs = [{ ...b.runs[0], text: '' }];
      t.styleChosen = true;
    }
  }

  // Tombol lembar sifat tidak mengambil fokus, jadi sorotan di teks yang sedang diketik tidak hilang.
  const keepFocus = { onmousedown: (e) => e.preventDefault() };
  const withValue = (node, get, set) => Object.defineProperty(node, 'value', { get, set });

  function press2(name, label) {
    let on = false;
    const node = iconButton(name, label, () => {
      node.value = !on;
      announce(node);
    }, keepFocus);
    return withValue(node, () => on, (v) => {
      on = v === true;
      node.classList.toggle('on', on);
      node.setAttribute('aria-pressed', v === undefined ? 'mixed' : String(on));
    });
  }

  function iconChoice(label, options) {
    let now;
    const buttons = options.map(([key, name, title]) =>
      iconButton(name, title, () => {
        node.value = key;
        announce(node);
      }, keepFocus)
    );
    const node = el('div.ed-icons', { role: 'group', 'aria-label': label }, buttons);
    return withValue(node, () => now, (v) => {
      now = v;
      buttons.forEach((b, i) => {
        b.classList.toggle('on', options[i][0] === v);
        b.setAttribute('aria-pressed', String(options[i][0] === v));
      });
    });
  }

  function buildSheet(t) {
    const rows = [];
    const chosen = () => Boolean(t.live) || t.boxes.selection.size > 0;
    const alone = () => !t.live && t.boxes.selection.size === 1;
    const subjects = () => {
      if (t.live) return [t.boxes.get(t.live.id)].filter(Boolean);
      const list = t.boxes.selected();
      return list.length ? list : t.style[t.act] ? [t.style[t.act]] : [];
    };

    /** read dan live dipakai selama teksnya sedang diketik; selain itu get dan put bekerja pada kotaknya. */
    const bind = (control, { when = () => true, get, put, read = null, live = null, merge = null }) => {
      const write = (event) => {
        const { value } = control;
        const steady = event.type === 'input' ? merge : null;
        if (t.live && live) {
          const { view } = t.live;
          if (!same(read(view), value)) live(view, value, steady);
          if (event.type === 'change' && !control.input?.matches('input')) view.refocus();
          return;
        }
        const list = subjects().filter((b) => !b.locked);
        if (!list.length || list.every((b) => same(get(b), value))) return;
        if (!chosen() || t.live?.id === DRAFT) {
          Object.assign(list[0], put(value, list[0]));
          if (t.live) {
            t.live.view.root.style.background = list[0].fill || '';
            learn(t, list[0]);
          } else if (isText(list[0])) t.styleChosen = true;
          show();
          return;
        }
        t.boxes.update(list.map((b) => b.id), (b) => put(value, b), { merge: steady });
        learn(t, t.boxes.get(list[0].id));
      };
      control.addEventListener('input', write);
      control.addEventListener('change', write);
      rows.push({ control, when, get, read });
      return control;
    };
    const part = (title, ...nodes) => el('div.fm-part', {}, title ? el('h3', {}, title) : null, nodes);
    const word = (key, control, extra = {}) =>
      bind(control, {
        when: isText,
        get: (b) => common(b.runs, key),
        put: (v, b) => ({ runs: tidy(b.runs.map((r) => ({ ...r, [key]: v }))) }),
        read: (view) => view.style()[key],
        live: (view, v, steady) => view.format({ [key]: v }, { merge: steady }),
        ...extra,
      });
    const form = (key, control, extra = {}) =>
      bind(control, { when: isText, get: (b) => b[key], put: (v) => ({ [key]: v }), read: (view) => view[key], live: (view, v, steady) => view.shape({ [key]: v }, { merge: steady }), ...extra });
    const rounded = (v) => Math.round(v * 100) / 100;

    const note = el('p.tl-hint');
    const words = part(
      null,
      kit.pair(word('fontFamily', kit.font({ value: 'Arial' })), word('fontSize', kit.number({ label: 'Ukuran', value: 12, min: 1, max: 1600, step: 0.5, unit: 'pt' }), { merge: 'size' })),
      el(
        'div.ed-bar',
        {},
        el('div.ed-icons', { role: 'group', 'aria-label': 'Gaya huruf' }, word('bold', press2('bold', 'Tebal (Ctrl+B)')), word('italic', press2('italic', 'Miring (Ctrl+I)')), word('underline', press2('underline', 'Garis bawah (Ctrl+U)'))),
        form('align', iconChoice('Perataan', [['left', 'textLeft', 'Rata kiri'], ['center', 'textCenter', 'Rata tengah'], ['right', 'textRight', 'Rata kanan'], ['justify', 'textJustify', 'Rata kiri dan kanan']]))
      ),
      word('color', kit.color({ label: 'Warna teks', value: '#111827' })),
      bind(kit.color({ label: 'Warna latar', value: null, allowNone: true }), { when: (b) => isText(b) && !b.origin, get: (b) => b.fill, put: (v) => ({ fill: v || null }) }),
      form('lineHeight', kit.number({ label: 'Jarak baris', value: 1.2, min: 0.5, max: 6, step: 0.05, unit: '×' }), { merge: 'leading', get: (b) => rounded(b.lineHeight), read: (view) => rounded(view.lineHeight) }),
      note
    );

    const turnBy = (degrees) => () => t.boxes.update(t.boxes.selected().map((b) => b.id), (b) => ({ rotation: ((((b.rotation || 0) + degrees) % 360) + 360) % 360 }));
    const flip = (key) => () => t.boxes.update(t.boxes.selected().map((b) => b.id), (b) => ({ [key]: !b[key], ...(b.crop ? { crop: key === 'flipH' ? { ...b.crop, left: b.crop.right, right: b.crop.left } : { ...b.crop, top: b.crop.bottom, bottom: b.crop.top } } : {}) }));
    const facts = el('p.tl-hint');
    const saveImage = kit.button('Simpan', 'download', () => exportImage(t), { title: 'Simpan gambar ini ke file' });
    const pictures = part(
      null,
      el('div.tl-chips', {}, kit.button('Ganti', 'image', () => replaceImage(t), { title: 'Ganti dengan gambar lain' }), kit.button('Potong', 'crop', () => startCrop(t), { title: 'Buang tepi gambar' }), saveImage),
      el('div.ed-icons', { role: 'group', 'aria-label': 'Putar dan cerminkan' }, iconButton('rotateCcw', 'Putar ke kiri', turnBy(-90)), iconButton('rotateCw', 'Putar ke kanan', turnBy(90)), iconButton('flipH', 'Cerminkan kiri-kanan', flip('flipH')), iconButton('flipV', 'Cerminkan atas-bawah', flip('flipV'))),
      facts
    );

    const label = kit.text({ label: 'Tulisan', maxLength: 60 });
    const ready = el('datalist', { id: 'ed-labels' }, LABELS.map((value) => el('option', { value })));
    label.input.setAttribute('list', 'ed-labels');
    label.append(ready);
    const strokes = (b) => ['rect', 'ellipse', 'line', 'arrow', 'pen'].includes(b.kind);
    const shapes = part(
      null,
      bind(label, { when: (b) => b.kind === 'stamp', get: (b) => b.label, put: (v) => ({ label: v }), merge: 'label' }),
      bind(kit.color({ label: 'Warna', value: '#059669' }), { when: (b) => b.kind === 'stamp', get: (b) => b.stroke, put: (v, b) => ({ stroke: v || b.stroke }) }),
      bind(kit.color({ label: 'Warna garis', value: '#dc2626', allowNone: true }), { when: strokes, get: (b) => b.stroke, put: (v, b) => ({ stroke: v || (isBoxy(b) && b.fill ? null : b.stroke) }) }),
      bind(kit.color({ label: 'Warna isi', value: null, allowNone: true }), { when: isBoxy, get: (b) => b.fill, put: (v, b) => ({ fill: v || (b.stroke ? null : b.fill) }) }),
      bind(kit.color({ label: 'Warna', value: '#facc15' }), { when: (b) => b.kind === 'highlight' || (b.kind === 'whiteout' && chosen()), get: (b) => b.fill, put: (v, b) => ({ fill: v || b.fill }) }),
      kit.pair(
        bind(kit.number({ label: 'Tebal garis', value: 2, min: 0.25, max: 100, step: 0.25, unit: 'pt' }), { when: (b) => strokes(b) && Boolean(b.stroke), get: (b) => b.weight, put: (v) => ({ weight: v }), merge: 'weight' }),
        bind(kit.select({ label: 'Bentuk garis', options: [['solid', 'Penuh'], ['dashed', 'Putus-putus'], ['dotted', 'Titik-titik']] }), { when: (b) => strokes(b) && Boolean(b.stroke), get: (b) => b.dash, put: (v) => ({ dash: v }) })
      ),
      bind(kit.number({ label: 'Lengkung sudut', value: 0, min: 0, max: 200, unit: 'pt' }), { when: (b) => b.kind === 'rect', get: (b) => b.radius, put: (v) => ({ radius: v }), merge: 'radius' }),
      bind(kit.hint('Bagian yang ditutup masih tersimpan di dalam file dan bisa disalin. Untuk data rahasia, pakai Sensor Permanen.'), { when: (b) => b.kind === 'whiteout', get: () => '', put: () => ({}) })
    );

    const measure = (key, name, axis) =>
      bind(kit.number({ label: name, value: 0, min: -5000, max: 5000, step: 0.1, unit: 'mm' }), {
        when: (b) => alone() && !b.locked && !(key === 'hNorm' && isText(b)) && !(O.isLine(b) && (key === 'wNorm' || key === 'hNorm')),
        get: (b) => Math.round(b[key] * (pageOf(t, b)?.[axis] || 0) * MM * 10) / 10,
        put: (v, b) => {
          const value = v / MM / pageOf(t, b)[axis];
          if (key === 'wNorm' || key === 'hNorm') return { [key]: Math.max(0.002, value), ...(isText(b) ? { sized: true } : {}) };
          return { [key]: value };
        },
      });
    const placing = part(
      'Letak dan tampilan',
      kit.pair(measure('xNorm', 'Dari kiri', 'width'), measure('yNorm', 'Dari atas', 'height')),
      kit.pair(measure('wNorm', 'Lebar', 'width'), measure('hNorm', 'Tinggi', 'height')),
      bind(kit.number({ label: 'Putaran', value: 0, min: -360, max: 360, unit: '°' }), { when: (b) => alone() && !O.isLine(b) && !b.locked, get: (b) => Math.round((b.rotation || 0) * 10) / 10, put: (v) => ({ rotation: ((v % 360) + 360) % 360 }) }),
      bind(kit.slider({ label: 'Kepekatan', value: 100, min: 5, max: 100, format: (v) => `${v}%` }), { when: (b) => !b.locked, get: (b) => Math.round((b.opacity ?? 1) * 100), put: (v) => ({ opacity: v / 100 }), merge: 'opacity' })
    );

    const cropping = part(
      'Potong gambar',
      kit.hint('Seret tepi atau sudutnya. Seret bagian tengah untuk menggeser potongannya.'),
      el('div.tl-chips', {}, kit.button('Terapkan', 'check', () => stopCrop(t)), kit.button('Utuhkan', 'fitPage', () => {
        Object.assign(t.crop.view, NO_CROP);
        stopCrop(t);
      }), kit.button('Batal', 'close', () => stopCrop(t, false)))
    );

    const arrange = el(
      'div.fm-align',
      { role: 'group', 'aria-label': 'Rapikan' },
      [['alignLeft', 'Rata kiri', 'left'], ['alignCenter', 'Rata tengah', 'center'], ['alignRight', 'Rata kanan', 'right'], ['alignTop', 'Rata atas', 'top'], ['alignMiddle', 'Rata tengah mendatar', 'middle'], ['alignBottom', 'Rata bawah', 'bottom'], ['spreadX', 'Samakan jarak mendatar', 'spreadX'], ['spreadY', 'Samakan jarak tegak', 'spreadY']].map(([glyph, name, kind]) => iconButton(glyph, name, () => t.boxes.arrange(kind)))
    );
    const title = el('h2');
    const more = iconButton('more', 'Tindakan lain', () => menu(more, objectMenu(t)));
    const copy = iconButton('copy', 'Gandakan (Ctrl+D)', () => {
      stopText(t);
      t.boxes.duplicate();
    });
    const trash = iconButton('trash', 'Hapus (Delete)', () => removeChosen(t));
    const locked = el('p.tl-hint');
    const node = el('div.tl-sec.fm-sheet', { hidden: true }, el('div.tl-sec-head', {}, title, copy, more, trash), arrange, locked, words, pictures, shapes, placing);
    const parts = [words, pictures, shapes, placing];

    function show() {
      const list = t.crop ? [] : subjects();
      cropping.hidden = !t.crop;
      node.hidden = !list.length;
      if (!list.length) return;
      const kinds = [...new Set(list.map((b) => b.kind))];
      title.textContent = !chosen() ? `${NAMES[kinds[0]]} berikutnya` : list.length > 1 ? `${list.length} ${kinds.length === 1 ? NAMES[kinds[0]].toLowerCase() : 'objek'} dipilih` : NAMES[kinds[0]];
      for (const b of [copy, more, trash]) b.hidden = !chosen();
      arrange.hidden = list.length < 2;
      const reason = list.find((b) => b.locked)?.locked;
      locked.hidden = !reason;
      locked.textContent = reason || '';
      for (const { control, when, get, read } of rows) {
        control.hidden = !list.every(when) || (Boolean(reason) && list.length === 1);
        if (control.hidden || kit.isTypingIn(control)) continue;
        const values = t.live && read ? [read(t.live.view)] : list.map(get);
        kit.fill(control, values.every((v) => v !== undefined && same(v, values[0])) ? values[0] ?? '' : undefined);
      }
      const foreign = list.length === 1 && isText(list[0]) ? list[0].runs.find((r) => r.fontMatchedExact === false && r.originalPdfFont && !r.originalPdfFont.toLowerCase().startsWith(r.fontFamily.toLowerCase())) : null;
      const scanned = list.every((x) => isText(x) && x.scan);
      note.hidden = !foreign && !scanned;
      note.textContent = scanned
        ? 'Dibaca dari gambar hasil pindai: huruf, ukuran, dan warnanya dipilih yang paling mirip. Kata yang tidak diubah tetap gambar aslinya.'
        : foreign ? `Huruf asli "${foreign.originalPdfFont}" tidak terpasang di komputer ini. Huruf tambahan digambar dengan ${foreign.fontFamily}.` : '';
      const [b] = list;
      facts.hidden = list.length > 1 || !b.pixels;
      facts.textContent = b.pixels ? [`${Math.round(b.pixels[0])} × ${Math.round(b.pixels[1])} piksel`, !b.art && b.dpi ? `${b.dpi} dpi` : ''].filter(Boolean).join(', ') : '';
      saveImage.hidden = list.length > 1 || !b.origin || Boolean(b.art);
      for (const row of node.querySelectorAll('.field-row, .ed-bar')) row.hidden = [...row.children].every((c) => c.hidden || (c.matches('.ed-icons') && c.children.length && [...c.children].every((x) => x.hidden)));
      words.hidden = !list.every(isText);
      pictures.hidden = !list.every(isImage);
      shapes.hidden = !list.every((x) => O.SHAPES.has(x.kind));
      for (const p of parts) p.hidden ||= [...p.children].every((c) => c.hidden || c.tagName === 'H3');
    }
    return { node, cropping, show };
  }

  function removeChosen(t) {
    if (t.live) {
      const { id } = t.live;
      t.live.view.runs = [{ ...t.live.view.runs[0], text: '' }];
      stopText(t);
      if (t.boxes.get(id)?.origin) t.boxes.select([]);
      return;
    }
    t.boxes.remove(t.boxes.selected().filter((b) => !b.locked).map((b) => b.id));
  }

  const isChanged = (t, b) => t.boxes.boxes.some((x) => x.id === b.id);
  function objectMenu(t) {
    stopText(t);
    const list = t.boxes.selected();
    const ids = list.map((b) => b.id);
    const single = list.length === 1 ? list[0] : null;
    const own = list.filter((b) => !b.origin).map((b) => b.id);
    const touched = list.filter((b) => b.origin && isChanged(t, b)).map((b) => b.id);
    return [
      single && isText(single) && !single.locked && { label: 'Ubah Teks', icon: 'edit', shortcut: 'Enter', action: () => startText(t, single.id) },
      single && isImage(single) && { label: 'Ganti Gambar', icon: 'image', action: () => replaceImage(t) },
      single && isImage(single) && { label: 'Potong Gambar', icon: 'crop', action: () => startCrop(t) },
      { label: 'Salin', icon: 'clipboard', shortcut: 'Ctrl+C', action: () => copyObjects(t) },
      { label: 'Gandakan', icon: 'copy', shortcut: 'Ctrl+D', action: () => t.boxes.duplicate() },
      own.length > 0 && '-',
      own.length > 0 && { label: 'Taruh Paling Depan', icon: 'toFront', action: () => t.boxes.restack(own, 1) },
      own.length > 0 && { label: 'Taruh Paling Belakang', icon: 'toBack', action: () => t.boxes.restack(own, -1) },
      touched.length > 0 && { label: 'Kembalikan ke Aslinya', icon: 'undo', action: () => t.boxes.forget((b) => touched.includes(b.id)) },
      '-',
      { label: 'Hapus', icon: 'trash', shortcut: 'Delete', danger: true, disabled: list.every((b) => b.locked), action: () => t.boxes.remove(ids.filter((id) => !t.boxes.get(id).locked)) },
    ];
  }

  function openMenu(t, e) {
    if (t.state !== 'ready' || !t.previewing || t.crop || isBarred(t) || t.live?.view.root.contains(e.target)) return;
    e.preventDefault();
    stopText(t);
    const b = t.boxes.boxOf(e.target);
    if (b) {
      if (!t.boxes.selection.has(b.id)) t.boxes.select([b.id]);
      menu({ x: e.clientX, y: e.clientY }, objectMenu(t));
      return;
    }
    const at = t.viewer.locate(e.clientX, e.clientY);
    if (!at?.inside) return;
    menu({ x: e.clientX, y: e.clientY }, [
      { label: 'Tambah Teks di Sini', icon: 'text', action: () => newText(t, at) },
      { label: 'Tambah Gambar', icon: 'image', action: () => addImages(t) },
      { label: 'Tempel Objek', icon: 'clipboard', shortcut: 'Ctrl+V', disabled: !t.boxes.clipboard?.length, action: () => t.boxes.paste(at.page) },
      '-',
      { label: 'Kembalikan Halaman Ini', icon: 'undo', disabled: !t.boxes.boxes.some((x) => x.pageIndex === at.page), action: () => t.boxes.forget((x) => x.pageIndex === at.page) },
    ]);
  }

  // ---------------------------------------------------------------------------
  // Keterangan halaman, terlihat bila tidak ada yang dipilih
  // ---------------------------------------------------------------------------
  function showPage(t) {
    const { pageInfo } = t;
    if (!pageInfo) return;
    const info = t.read.get(t.viewer.current);
    pageInfo.hidden = t.state !== 'ready' || (!isBarred(t) && (t.act !== 'select' || t.boxes.selection.size > 0 || Boolean(t.crop) || !info));
    if (pageInfo.hidden) return;
    if (isBarred(t)) {
      pageInfo.replaceChildren(el('h2', {}, 'Dokumen ini terkunci'), kit.hint('Pembuatnya melarang perubahan. Bila Anda berhak, hapus batasannya dulu.'), kit.button('Buka Kunci', 'unlock', () => t.handOver('unlock')));
      return;
    }
    const texts = info.list.filter(isText).length;
    const fromScan = info.list.some((b) => b.scan);
    const pictures = info.list.filter((b) => isImage(b) && !b.background).length;
    const paper = info.list.find((b) => b.background);
    const count = [texts ? `${texts} bagian teks` : '', pictures ? `${pictures} gambar` : ''].filter(Boolean).join(' dan ');
    pageInfo.replaceChildren(
      ...[
        el('h2', {}, `Halaman ${t.viewer.current + 1}`),
        info.error ? kit.hint(info.error) : kit.hint(info.scanned ? 'Halaman ini hasil pindai dan tulisannya belum dikenali. Kenali dulu teksnya, lalu tulisannya bisa diubah langsung di sini.' : count ? `Ada ${count} yang bisa diubah.` : 'Tidak ada teks atau gambar yang bisa diubah di halaman ini.'),
        info.scanned && !info.error ? kit.button('Kenali Teks (OCR)', 'scanner', () => t.handOver('ocr')) : null,
        fromScan ? kit.hint('Tulisan di gambar hasil pindai bisa diubah seperti teks biasa. Tulisan lamanya hanya ditutupi dan masih ada di dalam file. Bila isinya rahasia, hapus lewat Data Tersembunyi setelah hasilnya disimpan.') : null,
        fromScan ? kit.button('Data Tersembunyi', 'eyeOff', () => t.handOver('metadata', { mode: 'hidden' })) : null,
        paper ? kit.button('Pilih Gambar Latar', 'image', () => {
          t.boxes.select([paper.id]);
          t.boxes.redraw();
        }) : null,
      ].filter(Boolean)
    );
  }

  // ---------------------------------------------------------------------------
  // Cari & ganti: temuan diterapkan sebagai suntingan biasa, jadi bisa diperiksa dan diurungkan
  // ---------------------------------------------------------------------------
  const MAX_ROWS = 400;
  function pattern({ text, exact, whole }) {
    let source = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+').replace(/['\u2018\u2019]/g, "['\u2018\u2019]").replace(/["\u201c\u201d]/g, '["\u201c\u201d]');
    if (whole) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
    return new RegExp(source, `g${exact ? '' : 'i'}u`);
  }
  function hitsIn(b, re) {
    const text = textOf(b.runs);
    return [...text.matchAll(re)].map((m) => ({ id: b.id, at: m.index, pageIndex: b.pageIndex, before: text.slice(Math.max(0, m.index - 40), m.index), match: m[0], after: text.slice(m.index + m[0].length, m.index + m[0].length + 40), rect: O.place(b) }));
  }

  function buildFinder(t) {
    const find = kit.text({ label: 'Cari', placeholder: 'Teks yang dicari' });
    const swap = kit.text({ label: 'Ganti dengan', placeholder: 'Kosongkan untuk menghapus' });
    const exact = kit.check('Bedakan huruf besar dan kecil');
    const whole = kit.check('Hanya kata utuh');
    const count = el('p.tl-hint', { 'aria-live': 'polite' });
    const list = el('div.ed-hits');
    let hits = [];
    let now = null;
    let asked = null;

    const order = (a, b) => a.pageIndex - b.pageIndex || a.rect.yNorm - b.rect.yNorm || a.rect.xNorm - b.rect.xNorm || a.at - b.at;
    const go = kit.button('Cari', 'search', () => search());
    const one = kit.button('Ganti', null, () => now && swapHits([now]));
    const all = kit.button('Ganti Semua', null, () => swapHits(hits));

    function draw() {
      const rows = [];
      let page = -1;
      for (const hit of hits.slice(0, MAX_ROWS)) {
        if (hit.pageIndex !== page) rows.push(el('h4', {}, `Halaman ${hit.pageIndex + 1}`));
        page = hit.pageIndex;
        hit.row = el(`button.ed-found${hit === now ? '.on' : ''}`, { type: 'button', onclick: () => choose(hit) }, hit.before.replace(/\s+/g, ' ').slice(-28), el('mark', {}, hit.match), hit.after.replace(/\s+/g, ' '));
        rows.push(hit.row);
      }
      if (hits.length > MAX_ROWS) rows.push(kit.hint(`${hits.length - MAX_ROWS} temuan lain tidak ditampilkan, tetapi ikut diganti oleh Ganti Semua.`));
      list.replaceChildren(...rows);
      count.textContent = !asked ? '' : hits.length ? `${hits.length} temuan` : 'Tidak ditemukan.';
      one.disabled = !now;
      all.disabled = !hits.length;
      t.marks.set(t.act === 'find' ? hits.map((hit) => ({ pageIndex: hit.pageIndex, rects: [hit.rect], kind: 'note', title: hit.match, hit })) : []);
      if (now) t.marks.show(t.marks.items.find((m) => m.hit === now), { scroll: false });
    }

    function choose(hit, { scroll = true } = {}) {
      now = hit;
      for (const h of hits) h.row?.classList.toggle('on', h === now);
      one.disabled = !now;
      const mark = t.marks.items.find((m) => m.hit === hit);
      if (mark) t.marks.show(mark, { scroll });
      hit?.row?.scrollIntoView({ block: 'nearest' });
    }

    async function search({ keep = false } = {}) {
      stopText(t);
      const text = find.value;
      if (!text.trim()) {
        find.input.focus();
        return;
      }
      asked = { text, exact: exact.value, whole: whole.value };
      const { doc } = t;
      const res = await t.work(async () => {
        const found = await t.job('findAndReplaceText', { ...t.source, findText: text, caseSensitive: asked.exact, wholeWord: asked.whole, previewOnly: true });
        return { ...found, silent: true };
      }, { keepDirty: true });
      if (!res?.ok || t.doc !== doc) return;
      const re = pattern(asked);
      const changed = new Set(t.boxes.boxes.map((b) => b.id));
      const onFile = res.matches.map((m) => {
        const [id, at] = m.id.split('@');
        return { id, at: Number(at), pageIndex: m.pageIndex, before: m.before, match: m.match, after: m.after, rect: O.place(m) };
      });
      hits = [...onFile.filter((h) => !changed.has(h.id)), ...t.boxes.boxes.filter((b) => isText(b) && !b.gone).flatMap((b) => hitsIn(b, re))].sort(order);
      now = null;
      draw();
      for (const w of res.warnings || []) showToast(w, 'warning');
      if (!keep && hits.length) choose(hits.find((h) => h.pageIndex >= t.viewer.current) || hits[0]);
    }

    async function swapHits(chosen) {
      if (!chosen.length || !asked) return;
      stopText(t);
      const { doc } = t;
      const pages = [...new Set(chosen.map((h) => h.pageIndex))].filter((i) => !t.read.has(i));
      if (pages.length) {
        await t.work(async () => {
          for (const [n, i] of pages.entries()) {
            t.showProgress({ current: n + 1, total: pages.length, message: `Membaca halaman ${i + 1}` });
            await readPage(t, i);
            if (t.doc !== doc) return null;
          }
          return { ok: true, silent: true };
        }, { keepDirty: true });
      }
      if (t.doc !== doc) return;
      const text = swap.value;
      const byBox = new Map();
      let skipped = 0;
      for (const h of chosen) {
        const b = t.boxes.get(h.id);
        if (!b || b.locked) skipped++;
        else byBox.set(h.id, [...(byBox.get(h.id) || []), h]);
      }
      const last = chosen[chosen.length - 1];
      if (byBox.size) {
        t.boxes.update([...byBox.keys()], (b) => {
          let { runs } = b;
          for (const h of byBox.get(b.id).sort((x, y) => y.at - x.at)) runs = splice(runs, h.at, h.at + h.match.length, text, styleAt(runs, h.at, h.at + h.match.length));
          return textOf(runs).trim() ? { runs } : { runs, gone: b.origin };
        });
        const re = pattern(asked);
        const done = chosen.length - skipped;
        hits = [...hits.filter((h) => !byBox.has(h.id)), ...(chosen.length === hits.length ? [] : [...byBox.keys()].map((id) => t.boxes.get(id)).filter((b) => b && !b.gone).flatMap((b) => hitsIn(b, re)))].sort(order);
        if (chosen.length > 1) showToast(`${done} temuan diganti. Simpan untuk menerapkannya ke file.`, 'success');
      }
      if (skipped) showToast(`${skipped} temuan tidak bisa diganti karena teksnya terkunci.`, 'warning');
      now = null;
      draw();
      // Lanjut ke temuan berikutnya sesudah tempat yang baru diganti.
      const next = hits.find((h) => order(h, { ...last, at: last.at + text.length }) >= 0) || hits[0];
      if (chosen.length === 1 && next) choose(next);
    }

    for (const field of [find, swap]) {
      field.input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (field === swap && now) swapHits([now]);
        else if (!asked || asked.text !== find.value || asked.exact !== exact.value || asked.whole !== whole.value) search();
        else if (hits.length) choose(hits[(hits.indexOf(now) + (e.shiftKey ? hits.length - 1 : 1)) % hits.length]);
      });
    }
    const node = el('section.tl-sec', { hidden: true }, el('h2', {}, 'Cari dan ganti'), find, swap, exact, whole, el('div.tl-chips', {}, go, one, all), count, list);
    draw();
    return {
      node,
      pick: (hit) => choose(hit, { scroll: false }),
      focus(text = '') {
        if (text) find.value = text;
        find.input.focus();
        find.input.select();
      },
      draw,
      reset() {
        hits = [];
        now = null;
        asked = null;
        draw();
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Menyimpan dan keluar. Sesudah keduanya, dokumennya terbuka di pembaca di halaman yang tadi dikerjakan.
  // ---------------------------------------------------------------------------
  function settle(t) {
    stopText(t);
    stopCrop(t);
  }
  const allEdits = (t) => O.toEdits(t.boxes.boxes, t.viewer.pages);
  const problemOf = (t) => {
    if (isBarred(t)) return 'Dokumen ini tidak boleh diubah.';
    return hasEdits(t) ? '' : 'Belum ada yang diubah.';
  };

  /**
   * @param unsaved dokumen yang sama juga punya perubahan yang belum disimpan di pembaca
   * @returns 'old' menimpa file yang sedang diedit, 'new' menulis file lain, null bila batal menyimpan
   */
  const askTarget = (doc, unsaved) =>
    dialog({
      title: 'Simpan hasil edit',
      width: 500,
      body: unsaved
        ? el('p.dlg-text', {}, `Di Pembaca, "${doc.fileName}" juga punya perubahan yang belum disimpan. Kalau file lamanya ditimpa, perubahan di Pembaca itu hilang. Simpan sebagai file baru supaya keduanya tetap ada.`)
        : el('p.dlg-text', {}, `Timpa "${doc.fileName}" dengan hasil edit ini, atau simpan sebagai file baru dan biarkan file lamanya seperti semula?`),
      actions: [
        { label: 'Batal', value: null },
        { label: 'Timpa File Lama', value: 'old', danger: unsaved },
        { label: 'Simpan sebagai File Baru', value: 'new', primary: true },
      ],
    });

  /** Nama untuk file barunya. Perubahan yang belum disimpan di pembaca tidak ikut tertimpa. null = batal. */
  async function pickCopy(t) {
    const filePath = await t.saveAs('_edit');
    const open = filePath && (await S.reader.unsavedTab(filePath));
    if (!open) return filePath;
    showToast(`"${open.fileName}" sedang terbuka di Pembaca dan perubahannya di sana belum disimpan. Simpan dulu di sana, atau pilih nama lain.`, 'warning');
    return null;
  }

  // Ctrl+S dan menutup aplikasi bisa datang selagi pertanyaannya masih tampil: jawabannya cukup sekali.
  const save = (t, options) => (t.saving ||= writeEdits(t, options).finally(() => (t.saving = null)));

  /**
   * @param as langsung ke file baru, tanpa ditanya (Simpan Sebagai)
   * @param closing aplikasinya sedang ditutup, jadi hasilnya tidak perlu ditampilkan
   */
  async function writeEdits(t, { as = false, closing = false } = {}) {
    const { doc } = t;
    if (!allEdits(t).length) return null; // ketikan yang dihapus lagi
    // File yang sudah berubah di disk tidak ditawarkan untuk ditimpa.
    await t.checkDisk();
    if (t.doc !== doc) return null;
    const known = Boolean(doc.outdated);
    const isOwn = (filePath) => filePath.toLowerCase() === doc.filePath.toLowerCase();
    const unsaved = await S.reader.unsavedTab(doc.filePath);
    const revision = unsaved?.info.revision;
    if (t.doc !== doc || t.refuseWhileBusy()) return null; // drive yang lambat menjawab memberi waktu untuk memulai hal lain
    const target = as || known ? 'new' : await askTarget(doc, Boolean(unsaved));
    const copyPath = target === 'new' && t.doc === doc ? await pickCopy(t) : null;
    if (!target || (target === 'new' && !copyPath) || t.doc !== doc || t.refuseWhileBusy()) return null;
    const res = await t.work(async () => {
      let outputPath = copyPath || doc.filePath;
      if (doc.outdated && !known && isOwn(outputPath)) {
        showToast(`"${doc.fileName}" baru saja diubah program lain, jadi tidak ditimpa. Pilih nama untuk file barunya.`, 'warning');
        outputPath = await pickCopy(t);
      }
      if (!outputPath) return null;
      // Yang disimpan di pembaca atau program lain selagi hasilnya disiapkan tidak ditimpa.
      const expected = isOwn(outputPath) && !doc.outdated && doc.mtimeMs ? { size: doc.fileSize, mtimeMs: doc.mtimeMs } : null;
      const done = await t.job('applyCanvasEdits', { ...t.source, edits: allEdits(t), outputPath, expected });
      if (!done.ok) return done;
      // Hanya yang tadi disebut di pertanyaannya yang boleh hilang.
      await t.record(done, doc.filePath, { discard: target === 'old' && unsaved && isOwn(outputPath) ? revision : null });
      return { ...done, silent: true };
    });
    if (!res?.ok) return res;
    if (closing) {
      // Kalau penutupannya ternyata batal, hasilnya tetap ada di antara tab pembaca.
      await S.reader.open(res.outputPath, { password: doc.password, page: t.viewer.current, activate: false });
      await t.clear({ sure: true });
    } else await leave(t, res.outputPath);
    await report(res);
    return res;
  }

  /** Peringatan mesin menyebut halaman yang perlu dilihat lagi, jadi tetap tampil sampai ditutup. */
  async function report(res) {
    const done = `"${baseName(res.outputPath)}" tersimpan. ${res.editCount} perubahan di ${res.pagesModified} halaman.`;
    const show = () => api.showInFolder(res.outputPath);
    const warnings = [...new Set(res.warnings || [])];
    if (!warnings.length) return showToast(done, 'success', { action: ['Tampilkan di Folder', show] });
    return dialog({
      title: 'Tersimpan, tetapi ada yang perlu diperiksa',
      width: 520,
      body: [el('p.dlg-text', {}, done), el('ul.dlg-list', {}, warnings.map((w) => el('li', {}, w)))],
      actions: [
        {
          label: 'Tampilkan di Folder',
          run: () => {
            show();
            return false;
          },
        },
        { label: 'Tutup', value: null, primary: true },
      ],
    });
  }

  /** Tinggalkan alat ini. Perubahan yang belum disimpan ikut dibuang; pemanggil yang menanyakannya. */
  async function leave(t, filePath = t.doc.filePath) {
    const R = S.reader;
    const at = t.viewer.position();
    // Pengguna yang sudah pindah ke tempat lain selagi hasilnya ditulis tidak ditarik kembali, dan yang sedang membaca tidak digeser.
    const reading = R.isVisible() && R.active;
    const show = t.visible || (R.isVisible() && (!reading || (reading.state !== 'open' && reading === R.findTab(filePath))));
    const opened = R.open(filePath, { password: t.doc.password, page: at.page, activate: show }); // tampilannya berpindah seketika
    await t.clear({ sure: true });
    const tab = await opened;
    if (show && tab?.state === 'open') tab.view.restore(at);
  }

  async function quit(t) {
    if (t.state !== 'ready' || t.refuseWhileBusy()) return;
    const { doc } = t;
    settle(t);
    if (t.dirty) {
      const choice = await dialog({
        title: 'Keluar dari Edit PDF?',
        width: 460,
        body: el('p.dlg-text', {}, `Perubahan Anda di "${doc.fileName}" belum disimpan.`),
        actions: [
          { label: 'Lanjut Mengedit', value: null },
          { label: 'Buang Perubahan', value: 'discard', danger: true },
          { label: 'Simpan', value: 'save', primary: true },
        ],
      });
      if (t.doc !== doc) return; // sudah disimpan lewat pertanyaan saat menutup aplikasi
      if (choice === 'save') await t.execute();
      if (choice !== 'discard') return;
    }
    await leave(t);
  }

  // ---------------------------------------------------------------------------
  // Draf untuk pemulihan
  //
  // Nomor objek asli berasal dari pembacaan halaman, jadi hanya berlaku untuk isi file yang sama. Karena itu ciri setiap
  // objek asli yang diubah ikut dicatat, dan perubahannya hanya dipasang pada objek dengan ciri yang persis sama.
  // ---------------------------------------------------------------------------
  const markOf = (b) => ({ kind: b.kind, page: b.pageIndex, text: isText(b) ? textOf(b.runs) : '', at: [b.xNorm, b.yNorm, b.wNorm, b.hNorm].map((v) => Math.round(v * 1e4)), rotation: Math.round((b.rotation || 0) * 10), pixels: b.pixels || null, print: b.print || null });

  /** Semua kotak yang sudah diubah, termasuk ketikan yang masih terbuka. */
  function boxesSoFar(t) {
    const list = t.boxes.boxes.filter((b) => b.id !== DRAFT);
    const { live } = t;
    const b = live?.view.changed && t.boxes.get(live.id);
    if (!b) return list;
    const { words, box, blank } = typedSoFar(t, live, b);
    const now = { ...b };
    if (blank) now.gone = true;
    else {
      O.fit(now, { ...O.place(now), ...box }, pageOf(t, b));
      Object.assign(now, words);
    }
    const rest = list.filter((x) => x.id !== b.id);
    if (live.id === DRAFT) delete now.id;
    return blank && !b.origin ? rest : [...rest, now];
  }

  function draftOf(t, pack) {
    const originals = {};
    const boxes = boxesSoFar(t).map(({ art, ...b }) => {
      for (const id of [b.origin && b.id, art?.from]) if (id && t.originals.has(id)) originals[id] = markOf(t.originals.get(id));
      if (!art) return { ...b, art };
      const { pending, ...plain } = art;
      return { ...b, art: pack(plain) };
    });
    return boxes.length ? { boxes, originals } : null;
  }

  function describeBox(b) {
    const text = isText(b) ? ` "${textOf(b.runs).trim().replace(/\s+/g, ' ').slice(0, 60)}"` : '';
    const what = `${NAMES[b.kind].toLowerCase()}${text}`;
    return `Halaman ${b.pageIndex + 1}: ${b.gone ? `penghapusan ${what}` : b.origin ? `perubahan pada ${what}` : `${what} yang ditambahkan`}`;
  }

  async function restoreDraft(t, { boxes, originals }, unpack) {
    const { doc } = t;
    for (const page of new Set(Object.values(originals).map((mark) => mark.page))) if (page < doc.pageCount && !t.read.has(page)) await readPage(t, page);
    if (t.doc !== doc) return [];
    const found = new Map(); // id di draf → id objek yang sama di dokumen ini
    for (const [id, mark] of Object.entries(originals)) {
      const twins = (t.read.get(mark.page)?.list || []).filter((b) => same(markOf(b), mark));
      const twin = twins.find((b) => b.id === id) || (twins.length === 1 ? twins[0] : null);
      if (twin) found.set(id, twin.id);
    }
    const lost = [];
    const made = [];
    for (const { art, ...b } of boxes) {
      const plain = art && unpack(art);
      const from = plain?.from && !plain.dataUrl ? found.get(plain.from) : null;
      if (b.pageIndex >= doc.pageCount || (b.origin && !found.has(b.id)) || (art && !plain) || (plain?.from && !plain.dataUrl && !from)) {
        lost.push(describeBox(b));
        continue;
      }
      made.push({ ...b, ...(b.origin ? { id: found.get(b.id) } : {}), ...(art === undefined ? {} : { art: from ? { ...plain, from } : plain }) });
    }
    if (made.length) t.boxes.restore(made);
    return lost;
  }

  S.tool('editor', {
    startTitle: 'Pilih PDF yang akan diubah',
    zoomMode: 'width',
    faces: [['result', 'Hasil Edit'], ['source', 'Asli']],
    ownRepaint: true,
    flat: (t, pageIndex) => t.keys.has(pageIndex),

    setup(t) {
      Object.assign(t, { act: 'select', style: firstStyles(), styleChosen: false, live: null, crop: null, stroke: null, hiding: new Set(), lifted: new Map(), keys: new Map(), read: new Map(), originals: new Map() });
      t.boxes = new S.BoxLayer(t.viewer, {
        ...{ multi: true, loose: true, minPt: 4, systemPaste: true },
        crossPage: (b) => !b.origin,
        latent: {
          get: (id) => t.originals.get(id),
          on: (i) => (TOUCHES.has(t.act) ? (t.read.get(i)?.list || []).filter((b) => !b.background || t.boxes.selection.has(b.id)) : []),
        },
        keeps: (b) => b.origin,
        // Objek kecil di atas yang besar, supaya teks di atas gambar tetap bisa diklik; objek baru selalu paling atas.
        order: (list) => [...list.filter((b) => b.origin).sort((a, b) => b.wNorm * b.hNorm - a.wNorm * a.hNorm), ...list.filter((b) => !b.origin)],
        className: (b) => ['ed', `ed-${b.kind}`, b.origin ? 'ed-origin' : '', O.SHAPES.has(b.kind) && O.isHollow(b) ? 'ed-hollow' : '', b.locked ? 'ed-locked' : '', t.live?.id === b.id ? 'ed-typing' : '', t.lifted.has(b.id) ? 'ed-lifted' : ''].filter(Boolean).join(' '),
        label: (b) => (isText(b) ? `Teks: ${textOf(b.runs).slice(0, 60)}` : NAMES[b.kind]),
        content(b, node) {
          const lifted = t.lifted.get(b.id);
          if (lifted) {
            node.append(lifted.draw(b));
            lifted.placed?.();
          }
          if (O.SHAPES.has(b.kind)) node.append(O.picture(b, pageOf(t, b), { grab: 12 / t.viewer.pxPerPt(b.pageIndex) }));
          if (t.live?.id !== b.id) return;
          const moved = t.live.view.root.isConnected;
          node.append(t.live.view.root);
          if (moved) queueMicrotask(() => t.live?.view.refocus());
        },
        movable: (b) => !b.locked,
        resizable: (b) => !b.locked && t.live?.id !== b.id,
        rotatable: (b) => !O.isLine(b),
        handles: (b) => (isText(b) ? ['w', 'e'] : O.isLine(b) ? b.ends.map(([u, v], i) => [`p${i + 1}`, u, v]) : null),
        keepAspect: (b, handle) => (isImage(b) || b.kind === 'pen') && handle?.length === 2,
        onHandle: (b, start, key, at, e) => moveEnd(t, b, start, key, at, e),
        clone: (b) => cloneObject(t, b),
        onDragStart(list, kind) {
          for (const b of list) {
            if (kind === 'resize' && isText(b)) b.sized = true;
            lift(t, b, kind);
          }
          repaint(t);
        },
        onDrag(b) {
          if (O.SHAPES.has(b.kind) && t.lifted.has(b.id)) t.boxes.fill(b, t.boxes.nodes.get(b.id));
          t.sheet.show();
        },
        onDragEnd() {
          t.hiding.clear();
          repaint(t);
        },
        onSelect() {
          t.sheet.show();
          showPage(t);
        },
        onChange() {
          fetchArt(t);
          repaint(t);
          t.setDirty(hasEdits(t));
          t.hideResult();
          t.sheet.show();
          t.sync();
        },
        onClick: (b, e) => isText(b) && startText(t, b.id, { x: e.clientX, y: e.clientY }),
        onOpen: (b) => (isText(b) ? startText(t, b.id) : isImage(b) && startCrop(t)),
        onKey(e) {
          const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
          const letter = ctrl ? e.key.toLowerCase() : '';
          if (letter === 'c' || letter === 'x') return copyObjects(t, letter === 'x');
          const chosen = t.boxes.selected();
          const style = { b: 'bold', i: 'italic', u: 'underline' }[letter];
          if (style && chosen.length && chosen.every((b) => isText(b) && !b.locked)) {
            const on = !chosen.every((b) => common(b.runs, style) === true);
            t.boxes.update(chosen.map((b) => b.id), (b) => ({ runs: tidy(b.runs.map((r) => ({ ...r, [style]: on }))) }));
            return true;
          }
          if (e.key === 'Tab' && chosen.length) {
            step(t, e.shiftKey ? -1 : 1);
            return true;
          }
          if (e.key === 'F2' && chosen.length === 1) {
            startText(t, chosen[0].id);
            return true;
          }
          return false;
        },
      });
      t.marks = new S.PageMarks(t.viewer, { onPick: (mark) => t.finder.pick(mark.hit) });
      const back = (name, label, way) => iconButton(name, label, () => (t.live ? t.live.view[way]() : t.boxes[way]()), keepFocus);
      t.undoButton = back('undo', 'Urungkan (Ctrl+Z)', 'undo');
      t.redoButton = back('redo', 'Ulangi (Ctrl+Y)', 'redo');
      t.dom.tools.append(t.undoButton, t.redoButton);

      t.viewer
        .on('mount', ({ index }) => {
          if (t.read.get(index)?.stuck) t.read.delete(index); // bisa sudah dilepas dari pembaca
          readPages(t);
        })
        .on('unmount', (page) => {
          if (t.live?.pageIndex === page.index) stopText(t);
          if (t.crop?.box.pageIndex === page.index) stopCrop(t, t.doc !== null);
        })
        .on('painted', (page, fresh) => {
          if (!fresh) return;
          if (t.live?.pageIndex === page.index && !t.live.bare) {
            t.live.bare = true;
            const b = t.boxes.get(t.live.id);
            t.live.view.root.style.background = b?.fill || '';
          }
          land(t, page);
        })
        .on('zoom', () => t.live?.view.settle())
        .finger((f) => finger(t, f));
      const { root } = t.viewer;
      root.addEventListener('pointerdown', (e) => press(t, e), true);
      root.addEventListener('pointermove', (e) => pull(t, e));
      root.addEventListener('pointerup', () => drop(t));
      root.addEventListener('pointercancel', () => {
        t.stroke?.art?.remove();
        t.stroke = null;
      });
      root.addEventListener('contextmenu', (e) => openMenu(t, e));
      t.panel.addEventListener('keydown', (e) => {
        if (t.crop && (e.key === 'Escape' || e.key === 'Enter')) stopCrop(t, e.key === 'Enter');
        else if (e.key === 'Escape' && t.stroke) {
          t.stroke.art?.remove();
          t.stroke = null;
        } else if (e.key === 'Escape' && !t.live && t.act !== 'select' && !t.boxes.drag) {
          setAct(t, 'select');
          root.focus({ preventScroll: true });
        } else return;
        e.preventDefault();
        e.stopPropagation();
      }, true);
      document.addEventListener('paste', (e) => {
        if (!t.visible || t.locked || t.state !== 'ready' || isBarred(t) || S.reader.isTyping() || S.ui.isDialogOpen()) return;
        pasteAnything(t, e.clipboardData);
      });
    },

    options(t) {
      t.palette = el('div.fm-tools.ed-tools', { role: 'toolbar', 'aria-label': 'Alat edit' }, ACTS.map(([key, glyph, name, hint]) => el('button', { type: 'button', dataset: { key }, title: hint || (key === 'image' ? 'Tambahkan gambar dari file' : 'Cari dan ganti teks (Ctrl+H)'), 'aria-pressed': 'false', onclick: () => pickAct(t, key) }, icon(glyph, 17), el('span', {}, name))));
      t.hint = kit.hint('');
      t.sheet = buildSheet(t);
      t.finder = buildFinder(t);
      t.pageInfo = el('div.tl-sec.fm-sheet', { hidden: true });
      return [kit.section('', t.palette, t.hint), t.finder.node, t.sheet.cropping, t.sheet.node, t.pageInfo];
    },
    actions: (t) => el('button.btn', { type: 'button', title: 'Kembali ke dokumennya tanpa mengedit lagi', onclick: () => quit(t) }, 'Keluar Edit'),

    opened(t) {
      Object.assign(t, { live: null, crop: null, stroke: null, keys: new Map(), read: new Map(), originals: new Map() });
      t.hiding.clear();
      t.lifted.clear();
      t.boxes.set([]);
      t.finder.reset();
      setAct(t, 'select');
      readPages(t);
    },
    cleared(t) {
      Object.assign(t, { live: null, crop: null, keys: new Map(), read: new Map(), originals: new Map() });
      t.boxes.set([]);
      t.finder.reset();
    },
    hidden: (t) => settle(t),
    settle,
    draft: draftOf,
    restore: (t, data, { unpack }) => restoreDraft(t, data, unpack),
    page: (t) => showPage(t),
    retried(t, pageIndex) {
      t.read.delete(pageIndex);
      readPages(t);
    },
    loaded: (t, { find }) => find !== undefined && t.state === 'ready' && openFinder(t, find),

    /** Gambar yang dilepas di halaman ditempelkan di tempat itu; PDF dibuka seperti biasa. */
    take(t, paths, { dropped } = {}) {
      const images = paths.filter((p) => IMAGE_FILE.test(p));
      if (t.state !== 'ready' || images.length !== paths.length || (!dropped && !images.length)) return false;
      const spot = dropped && t.viewer.locate(dropped.x, dropped.y);
      placeImages(t, images, spot?.inside ? spot : undefined);
      return true;
    },

    undo: (t) => (t.live ? t.live.view.undo() : t.boxes.undo()),
    redo: (t) => (t.live ? t.live.view.redo() : t.boxes.redo()),
    selectAll(t) {
      if (t.live) t.live.view.selectAll();
      else {
        if (t.act !== 'select') setAct(t, 'select');
        t.boxes.select(t.boxes.onPage(t.viewer.current).map((b) => b.id));
      }
    },
    find: (t, text = '') => openFinder(t, text),
    save,
    saveAs: (t) => t.execute({ as: true }),
    quit,
    print(t) {
      settle(t);
      S.openPrintDialog({ filePath: t.source.filePath, fileName: t.doc.fileName, password: t.doc.password, pageCount: t.doc.pageCount, currentPage: t.viewer.current + 1, permissions: t.doc.permissions, edits: allEdits(t) });
    },

    sync(t) {
      const { previewing, boxes, live } = t;
      boxes.disabled = !previewing || Boolean(t.crop) || isBarred(t);
      t.viewer.root.classList.toggle('ed-off', !previewing);
      t.palette.classList.toggle('off', !previewing || isBarred(t));
      t.undoButton.disabled = !(live ? live.view.past.length : boxes.past.length);
      t.redoButton.disabled = !(live ? live.view.future.length : boxes.future.length);
    },
    runLabel: 'Simpan',
    problem: problemOf,
    note(t) {
      const list = t.boxes.boxes.filter((b) => b.id !== DRAFT && O.isVisible(b));
      return list.length ? `${list.length} objek berubah di ${new Set(list.map((b) => b.pageIndex)).size} halaman` : '';
    },
    async preview(t, { pageIndex, maxEdge }) {
      const edits = editsOn(t, pageIndex);
      if (!edits.length) return null;
      const res = await api.applyCanvasEdits({ ...t.source, edits, previewOnly: true, previewPageIndex: pageIndex, previewMaxEdge: maxEdge });
      if (res.ok) measureTexts(t, pageIndex, res.boxes || {}, keyOf(edits));
      return res;
    },
  });

  function openFinder(t, text) {
    if (t.state !== 'ready' || isBarred(t)) return;
    const picked = t.live ? textOf(S.runs.slice(t.live.view.runs, ...t.live.view.sel)) : '';
    settle(t);
    if (t.act !== 'find') setAct(t, 'find');
    t.finder.draw();
    t.finder.focus(text || picked);
  }
})();
