// ============================================================================
// Penandaan otomatis, seperti "Autotag Document" di Acrobat.
//
// Susunan dokumen (judul, paragraf, daftar, tabel, gambar) ditebak dari tata letaknya oleh penganalisis yang juga
// dipakai PDF → Word. Setiap operator gambar di isi halaman lalu dihubungkan ke tag tempatnya berada; sisanya menjadi
// Artifact, yaitu hiasan yang boleh dilewati pembaca layar. Yang ditambahkan hanya penanda, jadi rupa halaman tidak
// berubah: tiap halaman dibandingkan dengan aslinya, dan dikembalikan bila ternyata berbeda.
// ============================================================================
const core = require('./pdf-core');
const { scanOperators } = require('./pdf-stamp-engine');
const { analyzeDocument } = require('./pdf-to-office-engine');

const { destroyQuietly } = core;
/** Sebab yang sudah ditulis untuk pengguna. code: 'NO_TEXT' | 'NO_TAGS' */
class TagError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TagError';
    this.code = code;
  }
}
const isSet = (o) => Boolean(o) && !o.isNull();
const nameOf = (o) => (isSet(o) && o.isName() ? o.asName() : '');
function dictOf(o) {
  const r = isSet(o) ? o.resolve() : null;
  return r && r.isDictionary() ? r : null;
}
function itemsOf(o) {
  if (!isSet(o)) return [];
  const r = o.resolve();
  return r.isArray() ? Array.from({ length: r.length }, (_, i) => r.get(i)).filter(isSet) : [o];
}
function streamBytes(stream) {
  const buffer = stream.readStream();
  const bytes = Buffer.from(buffer.asUint8Array());
  destroyQuietly(buffer);
  return bytes;
}

// ----------------------------------------------------------------------------
// 1. Tata letak → rancangan tag
// ----------------------------------------------------------------------------
const plainText = (blocks) => blocks.flatMap((b) => (b.type === 'p' ? b.runs.map((r) => r.text || '') : [])).join('').trim();
const NUMBER = /^[-+(]?\s*(Rp\.?\s*)?[\d.,\s]+\s*[%)]?$/;

/** Baris atau kolom mana yang menjadi kepala tabel. */
function headerOf(table) {
  const rows = [];
  for (const cell of table.cells) (rows[cell.r] ||= []).push({ ...cell, text: plainText(cell.blocks), bold: cell.blocks.length > 0 && cell.blocks.every((b) => b.type !== 'p' || b.runs.every((r) => !r.text?.trim() || r.s?.bold)) });
  const filled = rows.filter(Boolean);
  if (filled.length < 2) return 'none';
  const first = filled.map((row) => row.find((c) => c.c === 0)).filter(Boolean);
  const second = filled.map((row) => row.find((c) => c.c === (first[0]?.cs || 1))).filter(Boolean);
  const named = first.filter((c) => c.text).length >= first.length * 0.8;
  const topBold = filled[0].filter((c) => c.text).every((c) => c.bold) && !filled[1].filter((c) => c.text).every((c) => c.bold);
  const labels = named && (first.every((c) => !c.text || /:$/.test(c.text)) || second.filter((c) => /^:/.test(c.text)).length >= second.length * 0.6 || (first.every((c) => c.bold) && !second.some((c) => c.bold)));
  return labels && !topBold ? 'column' : 'row';
}

/** Pohon tag satu halaman, beserta bidang halaman yang menjadi milik setiap daunnya. */
function planPage(pg, state) {
  const root = { S: 'Document', kids: [], marks: [] };
  const leaves = [];
  const make = (S, parent, extra = {}) => {
    const node = { S, kids: [], marks: [], ...extra };
    parent.kids.push(node);
    return node;
  };
  const claim = (node, b, pad = 1.5) => leaves.push({ node, x0: b.x0 - pad, y0: b.y0 - pad, x1: b.x1 + pad, y1: b.y1 + pad });

  function walk(blocks, parent, inCell) {
    let lists = []; // daftar yang sedang berjalan, dari yang terluar
    for (const b of blocks) {
      if (b.type !== 'p') lists = [];
      if (b.type === 'cols') b.cols.forEach((c) => walk(c.blocks, parent, inCell));
      else if (b.type === 'figs') {
        for (const img of b.items) {
          if (img.x1 - img.x0 < 8 && img.y1 - img.y0 < 8) continue;
          claim(make('Figure', parent, { alt: (img.alt || '').trim(), box: img }), img);
        }
      } else if (b.type === 'table') addTable(b, parent);
      else if (b.type === 'p') {
        if (b.list && !b.heading) {
          const { id, level } = b.list;
          while (lists.length && lists.at(-1).id !== id && lists.at(-1).level >= level) lists.pop();
          if (lists.at(-1)?.id !== id) lists.push({ id, level, node: make('L', lists.at(-1)?.body || parent) });
          const item = make('LI', lists.at(-1).node);
          const label = make('Lbl', item);
          const body = make('LBody', item);
          lists.at(-1).body = body;
          claim(body, b);
          if (b.left - b.marker.x0 > 2) claim(label, { x0: b.marker.x0, x1: b.left - 2, y0: b.y0, y1: b.y0 + Math.min(b.lead, b.y1 - b.y0) }, 1);
          continue;
        }
        lists = [];
        if (inCell) claim(parent, b);
        else if (b.heading) {
          // Tingkat judul tidak boleh melompat; ukuran hurufnya hanya petunjuk.
          state.level = Math.min(b.heading, state.level + 1);
          claim(make(`H${state.level}`, parent), b);
        } else claim(make('P', parent), b);
      }
    }
  }
  function addTable(b, parent) {
    const table = make('Table', parent);
    const head = headerOf(b);
    const rows = new Map();
    for (const cell of b.cells) {
      if (!rows.has(cell.r)) rows.set(cell.r, make('TR', table));
      const isHead = head === 'row' ? cell.r === 0 : head === 'column' && cell.c === 0;
      const node = make(isHead ? 'TH' : 'TD', rows.get(cell.r), { cell: true, scope: isHead ? (head === 'row' ? 'Column' : 'Row') : '', rowSpan: cell.rs, colSpan: cell.cs });
      claim(node, cell, 0);
      walk(cell.blocks.filter((x) => x.type !== 'p' || x.list), node, true);
    }
  }
  walk(pg.blocks, root, false);
  for (const b of [...pg.headerBlocks, ...pg.footerBlocks]) claim({ S: 'Artifact', artifact: true }, b);
  return { root, leaves };
}

// ----------------------------------------------------------------------------
// 2. Isi halaman → daftar yang digambar
// ----------------------------------------------------------------------------
const codeOf = (op) => [...op].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);
const codes = (list) => new Set(list.split(' ').map(codeOf));
const TEXT_OPS = codes("Tj TJ ' \"");
const PATH_OPS = codes('S s f F f* B B* b b*');
const PATH_START = codes('m re');
const BARRIERS = codes('BT ET q Q BX EX');
const [DO, SH, BI, N, BMC, BDC, EMC] = ['Do', 'sh', 'BI', 'n', 'BMC', 'BDC', 'EMC'].map(codeOf);

/**
 * Semua yang digambar sebuah stream: [{ start, end, kind, form, barrier }] dan sisa penanda lama yang harus dibuang.
 * `barrier` naik di setiap operator yang tidak boleh ada di tengah satu penanda.
 */
function listInk(data, resources) {
  const inks = [];
  const edits = [];
  const open = [];
  const objects = dictOf(resources?.get('XObject'));
  const properties = dictOf(resources?.get('Properties'));
  let barrier = 0;
  let path = -1;
  scanOperators(data, (code, at) => {
    const from = at.operands < 0 ? at.start : at.operands;
    const ink = (kind, start = from, more = {}) => !open.includes('Artifact') && inks.push({ start, end: at.end, kind, barrier, points: [], box: null, ...more });
    if (PATH_START.has(code)) {
      if (path < 0) path = from;
    } else if (PATH_OPS.has(code)) {
      ink('path', path < 0 ? from : path);
      path = -1;
    } else if (code === N) path = -1;
    else if (TEXT_OPS.has(code)) ink('text');
    else if (code === DO) {
      const object = at.nameStart >= 0 ? objects?.get(data.latin1Slice(at.nameStart, at.nameEnd)) : null;
      const form = isSet(object) && nameOf(object.get('Subtype')) === 'Form';
      ink(form ? 'form' : 'image', from, form ? { object } : {});
    } else if (code === BI) ink('image');
    else if (code === SH) ink('path');
    else if (BARRIERS.has(code)) barrier++;
    else if (code === BMC || code === BDC) {
      barrier++;
      const operands = data.latin1Slice(from, at.start);
      const [, tag = '', list = ''] = /^\/([^\s/<>[\]()]+)\s*(?:\/([^\s/<>[\]()]+))?/.exec(operands) || [];
      open.push(tag);
      // Nomor penanda dari susunan tag yang sudah hilang akan bertabrakan dengan nomor yang baru.
      if (/\/MCID\b/.test(operands)) edits.push({ start: from, end: at.start, text: operands.replace(/\/MCID\s+-?\d+/g, '') });
      else if (list && isSet(dictOf(properties?.get(list))?.get('MCID'))) edits.push({ start: from, end: at.end, text: `/${tag} BMC` });
    } else if (code === EMC) {
      barrier++;
      open.pop();
    }
  });
  return { inks, edits };
}

/** Terapkan perubahan { start, end, text } pada isi stream. */
function rewrite(data, edits) {
  const parts = [];
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (e.start < at) continue;
    parts.push(data.subarray(at, e.start), Buffer.from(e.text, 'latin1'));
    at = e.end;
  }
  return Buffer.concat([...parts, data.subarray(at)]);
}
const wrap = (start, end, open) => [{ start, end: start, text: `${open}\n` }, { start: end, end, text: '\nEMC\n' }];

/** Berapa kali setiap Form XObject digambar di seluruh dokumen; yang dipakai berulang tidak boleh diberi nomor penanda. */
function countForms(doc) {
  const counts = new Map();
  const visit = (data, resources, depth) => {
    const objects = dictOf(resources?.get('XObject'));
    if (!objects || depth > 6) return;
    scanOperators(data, (code, at) => {
      if (code !== DO || at.nameStart < 0) return;
      const form = objects.get(data.latin1Slice(at.nameStart, at.nameEnd));
      if (!isSet(form) || nameOf(form.get('Subtype')) !== 'Form' || !form.isIndirect()) return;
      const id = form.asIndirect();
      counts.set(id, (counts.get(id) || 0) + 1);
      if (counts.get(id) < 3) visit(streamBytes(form), dictOf(form.get('Resources')) || resources, depth + 1);
    });
  };
  core.forEachPageObject(doc, (page) => {
    const resources = dictOf(page.getInheritable('Resources'));
    if (dictOf(resources?.get('XObject'))) visit(pageContent(page), resources, 0);
  });
  return counts;
}
const pageContent = (page) => Buffer.concat(itemsOf(page.get('Contents')).filter((c) => c.isStream()).flatMap((c) => [streamBytes(c), Buffer.from('\n')]));

// ----------------------------------------------------------------------------
// 3. Letak setiap gambar dan huruf
// ----------------------------------------------------------------------------
/**
 * MuPDF tidak memberi tahu operator mana yang sedang digambarnya. Untuk sementara setiap operator dibungkus layer
 * bernama "M<stream>_<nomor>", yang dilaporkannya lewat beginLayer().
 */
function locate(mupdf, doc, pageIndex, streams) {
  const open = [];
  const page = doc.loadPage(pageIndex);
  const [ox, oy] = page.getBounds();
  const inkNow = () => {
    for (let i = open.length - 1; i >= 0; i--) {
      const m = /^M(\d+)_(\d+)$/.exec(open[i]);
      if (m) return streams[m[1]].inks[m[2]];
    }
    return null;
  };
  const grow = (ink, [x0, y0, x1, y1]) => {
    const b = ink.box || (ink.box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    Object.assign(b, { x0: Math.min(b.x0, x0 - ox), y0: Math.min(b.y0, y0 - oy), x1: Math.max(b.x1, x1 - ox), y1: Math.max(b.y1, y1 - oy) });
  };
  const letters = (text, ctm) => {
    const ink = inkNow();
    if (ink) {
      text.walk({
        showGlyph(_font, trm, _glyph, unicode) {
          const m = mupdf.Matrix.concat(trm, ctm);
          const size = Math.hypot(m[2], m[3]) || 1;
          ink.points.push({ x: m[4] + m[0] * 0.25 + m[2] * 0.3 - ox, y: m[5] + m[1] * 0.25 + m[3] * 0.3 - oy, size, blank: unicode > 0 && !String.fromCodePoint(unicode).trim() });
        },
      });
    }
  };
  // Benda pinjaman dilepas saat itu juga; lihat catatan releaseArgs() di mesin PDF → Office.
  const shape = (path, stroke, ctm) => {
    const ink = inkNow();
    if (ink) grow(ink, path.getBounds(stroke, ctm));
    destroyQuietly(path, stroke);
  };
  const picture = (image, ctm) => {
    const ink = inkNow();
    if (ink) grow(ink, mupdf.Rect.transform([0, 0, 1, 1], ctm));
    destroyQuietly(image);
  };
  const drop = (...objects) => destroyQuietly(...objects.filter((o) => typeof o?.destroy === 'function'));
  const device = new mupdf.Device({
    beginLayer: (name) => void open.push(name),
    endLayer: () => void open.pop(),
    fillText: (t, ctm) => { letters(t, ctm); drop(t); },
    strokeText: (t, s, ctm) => { letters(t, ctm); drop(t, s); },
    clipText: (t, ctm) => { letters(t, ctm); drop(t); },
    clipStrokeText: (t, s, ctm) => { letters(t, ctm); drop(t, s); },
    ignoreText: (t, ctm) => { letters(t, ctm); drop(t); },
    fillPath: (p, _evenOdd, ctm) => shape(p, null, ctm),
    strokePath: (p, s, ctm) => shape(p, s, ctm),
    clipPath: (p) => drop(p),
    clipStrokePath: (p, s) => drop(p, s),
    fillImage: (image, ctm) => picture(image, ctm),
    fillImageMask: (image, ctm) => picture(image, ctm),
    clipImageMask: (image) => drop(image),
    fillShade: (shade) => {
      shade.constructor._finalizer?.unregister(shade);
      shade.pointer = 0;
    },
    beginTile: () => 0,
  });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device, page);
  }
}

// ----------------------------------------------------------------------------
// 4. Menghubungkan isi dengan tag
// ----------------------------------------------------------------------------
const areaOf = (l) => (l.x1 - l.x0) * (l.y1 - l.y0);
const gapTo = (l, x, y) => Math.hypot(Math.max(l.x0 - x, 0, x - l.x1), Math.max(l.y0 - y, 0, y - l.y1));
const centerOf = (b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];

/** Bidang terkecil yang memuat sebuah titik; `near` = jarak terjauh bila titiknya sedikit di luar. */
function leafAt(leaves, x, y, fits = () => true, near = 0) {
  let best = null;
  for (const l of leaves) {
    if (!fits(l.node)) continue;
    const gap = gapTo(l, x, y);
    if (gap > near) continue;
    if (!best || gap < best.gap || (gap === best.gap && areaOf(l) < areaOf(best.leaf))) best = { leaf: l, gap };
  }
  return best?.leaf || null;
}

/** Tentukan tag untuk setiap `ink`: simpulnya, 'artifact', atau null untuk spasi yang mengikuti tetangganya. */
function assign(inks, plan) {
  const { leaves, root } = plan;
  const isFigure = (n) => n.S === 'Figure';
  const isText = (n) => n.S !== 'Figure';
  for (const ink of inks) {
    const letters = ink.points.filter((p) => !p.blank);
    if (ink.kind === 'path' || (!letters.length && (ink.kind === 'image' || ink.kind === 'form'))) {
      const leaf = ink.box && leafAt(leaves, ...centerOf(ink.box), isFigure);
      // Hanya gambar vektor yang boleh mengambil garis; garis tepi foto tetap hiasan.
      ink.node = leaf && (ink.kind !== 'path' || leaf.node.box?.vector) ? leaf.node : 'artifact';
      continue;
    }
    if (!letters.length) {
      ink.node = null;
      continue;
    }
    const votes = new Map();
    for (const p of letters) {
      // Tulisan di dalam diagram ikut gambarnya.
      const leaf = leafAt(leaves, p.x, p.y, isText) || leafAt(leaves, p.x, p.y, isFigure) || leafAt(leaves, p.x, p.y, isText, p.size);
      if (leaf) votes.set(leaf.node, (votes.get(leaf.node) || 0) + 1);
    }
    const [winner] = [...votes].sort((a, b) => b[1] - a[1])[0] || [];
    if (winner) ink.node = winner.artifact ? 'artifact' : winner;
    else {
      // Tidak termasuk blok mana pun, misalnya tulisan yang tertumpuk: menjadi paragraf sendiri.
      const node = { S: 'P', kids: [], marks: [] };
      const y = letters[0].y;
      const next = root.kids.findIndex((k) => topOf(k, leaves) > y);
      root.kids.splice(next < 0 ? root.kids.length : next, 0, node);
      const [x, size] = [letters.map((p) => p.x), letters[0].size];
      leaves.push({ node, x0: Math.min(...x) - size, x1: Math.max(...x) + size, y0: y - size * 0.7, y1: y + size * 0.7 });
      ink.node = node;
    }
  }
}
function topOf(node, leaves) {
  const own = leaves.filter((l) => l.node === node).map((l) => l.y0);
  return Math.min(Infinity, ...own, ...node.kids.map((k) => topOf(k, leaves)));
}

/** Beri nomor penanda: operator berurutan dengan tag yang sama menjadi satu penanda. */
function mark(stream, taggedPages) {
  const edits = [...stream.edits];
  let run = null;
  let before = 'artifact';
  const flush = () => {
    if (!run) return;
    if (run.node === 'artifact') edits.push(...wrap(run.start, run.end, '/Artifact BMC'));
    else {
      const mcid = stream.marks.length;
      stream.marks.push(run.node);
      const points = run.inks.flatMap((i) => i.points);
      const [box] = run.inks.map((i) => i.box).filter(Boolean);
      const first = points.find((p) => !p.blank) || points[0] || (box ? { x: box.x0, y: box.y0, size: 10 } : { x: 0, y: 0, size: 10 });
      run.node.marks.push({ mcid, stream, at: first });
      edits.push(...wrap(run.start, run.end, `/${run.node.S} <</MCID ${mcid}>> BDC`));
    }
    run = null;
  };
  for (const ink of stream.inks) {
    if (ink.inner) {
      flush();
      continue;
    }
    const node = ink.node || before;
    if (run && (run.node !== node || run.barrier !== ink.barrier)) flush();
    if (!run) run = { node, barrier: ink.barrier, start: ink.start, inks: [] };
    run.end = ink.end;
    run.inks.push(ink);
    before = node;
  }
  flush();
  return rewrite(stream.data, edits);
}

// ----------------------------------------------------------------------------
// 5. Tautan, kolom isian, dan komentar
// ----------------------------------------------------------------------------
function planAnnotations(mupdf, doc, pageIndex, plan) {
  const page = doc.loadPage(pageIndex);
  try {
    const toView = page.getTransform();
    const [ox, oy] = page.getBounds();
    for (const ref of itemsOf(doc.findPage(pageIndex).get('Annots'))) {
      const annot = dictOf(ref);
      const subtype = nameOf(annot?.get('Subtype'));
      const rect = itemsOf(annot?.get('Rect')).map((v) => (v.isNumber() ? v.asNumber() : NaN));
      if (!annot || !ref.isIndirect() || subtype === 'Popup' || rect.length !== 4 || rect.some(Number.isNaN)) continue;
      const [x0, y0, x1, y1] = mupdf.Rect.transform([Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])], toView);
      const box = { x0: x0 - ox, y0: y0 - oy, x1: x1 - ox, y1: y1 - oy };
      const node = { S: { Link: 'Link', Widget: 'Form' }[subtype] || 'Annot', kids: [], marks: [], annot: ref, at: { x: box.x0, y: (box.y0 + box.y1) / 2, size: 8 } };
      const host = leafAt(plan.leaves, ...centerOf(box), (n) => !n.artifact && n.S !== 'Figure' && n.S !== 'Link');
      if (host) host.node.kids.push(node);
      else {
        const next = plan.root.kids.findIndex((k) => topOf(k, plan.leaves) > box.y0);
        plan.root.kids.splice(next < 0 ? plan.root.kids.length : next, 0, node);
      }
      if (subtype === 'Link') plan.leaves.push({ node, ...box });
    }
  } finally {
    destroyQuietly(page);
  }
}

// ----------------------------------------------------------------------------
// 6. Menulis susunan tag
// ----------------------------------------------------------------------------
const isUsed = (node) => node.marks?.length > 0 || Boolean(node.annot) || node.kids.some(isUsed);
const placeOf = (node) => [node.at, ...node.marks.map((m) => m.at), ...node.kids.map(placeOf)].filter(Boolean).sort((a, b) => a.y - b.y || a.x - b.x)[0];

/** Isi sebuah tag menurut urutan baca: baris demi baris, dari kiri ke kanan. */
function inOrder(node) {
  const items = [...node.marks.map((m) => ({ mark: m, at: m.at })), ...node.kids.filter((k) => isUsed(k) || k.cell).map((k) => ({ kid: k, at: placeOf(k) }))];
  if (!node.marks.length || items.some((i) => !i.at)) return items;
  const lines = [];
  for (const item of [...items].sort((a, b) => a.at.y - b.at.y)) {
    const line = lines.at(-1);
    if (line && item.at.y - line[0].at.y < Math.max(item.at.size, line[0].at.size) * 0.6) line.push(item);
    else lines.push([item]);
  }
  return lines.flatMap((line) => line.sort((a, b) => a.at.x - b.at.x));
}

class TreeWriter {
  constructor(mupdf, doc) {
    Object.assign(this, { mupdf, doc, parents: [], counts: {} });
    this.root = doc.addObject({ Type: 'StructTreeRoot' });
    this.document = doc.addObject({ Type: 'StructElem', S: 'Document', P: this.root });
    this.document.put('K', doc.newArray());
  }

  /** Nomor di ParentTree untuk sebuah stream atau anotasi. */
  register(value) {
    this.parents.push(value);
    return this.parents.length - 1;
  }

  addPage(pageIndex, plan, streams) {
    const { doc } = this;
    const pageRef = doc.findPage(pageIndex);
    const refs = new Map();
    const write = (node, parent) => {
      const elem = doc.addObject({ Type: 'StructElem', S: node.S, P: parent, Pg: pageRef });
      refs.set(node, elem);
      this.counts[node.S] = (this.counts[node.S] || 0) + 1;
      if (node.alt) elem.put('Alt', doc.newString(node.alt.slice(0, 1000)));
      if (node.S === 'Figure') elem.put('A', this.figureAttributes(pageIndex, node.box));
      if (node.cell) {
        const spans = { ...(node.rowSpan > 1 ? { RowSpan: node.rowSpan } : {}), ...(node.colSpan > 1 ? { ColSpan: node.colSpan } : {}), ...(node.scope ? { Scope: node.scope } : {}) };
        if (Object.keys(spans).length) elem.put('A', { O: 'Table', ...spans });
      }
      const kids = doc.newArray();
      for (const { mark: m, kid } of inOrder(node)) {
        if (kid) kids.push(write(kid, elem));
        else if (m.stream.form) kids.push({ Type: 'MCR', Pg: pageRef, Stm: m.stream.form, MCID: m.mcid });
        else kids.push(m.mcid);
      }
      if (node.annot) {
        kids.push({ Type: 'OBJR', Pg: pageRef, Obj: node.annot });
        node.annot.resolve().put('StructParent', this.register(elem));
      }
      elem.put('K', kids);
      return elem;
    };
    const kids = this.document.get('K');
    for (const node of plan.root.kids.filter(isUsed)) kids.push(write(node, this.document));
    for (const stream of streams) {
      if (!stream.marks.length) continue;
      const list = doc.newArray();
      for (const node of stream.marks) list.push(refs.get(node));
      (stream.form || pageRef).put('StructParents', this.register(doc.addObject(list)));
    }
    pageRef.put('Tabs', 'S');
  }

  figureAttributes(pageIndex, box) {
    const page = this.doc.loadPage(pageIndex);
    const [ox, oy] = page.getBounds();
    const rect = this.mupdf.Rect.transform([box.x0 + ox, box.y0 + oy, box.x1 + ox, box.y1 + oy], this.mupdf.Matrix.invert(page.getTransform()));
    destroyQuietly(page);
    return { O: 'Layout', Placement: 'Block', BBox: rect.map((v) => Math.round(v * 100) / 100) };
  }

  finish() {
    const { doc, root } = this;
    const nums = doc.newArray();
    this.parents.forEach((value, key) => {
      nums.push(key);
      nums.push(value);
    });
    root.put('K', this.document);
    root.put('ParentTree', doc.addObject({ Nums: nums }));
    root.put('ParentTreeNextKey', this.parents.length);
    const catalog = core.getCatalog(doc);
    catalog.put('StructTreeRoot', root);
    markTagged(catalog);
  }
}
function markTagged(catalog) {
  const info = dictOf(catalog.get('MarkInfo'));
  if (info) info.put('Marked', true);
  else catalog.put('MarkInfo', { Marked: true });
}

// ----------------------------------------------------------------------------
// 7. Alur utama
// ----------------------------------------------------------------------------
/** Rupa dan teks sebuah halaman, untuk memastikan penandaan tidak mengubahnya. */
function fingerprint(mupdf, doc, pageIndex) {
  const page = doc.loadPage(pageIndex);
  const scale = core.boundedScale(page, 0.75, 10e6);
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
  const stext = page.toStructuredText();
  const out = { pixels: Buffer.from(pixmap.getPixels()), text: stext.asText() };
  destroyQuietly(stext, pixmap, page);
  return out;
}

/** Isi halaman dan isi setiap Form XObject yang hanya dipakai di sini: [{ data, resources, form, inks, edits, marks }]. */
function readStreams(page, counts) {
  const streams = [];
  const add = (data, resources, form, depth) => {
    const stream = { data, form, marks: [], ...listInk(data, resources) };
    streams.push(stream);
    for (const ink of stream.inks) {
      if (ink.kind !== 'form' || depth > 4 || !ink.object.isIndirect() || counts.get(ink.object.asIndirect()) !== 1) continue;
      ink.inner = true; // isinya ditandai sendiri, jadi operator Do-nya tidak ikut dibungkus
      add(streamBytes(ink.object), dictOf(ink.object.get('Resources')) || resources, ink.object, depth + 1);
    }
  };
  add(pageContent(page), dictOf(page.getInheritable('Resources')), null, 0);
  return streams;
}

/**
 * Beri tag pada dokumen yang terbuka. `source` = { filePath, password } untuk penganalisis tata letaknya.
 * @returns {{ counts: { H1, P, Table, Figure, … }, skipped: [indeks halaman yang gagal ditandai] }}
 */
async function tagDocument(mupdf, doc, source, onProgress) {
  const total = doc.countPages();
  const layout = await analyzeDocument(source, (p) => onProgress?.({ ...p, message: p.stage === 'read' ? p.message : 'Menyusun tag' }), { running: true });
  if (layout.scannedPages.length === total) throw new TagError('NO_TEXT', 'Dokumen ini hasil scan dan belum punya teks. Kenali teksnya dulu dengan OCR, lalu tandai hasilnya.');
  const counts = countForms(doc);
  const writer = new TreeWriter(mupdf, doc);
  const state = { level: 0 };
  const skipped = [];
  for (const pg of layout.pages) {
    const pageIndex = pg.index;
    onProgress?.({ current: pageIndex, total, stage: 'tag', message: `Menandai halaman ${pageIndex + 1}` });
    await new Promise(setImmediate);
    const page = doc.findPage(pageIndex);
    const original = page.get('Contents');
    const before = fingerprint(mupdf, doc, pageIndex);
    const plan = planPage(pg, state);
    const streams = readStreams(page, counts);
    const put = (contents) => {
      page.put('Contents', contents.page);
      streams.forEach((s, i) => s.form && s.form.writeStream(contents.forms[i]));
    };
    const write = (make) => {
      const bytes = streams.map(make);
      put({ page: doc.addStream(bytes[0], {}), forms: bytes });
    };
    try {
      planAnnotations(mupdf, doc, pageIndex, plan);
      write((s, n) => rewrite(s.data, s.inks.flatMap((ink, i) => (ink.inner ? [] : wrap(ink.start, ink.end, `/Layer <</Title(M${n}_${i})>> BDC`)))));
      locate(mupdf, doc, pageIndex, streams);
      assign(streams.flatMap((s) => s.inks.filter((i) => !i.inner)), plan);
      write((s) => mark(s));
      const after = fingerprint(mupdf, doc, pageIndex);
      if (after.text !== before.text || !after.pixels.equals(before.pixels)) throw new Error('rupa halaman berubah');
      writer.addPage(pageIndex, plan, streams);
    } catch {
      put({ page: original, forms: streams.map((s) => s.data) });
      skipped.push(pageIndex);
    }
  }
  if (skipped.length === total) throw new TagError('NO_TAGS', 'Susunan dokumen ini tidak bisa dikenali, jadi tidak ada yang ditandai.');
  writer.finish();
  return { counts: writer.counts, skipped };
}

module.exports = { tagDocument, markTagged, TagError };
