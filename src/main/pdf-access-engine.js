// ============================================================================
// Aksesibilitas: apakah dokumen bisa dipakai lewat pembaca layar dan papan ketik.
//
// Aturannya mengikuti "Full Check" Acrobat. Dua hal yang di sana harus dinilai sendiri juga dihitung di sini:
// kontras warna teks, dan bahasa yang tidak cocok dengan isinya.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const { scanOperators } = require('./pdf-stamp-engine');
const { tagDocument, markTagged, TagError } = require('./pdf-autotag');

const { destroyQuietly } = core;
const MAX_FIGURES = 60; // gambar yang ditampilkan untuk diberi teks pengganti
/** Pesan yang sudah ditulis untuk pengguna diteruskan; pesan teknis diganti kalimat yang bisa dimengerti. */
function explain(err, fallback) {
  if (err instanceof core.PdfOpenError || err instanceof TagError || core.isOutOfMemory(err)) return core.failure(err, fallback);
  core.reportError('pdf-access-engine', err);
  return { ok: false, code: 'FAILED', error: fallback };
}
const isSet = (o) => Boolean(o) && !o.isNull();
const nameOf = (o) => (isSet(o) && o.isName() ? o.asName() : '');
const textOf = (o) => (isSet(o) && o.isString() ? o.asString().trim() : '');
function dictOf(o) {
  const r = isSet(o) ? o.resolve() : null;
  return r && r.isDictionary() ? r : null;
}
/** Larik, atau satu benda yang diperlakukan sebagai larik berisi satu. */
function itemsOf(o) {
  if (!isSet(o)) return [];
  const r = o.resolve();
  return r.isArray() ? Array.from({ length: r.length }, (_, i) => r.get(i)).filter(isSet) : [o];
}

// ----------------------------------------------------------------------------
// Susunan tag
// ----------------------------------------------------------------------------
const ILLUSTRATIONS = new Set(['Figure', 'Formula']);
const CELLS = new Set(['TH', 'TD']);
const ROW_PARENTS = new Set(['Table', 'THead', 'TBody', 'TFoot']);

/** Semua tag menurut urutan baca: [{ id, type, parent, kids, marks, page, alt, actual, obj }], atau null bila tidak bertag. */
function readTags(doc) {
  const root = dictOf(core.getCatalog(doc).get('StructTreeRoot'));
  if (!root || !isSet(root.get('K'))) return null;
  const roles = dictOf(root.get('RoleMap'));
  const standard = (raw) => {
    let name = raw;
    for (let i = 0; i < 10; i++) {
      const next = nameOf(roles?.get(name));
      if (!next || next === name) break;
      name = next;
    }
    return name;
  };
  const pageOf = new Map();
  core.forEachPageObject(doc, (_page, i) => {
    const ref = doc.findPage(i);
    if (ref.isIndirect()) pageOf.set(ref.asIndirect(), i);
  });
  const nodes = [];
  const seen = new Set();
  const visit = (ref, parent, inherited, depth) => {
    if (depth > 300 || nodes.length > 400000) return;
    if (ref.isNumber()) {
      if (parent) parent.marks++;
      return;
    }
    const obj = dictOf(ref);
    if (!obj) return;
    const own = obj.get('Pg');
    const page = isSet(own) && own.isIndirect() ? pageOf.get(own.asIndirect()) : inherited;
    if (['MCR', 'OBJR'].includes(nameOf(obj.get('Type')))) {
      if (!parent) return;
      parent.marks++;
      parent.page ??= page;
      return;
    }
    const id = ref.isIndirect() ? ref.asIndirect() : 0;
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    const node = { id, type: standard(nameOf(obj.get('S'))), parent, kids: [], marks: 0, page, alt: textOf(obj.get('Alt')), actual: textOf(obj.get('ActualText')), obj };
    nodes.push(node);
    parent?.kids.push(node);
    for (const kid of itemsOf(obj.get('K'))) visit(kid, node, page, depth + 1);
  };
  for (const kid of itemsOf(root.get('K'))) visit(kid, null, undefined, 0);
  return nodes;
}

const hasContent = (node) => node.marks > 0 || node.kids.some(hasContent);
const pageOfNode = (node) => node.page ?? node.kids.map(pageOfNode).find((p) => p !== undefined);
const pagesOf = (nodes) => [...new Set(nodes.map(pageOfNode).filter((p) => p !== undefined))].sort((a, b) => a - b);
function inside(node, ancestor) {
  for (let p = node.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

/** Nilai atribut sebuah tag, mis. ColSpan; kamusnya bisa satu, banyak, atau diselingi nomor revisi. */
function attribute(node, key) {
  for (const item of itemsOf(node.obj.get('A'))) {
    const value = dictOf(item)?.get(key);
    if (isSet(value)) return value;
  }
  return null;
}
const spanOf = (cell, key) => {
  const value = attribute(cell, key);
  return value?.isNumber() ? Math.max(1, Math.min(1000, value.asNumber())) : 1;
};

/** Jumlah kolom tiap baris, dengan sel yang melebar ke samping dan ke bawah ikut dihitung. */
function rowWidths(table) {
  const rows = [];
  const collect = (node) => node.kids.forEach((kid) => (kid.type === 'TR' ? rows.push(kid) : ROW_PARENTS.has(kid.type) && kid.type !== 'Table' && collect(kid)));
  collect(table);
  let hanging = []; // [sisa baris, lebar] sel dari baris sebelumnya
  return rows.map((row) => {
    let width = hanging.reduce((sum, [, w]) => sum + w, 0);
    hanging = hanging.map(([left, w]) => [left - 1, w]).filter(([left]) => left > 0);
    for (const cell of row.kids.filter((k) => CELLS.has(k.type))) {
      const w = spanOf(cell, 'ColSpan');
      width += w;
      const down = spanOf(cell, 'RowSpan');
      if (down > 1) hanging.push([down - 1, w]);
    }
    return width;
  });
}

// ----------------------------------------------------------------------------
// Isi halaman tanpa tag
// ----------------------------------------------------------------------------
const codeOf = (op) => [...op].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);
const [BMC, BDC, EMC, DO] = ['BMC', 'BDC', 'EMC', 'Do'].map(codeOf);
const PAINTS = new Set(['Tj', 'TJ', "'", '"', 'Do', 'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'BI'].map(codeOf));

function streamBytes(stream) {
  try {
    const buffer = stream.readStream();
    const bytes = Buffer.from(buffer.asUint8Array());
    destroyQuietly(buffer);
    return bytes;
  } catch {
    return Buffer.alloc(0);
  }
}

/** Apakah ada yang digambar di luar tag maupun di luar Artifact (hiasan yang memang boleh dilewati)? */
function hasUntaggedInk(data, resources, depth = 0) {
  const open = [];
  let found = false;
  const properties = dictOf(resources?.get('Properties'));
  const forms = dictOf(resources?.get('XObject'));
  scanOperators(data, (code, at) => {
    if (found) return;
    if (code === BMC || code === BDC) {
      const operands = data.latin1Slice(at.operands < 0 ? at.start : at.operands, at.start);
      const [, tag = '', list = ''] = /^\/([^\s/<>[\]()]+)\s*(?:\/([^\s/<>[\]()]+))?/.exec(operands) || [];
      open.push(tag === 'Artifact' || /\/MCID\b/.test(operands) || Boolean(list && isSet(dictOf(properties?.get(list))?.get('MCID'))));
    } else if (code === EMC) open.pop();
    else if (PAINTS.has(code) && !open.some(Boolean)) {
      const form = code === DO && at.nameStart >= 0 ? forms?.get(data.latin1Slice(at.nameStart, at.nameEnd)) : null;
      if (!isSet(form) || nameOf(form.get('Subtype')) !== 'Form') found = true;
      else if (isSet(form.get('StructParent')) || isSet(form.get('StructParents'))) return;
      else found = depth < 8 && hasUntaggedInk(streamBytes(form), dictOf(form.get('Resources')) || resources, depth + 1);
    }
  });
  return found;
}
function pageContent(page) {
  return Buffer.concat(itemsOf(page.get('Contents')).filter((c) => c.isStream()).flatMap((c) => [streamBytes(c), Buffer.from('\n')]));
}

// ----------------------------------------------------------------------------
// Kontras, huruf, dan bahasa
// ----------------------------------------------------------------------------
const luminance = (rgb) => rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Baca teks satu halaman: tulisan sewarna di satu baris menjadi satu potongan { text, size, bold, color, box }. */
function readPageText(stext) {
  const runs = [];
  let run = null;
  let chars = 0;
  let unknown = 0;
  stext.walk({
    beginLine() {
      run = null;
    },
    onChar(c, _origin, font, size, quad, color) {
      if (!c.trim()) {
        if (run) run.text += ' ';
        return;
      }
      chars++;
      const code = c.codePointAt(0);
      if (code === 0xfffd || (code >= 0xe000 && code <= 0xf8ff)) unknown++;
      const tint = color.join();
      if (!run || run.tint !== tint || Math.abs(run.size - size) > 0.5) {
        run = { text: '', size, bold: font.isBold() || /bold|black|heavy/i.test(font.getName()), color, tint, box: [Infinity, Infinity, -Infinity, -Infinity] };
        runs.push(run);
      }
      run.text += c;
      for (let i = 0; i < 8; i += 2) {
        run.box[0] = Math.min(run.box[0], quad[i]);
        run.box[1] = Math.min(run.box[1], quad[i + 1]);
        run.box[2] = Math.max(run.box[2], quad[i]);
        run.box[3] = Math.max(run.box[3], quad[i + 1]);
      }
    },
  });
  return { runs, chars, unknown };
}

/** Usulan judul: tulisan terbesar di halaman, bila memang menonjol dibanding tulisan lainnya. */
function suggestTitle(runs) {
  const words = runs.filter((r) => /\p{L}{2}/u.test(r.text));
  const size = Math.max(0, ...words.map((r) => r.size));
  const body = words.filter((r) => r.size < size / 1.12);
  if (!body.length) return '';
  const first = words.findIndex((r) => r.size >= size - 0.5);
  const lines = [];
  for (let i = first; i < words.length && words[i].size >= size - 0.5 && lines.length < 3; i++) lines.push(words[i].text.trim());
  const title = lines.join(' ').replace(/\s+/g, ' ').trim();
  return title.length <= 150 ? title : '';
}

/** Potongan teks yang warnanya terlalu dekat dengan latarnya menurut batas WCAG: 4,5 : 1, atau 3 : 1 untuk huruf besar. */
function faintRuns(mupdf, page, runs) {
  const wanted = runs.filter((r) => r.text.replace(/[^\p{L}\p{N}]/gu, '').length >= 2);
  if (!wanted.length) return [];
  const scale = core.boundedScale(page, 1.5);
  const pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
  const [width, height, stride, left, top] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride(), pixmap.getX(), pixmap.getY()];
  const pixels = Buffer.from(pixmap.getPixels());
  destroyQuietly(pixmap);
  return wanted.filter((r) => {
    const x0 = Math.max(0, Math.floor(r.box[0] * scale) - left - 1);
    const y0 = Math.max(0, Math.floor(r.box[1] * scale) - top - 1);
    const x1 = Math.min(width, Math.ceil(r.box[2] * scale) - left + 1);
    const y1 = Math.min(height, Math.ceil(r.box[3] * scale) - top + 1);
    const bins = new Map();
    let total = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const at = y * stride + x * 3;
        const key = ((pixels[at] >> 4) << 8) | ((pixels[at + 1] >> 4) << 4) | (pixels[at + 2] >> 4);
        const bin = bins.get(key) || [0, 0, 0, 0];
        bin[0]++;
        for (let c = 0; c < 3; c++) bin[c + 1] += pixels[at + c];
        bins.set(key, bin);
        total++;
      }
    }
    if (!total) return false;
    const shades = [...bins.values()]
      .sort((a, b) => b[0] - a[0])
      .slice(0, 2)
      .map(([n, ...sum]) => ({ share: n / total, color: sum.map((v) => v / n / 255) }));
    // Huruf tebal yang besar bisa menutupi lebih dari separuh kotaknya; latarnya berarti warna terbanyak kedua.
    const ink = contrast(shades[0].color, r.color) < 1.3 && shades[1]?.share > 0.12;
    const behind = ink ? shades[1] : shades[0];
    if (!ink && behind.share < 0.45) return false; // latar bergambar: tidak bisa dinilai dari satu warna
    return contrast(behind.color, r.color) < (r.size >= 18 || (r.size >= 14 && r.bold) ? 2.95 : 4.45);
  });
}

const COMMON_WORDS = {
  id: new Set('yang dan di dengan untuk pada adalah ini itu dari dalam tidak akan oleh atau sebagai telah dapat juga kepada'.split(' ')),
  en: new Set('the and of to in is for with on that by are this be from or as at your have'.split(' ')),
};
const LANGUAGE_NAMES = { id: 'Indonesia', en: 'Inggris', ms: 'Melayu', jv: 'Jawa', ar: 'Arab', nl: 'Belanda', de: 'Jerman', fr: 'Prancis', ja: 'Jepang', zh: 'Tionghoa' };
const languageName = (tag) => LANGUAGE_NAMES[tag.toLowerCase().split('-')[0]] || tag;

/** Bahasa isi dokumen bila jelas Indonesia atau Inggris; selain itu kosong. */
function guessLanguage(text) {
  const hits = { id: 0, en: 0 };
  for (const word of text.toLowerCase().match(/\p{L}+/gu) || []) for (const key of ['id', 'en']) if (COMMON_WORDS[key].has(word)) hits[key]++;
  const [best, other] = hits.id >= hits.en ? ['id', 'en'] : ['en', 'id'];
  return hits[best] >= 5 && hits[best] > hits[other] * 3 ? best : '';
}

// ----------------------------------------------------------------------------
// Gambar yang perlu teks pengganti
// ----------------------------------------------------------------------------
const FILE_NAME = /^\S*[\\/]|\.(png|jpe?g|gif|bmp|tiff?|webp|emf|wmf|svg)$/i;
const altProblem = (node) => (node.alt || node.actual ? (FILE_NAME.test(node.alt) ? 'file' : '') : 'missing');

/** Letak gambar di halaman tampilan: dari kotak yang ditulis pembuatnya, atau dari urutan gambar bila jumlahnya cocok. */
function locateFigures(mupdf, page, figures) {
  const toView = page.getTransform();
  const boxes = figures.map((node) => {
    const box = itemsOf(attribute(node, 'BBox'));
    return box.length === 4 && box.every((v) => v.isNumber()) ? mupdf.Rect.transform(box.map((v) => v.asNumber()), toView) : null;
  });
  if (boxes.every(Boolean)) return boxes;
  const images = [];
  const stext = page.toStructuredText('preserve-images');
  stext.walk({ onImageBlock: (bbox) => images.push(bbox) });
  destroyQuietly(stext);
  return images.length === figures.length ? images : boxes;
}

function describeFigures(mupdf, doc, figures) {
  const byPage = new Map();
  for (const node of figures.slice(0, MAX_FIGURES)) {
    const page = pageOfNode(node);
    if (page !== undefined && node.id) byPage.set(page, [...(byPage.get(page) || []), node]);
  }
  const out = [];
  for (const [pageIndex, nodes] of [...byPage].sort(([a], [b]) => a - b)) {
    const page = doc.loadPage(pageIndex);
    try {
      const [px0, py0, px1, py1] = page.getBounds();
      locateFigures(mupdf, page, nodes).forEach((box, i) => {
        // Tanpa letak yang jelas, seluruh halaman yang diperlihatkan.
        const area = box ? [Math.max(px0, box[0] - 2), Math.max(py0, box[1] - 2), Math.min(px1, box[2] + 2), Math.min(py1, box[3] + 2)] : [px0, py0, px1, py1];
        const visible = area[2] - area[0] >= 1 && area[3] - area[1] >= 1;
        out.push({ id: nodes[i].id, pageIndex, alt: nodes[i].alt || nodes[i].actual, problem: altProblem(nodes[i]), whole: !box, previewDataUrl: visible ? preview(mupdf, page, area) : null });
      });
    } finally {
      destroyQuietly(page);
    }
  }
  return out;
}

function preview(mupdf, page, area) {
  const scale = Math.min(4, 260 / Math.max(area[2] - area[0], area[3] - area[1]));
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, area.map((v) => Math.round(v * scale)), false);
  pixmap.clear(255);
  const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
  try {
    core.drawPage(mupdf, page, device, mupdf.Matrix.identity);
    device.close();
    return `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
  } catch {
    return null;
  } finally {
    destroyQuietly(device, pixmap);
  }
}

// ----------------------------------------------------------------------------
// Pemeriksaan
// ----------------------------------------------------------------------------
const NOT_TAGGED = 'Baru bisa diperiksa setelah dokumennya bertag.';
const GROUPS = ['Dokumen', 'Isi halaman', 'Gambar', 'Tabel, daftar, dan judul'];

async function inspectPages(mupdf, doc, tagged, onProgress) {
  const total = doc.countPages();
  const found = { scans: [], unknown: [], faint: [], faintSample: '', untagged: [], looseAnnots: [], tabs: [], fields: new Map(), fieldCount: 0, text: '', withText: 0, titleIdea: '' };
  for (let i = 0; i < total; i++) {
    onProgress?.({ current: i, total, stage: 'check', message: `Memeriksa halaman ${i + 1}` });
    await new Promise(setImmediate);
    const page = doc.loadPage(i);
    const stext = page.toStructuredText('preserve-whitespace,preserve-images');
    try {
      const { runs, chars, unknown } = readPageText(stext);
      const [x0, y0, x1, y1] = page.getBounds();
      let covered = 0;
      stext.walk({ onImageBlock: (b) => void (covered += Math.max(0, Math.min(b[2], x1) - Math.max(b[0], x0)) * Math.max(0, Math.min(b[3], y1) - Math.max(b[1], y0))) });
      if (chars) {
        if (!found.withText) found.titleIdea = suggestTitle(runs);
        found.withText++;
        if (found.text.length < 60000) found.text += `${runs.map((r) => r.text).join(' ')} `;
      } else if (covered > 0.4 * (x1 - x0) * (y1 - y0)) found.scans.push(i);
      if (unknown > 2 && unknown > chars * 0.1) found.unknown.push(i);
      const faint = faintRuns(mupdf, page, runs);
      if (faint.length) {
        found.faint.push(i);
        found.faintSample ||= faint[0].text.trim().slice(0, 60);
      }
    } finally {
      destroyQuietly(stext, page);
    }
    const obj = doc.findPage(i);
    const annots = itemsOf(obj.get('Annots'))
      .map(dictOf)
      .filter((a) => a && nameOf(a.get('Subtype')) !== 'Popup' && !(isSet(a.get('F')) && a.get('F').asNumber() & 2));
    for (const a of annots.filter((x) => nameOf(x.get('Subtype')) === 'Widget')) {
      found.fieldCount++;
      const name = [textOf(dictOf(a.get('Parent'))?.get('T')), textOf(a.get('T'))].filter(Boolean).join('.') || 'tanpa nama';
      if (!textOf(a.getInheritable('TU')) && !found.fields.has(name)) found.fields.set(name, i);
    }
    if (!tagged) continue;
    if (annots.some((a) => !isSet(a.get('StructParent')))) found.looseAnnots.push(i);
    if (annots.length && nameOf(obj.get('Tabs')) !== 'S') found.tabs.push(i);
    if (hasUntaggedInk(pageContent(obj), dictOf(obj.getInheritable('Resources')))) found.untagged.push(i);
  }
  return found;
}

/**
 * Periksa aksesibilitas sebuah PDF.
 * @returns {{ ok, filePath, fileName, fileSize, pageCount, hasSignatures, tagged, canTag, title, suggestedTitle, language, guessedLanguage,
 *   checks: [{ id, group, title, state: 'pass'|'fail'|'manual'|'skip', detail, pages?: [0-based], names?, fix? }],
 *   figures: [{ id, pageIndex, alt, problem: ''|'missing'|'file', whole, previewDataUrl }], figureCount, summary: { pass, fail, manual, skip } }}
 *   `fix`: alat yang bisa memperbaikinya; 'here' = fixAccessibility()
 */
async function checkAccessibility({ filePath, password = '' } = {}, onProgress) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const catalog = core.getCatalog(doc);
    const pageCount = doc.countPages();
    const tags = String(catalog.get('MarkInfo', 'Marked')) === 'true' ? readTags(doc) : null;
    const tagged = Boolean(tags?.length);
    const nodes = tags || [];
    const seen = await inspectPages(mupdf, doc, tagged, onProgress);

    const checks = [];
    const add = (group, id, title, state, detail = '', more = {}) => checks.push({ id, group: GROUPS[group], title, state, detail, ...more });
    const judge = (group, id, title, bad, detail, more) => (bad ? add(group, id, title, 'fail', detail, more) : add(group, id, title, 'pass'));
    /** Aturan yang hanya berlaku bila dokumen bertag. `none` = sebab aturan ini tidak perlu dinilai. */
    const tagRule = (group, id, title, bad, detail, more, none = '') => (!tagged || none ? add(group, id, title, 'skip', tagged ? none : NOT_TAGGED) : judge(group, id, title, bad, detail, more));
    const join = (...parts) => `${parts.filter(Boolean).join(', dan ')}.`;

    // Dokumen
    judge(0, 'permission', 'Pembaca layar diizinkan', core.isEncrypted(doc) && !doc.hasPermission('accessibility'), 'Pengaturan keamanannya melarang pembaca layar mengambil teks.', { fix: 'protect' });
    judge(0, 'text', 'Isinya teks, bukan hanya gambar', seen.scans.length, `${seen.scans.length} halaman hanya berisi gambar hasil scan, jadi tidak ada yang bisa dibacakan.`, { pages: seen.scans, fix: 'ocr' });
    judge(0, 'tagged', 'Dokumen bertag', !tagged, seen.withText ? 'Tanpa tag, pembaca layar hanya menebak urutan baca, judul, dan tabelnya.' : 'Kenali teksnya dulu, lalu hasilnya bisa ditandai di sini.', seen.withText ? { fix: 'here' } : {});
    const language = textOf(catalog.get('Lang')).replace(/^\((.*)\)$/, '$1');
    const guessedLanguage = guessLanguage(seen.text);
    const wrongLanguage = guessedLanguage && /^(id|en)\b/i.test(language) && !language.toLowerCase().startsWith(guessedLanguage);
    if (language && !wrongLanguage) add(0, 'language', 'Bahasa dokumen benar', 'pass', `Bahasa ${languageName(language)}`);
    else add(0, 'language', 'Bahasa dokumen benar', 'fail', language ? `Tertulis bahasa ${languageName(language)}, padahal isinya tampaknya bahasa ${languageName(guessedLanguage)}. Pembaca layar akan memakai pelafalan yang salah.` : 'Bahasanya belum ditentukan, jadi pembaca layar bisa memakai pelafalan yang salah.', { fix: 'here' });
    const title = (doc.getMetaData('info:Title') || '').trim();
    const shown = String(catalog.get('ViewerPreferences', 'DisplayDocTitle')) === 'true';
    if (title && shown) add(0, 'title', 'Judul dokumen tampil di jendela', 'pass', title);
    else add(0, 'title', 'Judul dokumen tampil di jendela', 'fail', title ? `Judulnya "${title}", tetapi yang ditampilkan nama filenya.` : 'Dokumen belum punya judul.', { fix: 'here' });
    if (pageCount <= 20) add(0, 'bookmarks', 'Dokumen panjang punya daftar isi', 'skip', 'Baru diperlukan di atas 20 halaman.');
    else judge(0, 'bookmarks', 'Dokumen panjang punya daftar isi', !core.readOutline(doc).length, `${pageCount} halaman tanpa daftar isi sulit dijelajahi tanpa melihat layar.`, { fix: 'bookmarks' });

    // Isi halaman
    if (seen.withText) {
      judge(1, 'contrast', 'Warna teks cukup kontras', seen.faint.length, `Sebagian teks terlalu samar terhadap latarnya, misalnya "${seen.faintSample}".`, { pages: seen.faint, fix: 'editor' });
      judge(1, 'encoding', 'Semua huruf dikenali', seen.unknown.length, 'Huruf di sebagian halaman tidak punya padanan teks, jadi terbaca sebagai simbol acak.', { pages: seen.unknown, fix: 'ocr' });
    }
    tagRule(1, 'content', 'Semua isi ikut ditandai', seen.untagged.length, 'Ada tulisan atau gambar tanpa tag. Pembaca layar melewatinya.', { pages: seen.untagged });
    tagRule(1, 'annotations', 'Tautan, komentar, dan kolom isian ikut ditandai', seen.looseAnnots.length, 'Sebagian tidak terhubung ke susunan dokumen, jadi tidak disebutkan pada tempatnya.', { pages: seen.looseAnnots });
    tagRule(1, 'tabs', 'Tombol Tab mengikuti susunan dokumen', seen.tabs.length, 'Menekan Tab bisa melompat ke tautan atau kolom yang bukan berikutnya.', { pages: seen.tabs, fix: 'here' });
    if (seen.fieldCount) judge(1, 'fields', 'Kolom isian punya keterangan', seen.fields.size, `${seen.fields.size} kolom tanpa keterangan. Pembaca layar hanya menyebut nama teknisnya.`, { pages: [...new Set(seen.fields.values())], names: [...seen.fields.keys()].slice(0, 50), fix: 'forms' });
    if (seen.withText) add(1, 'order', 'Urutan bacanya masuk akal', 'manual', 'Dengarkan sendiri lewat Baca Nyaring di Pembaca PDF.', { fix: 'listen' });

    // Gambar
    const figures = nodes.filter((n) => ILLUSTRATIONS.has(n.type) && hasContent(n));
    const poor = figures.filter(altProblem);
    const missing = poor.filter((n) => altProblem(n) === 'missing').length;
    tagRule(2, 'alt', 'Gambar punya teks pengganti', poor.length, join(missing && `${missing} gambar tanpa teks pengganti`, poor.length > missing && `${poor.length - missing} gambar memakai nama file sebagai teks pengganti`), { pages: pagesOf(poor), fix: 'here' }, figures.length ? '' : 'Tidak ada gambar.');
    const covered = (n) => {
      for (let p = n.parent; p; p = p.parent) if (p.alt) return true;
      return false;
    };
    const lost = nodes.filter((n) => n.alt && (covered(n) || !hasContent(n)));
    tagRule(2, 'altRead', 'Teks pengganti terbaca', lost.length, `${lost.length} teks pengganti tidak pernah dibacakan, karena berada di dalam tag yang sudah punya teks pengganti atau di tag yang kosong.`, { pages: pagesOf(lost) }, nodes.some((n) => n.alt) ? '' : 'Tidak ada teks pengganti.');

    // Tabel, daftar, dan judul
    const tables = nodes.filter((n) => n.type === 'Table');
    const cells = nodes.filter((n) => n.type === 'TR' || CELLS.has(n.type));
    const noTable = tables.length || cells.length ? '' : 'Tidak ada tabel.';
    const stray = cells.filter((n) => (n.type === 'TR' ? !ROW_PARENTS.has(n.parent?.type) : n.parent?.type !== 'TR'));
    const uneven = tables.filter((t) => new Set(rowWidths(t)).size > 1);
    tagRule(3, 'tables', 'Tabel tersusun benar', stray.length + uneven.length, join(stray.length && `${stray.length} baris atau sel berada di luar tabelnya`, uneven.length && `${uneven.length} tabel punya baris dengan jumlah kolom berbeda`), { pages: pagesOf([...stray, ...uneven]) }, noTable);
    const heads = nodes.filter((n) => n.type === 'TH');
    const headless = tables.filter((t) => !heads.some((n) => inside(n, t)));
    tagRule(3, 'tableHeaders', 'Tabel punya sel kepala', headless.length, `${headless.length} tabel tanpa sel kepala, jadi isinya dibacakan tanpa nama kolomnya.`, { pages: pagesOf(headless) }, noTable);
    const listParts = nodes.filter((n) => ['L', 'LI', 'LBody'].includes(n.type));
    const looseParts = listParts.filter((n) => (n.type === 'LI' && n.parent?.type !== 'L') || (n.type === 'LBody' && n.parent?.type !== 'LI'));
    tagRule(3, 'lists', 'Daftar tersusun benar', looseParts.length, `${looseParts.length} butir berada di luar daftarnya.`, { pages: pagesOf(looseParts) }, listParts.length ? '' : 'Tidak ada daftar.');
    const headings = nodes.filter((n) => /^H[1-6]$/.test(n.type));
    const jumps = headings.filter((n, i) => Number(n.type[1]) > (i ? Number(headings[i - 1].type[1]) : 0) + 1);
    tagRule(3, 'headings', 'Tingkat judul berurutan', jumps.length, `${jumps.length} judul melompati tingkat, misalnya dari Judul 1 langsung ke Judul 3.`, { pages: pagesOf(jumps) }, headings.length ? '' : 'Tidak ada judul bertingkat.');

    const summary = { pass: 0, fail: 0, manual: 0, skip: 0 };
    for (const c of checks) summary[c.state]++;
    const described = describeFigures(mupdf, doc, figures);
    core.confirmRead(doc);
    onProgress?.({ current: pageCount, total: pageCount, stage: 'done', message: 'Selesai' });
    return { ok: true, filePath, fileName: path.basename(filePath), fileSize: fs.statSync(filePath).size, pageCount, hasSignatures: core.hasDigitalSignatures(doc), tagged, canTag: !tagged && seen.withText > 0, title, suggestedTitle: title ? '' : seen.titleIdea, language, guessedLanguage, checks, figures: described, figureCount: figures.length, summary };
  } catch (err) {
    return explain(err, 'Aksesibilitas dokumen ini tidak bisa diperiksa. File mungkin rusak.');
  } finally {
    destroyQuietly(doc);
  }
}

// ----------------------------------------------------------------------------
// Perbaikan
// ----------------------------------------------------------------------------
/**
 * Perbaiki yang bisa diperbaiki tanpa mengubah tampilan: tag, judul, bahasa, urutan Tab, dan teks pengganti gambar.
 * @param payload { filePath, password, outputPath, title, language, altTexts: [{ id, text }],
 *   autoTag: true untuk menandai dokumen yang belum bertag }
 * @returns { ok, outputPath, …, tags?: { H1, P, Table, … }, report: hasil pemeriksaan ulang file barunya, warnings? }
 */
async function fixAccessibility({ filePath, password = '', outputPath = null, title, language, altTexts = [], autoTag = false } = {}, onProgress) {
  let doc = null;
  const workDir = core.makeWorkDir('akses');
  try {
    const mupdf = await core.getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const known = new Set((readTags(doc) || []).map((n) => n.id));
    for (const { id, text } of altTexts) {
      if (!known.has(id)) return { ok: false, error: 'Susunan dokumen berubah sejak diperiksa. Periksa ulang, lalu isi teks penggantinya lagi.' };
      const tag = doc.newIndirect(id).resolve();
      if (String(text || '').trim()) tag.put('Alt', doc.newString(String(text).trim()));
      else tag.delete('Alt');
    }
    const warnings = [];
    let tags = null;
    if (autoTag && known.size) markTagged(core.getCatalog(doc));
    else if (autoTag) {
      const made = await tagDocument(mupdf, doc, { filePath, password }, onProgress);
      tags = made.counts;
      if (made.skipped.length) warnings.push(`Halaman ${made.skipped.slice(0, 12).map((p) => p + 1).join(', ')}${made.skipped.length > 12 ? `, dan ${made.skipped.length - 12} lainnya` : ''} tidak bisa ditandai tanpa mengubah rupanya, jadi dibiarkan seperti semula.`);
    }
    if (known.size) core.forEachPageObject(doc, (page) => void (isSet(page.get('Annots')) && page.put('Tabs', doc.newName('S'))));
    const work = path.join(workDir, path.basename(filePath));
    core.savePdfDocument(doc, { outputPath: work, fallbackPath: work });
    const name = String(title ?? doc.getMetaData('info:Title') ?? '').trim();
    const res = await require('./pdf-security-engine').editMetadata({
      filePath: work,
      password,
      outputPath: outputPath || core.siblingPath(filePath, '_aksesibel'),
      metadata: title === undefined ? {} : { title: name },
      ...(language === undefined ? {} : { language }),
      ...(name ? { initialView: { displayDocTitle: true } } : {}),
    });
    if (!res.ok) return res;
    warnings.push(...(res.warnings || []));
    // `saved`: filenya sudah tertulis, jadi tombol Batalkan disembunyikan selagi hasilnya diperiksa ulang.
    const recheck = (progress) => onProgress?.({ ...progress, saved: true });
    recheck({ message: 'Memeriksa hasilnya' });
    const report = await checkAccessibility({ filePath: res.outputPath, password }, recheck);
    return { ok: true, outputPath: res.outputPath, outputFileName: res.outputFileName, outputSize: res.outputSize, tags, report, ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    return explain(err, 'Perbaikan aksesibilitas gagal. File mungkin rusak atau sedang dipakai aplikasi lain.');
  } finally {
    destroyQuietly(doc);
    core.removeWorkDir(workDir);
  }
}

module.exports = { checkAccessibility, fixAccessibility };
