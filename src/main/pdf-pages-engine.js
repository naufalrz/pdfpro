// ============================================================================
// PAGES ENGINE — gabung, pisah, atur, label, susun lembar cetak, ubah ukuran, lampiran.
//
// Semua operasi mengubah pohon halaman dokumen ASLI, bukan menyalin halaman satu per satu ke
// dokumen kosong. Karena itu komentar, tautan, formulir, daftar isi, label, layer, lampiran,
// dan tag aksesibilitas milik halaman yang dipertahankan tetap ada, sedangkan milik halaman
// yang dibuang ikut hilang sampai bersih. Bagian 18 (inPlace) memakai fungsi yang sama untuk
// dokumen yang sedang terbuka di pembaca.
//
// Tiga fungsi MuPDF sengaja dihindari:
//   - rearrangePages() membuang formulir, lampiran, label, metadata, dan tag dari katalog;
//   - graftObject() rekursif dan berhenti di ±125 tingkat, sehingga daftar isi panjang atau
//     halaman yang saling bertautan gagal, kadang terpotong tanpa pesan apa pun;
//   - resolve() pada aliran bisa membuat datanya tidak ikut tersimpan, lihat cloneDict().
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./pdf-core');
const { readMark, writeMark, programType, programWarning } = require('./zone-mark');

const breathe = () => new Promise(setImmediate);

// ============================================================================
// 1. KESALAHAN
// ============================================================================
/** Kesalahan yang kalimatnya sudah layak dibaca pengguna. `extra` ikut dikirim ke UI. */
class PagesError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'PagesError';
    this.extra = extra;
    if (extra.code) this.code = extra.code;
  }
}

const FILE_ERRORS = {
  ENOENT: 'File atau folder tidak ditemukan. Periksa lokasinya, lalu coba lagi.',
  ENOTDIR: 'Lokasi tujuan bukan folder. Pilih lokasi lain.',
  EISDIR: 'Lokasi yang dipilih adalah folder, bukan file.',
  EACCES: 'File atau folder tidak bisa diakses karena terkunci atau Anda tidak punya izin.',
  EPERM: 'File atau folder tidak bisa diakses karena terkunci atau Anda tidak punya izin.',
  EBUSY: 'File sedang dipakai aplikasi lain. Tutup aplikasi itu, lalu coba lagi.',
  EROFS: 'Lokasi tujuan hanya bisa dibaca. Pilih lokasi lain.',
  ENOSPC: 'Ruang penyimpanan penuh. File tidak disimpan.',
  ENAMETOOLONG: 'Nama file atau folder terlalu panjang. Pilih nama yang lebih pendek.',
};

/** Ubah kesalahan apa pun menjadi jawaban berbahasa Indonesia; pesan teknis hanya masuk log. */
function toFailure(err, action) {
  if (err instanceof PagesError) return { ...core.failure(err, action), ...err.extra };
  if (err instanceof core.PdfOpenError) return core.failure(err, action);
  core.reportError('pdf-pages-engine', err);
  if (FILE_ERRORS[err?.code]) return { ok: false, error: `${action}. ${FILE_ERRORS[err.code]}`, code: err.code };
  if (/memory|malloc|alloc|array buffer|invalid array length/i.test(String(err?.message))) {
    return { ok: false, error: `${action} karena memori tidak cukup. Tutup dokumen lain, atau proses dokumen ini per bagian.`, code: 'OUT_OF_MEMORY' };
  }
  return { ok: false, error: `${action} karena struktur dokumen rusak atau tidak lazim. File asli tidak berubah.`, code: 'PROCESSING_FAILED' };
}

/** pdf-core melempar Error biasa yang kalimatnya sudah benar; tandai supaya tidak dianggap pesan teknis. */
function readable(fn) {
  try {
    return fn();
  } catch (err) {
    if (err?.code || err instanceof TypeError || err instanceof RangeError) throw err;
    throw new PagesError(err.message);
  }
}

// ============================================================================
// 2. OBJEK PDF
// ============================================================================
const nil = (o) => !o || o.isNull();
const isDict = (o) => !nil(o) && o.isDictionary();
const isArr = (o) => !nil(o) && o.isArray();
const isNum = (o) => !nil(o) && o.isNumber();
const idOf = (o) => (!nil(o) && o.isIndirect() ? o.asIndirect() : 0);
const nameOf = (o) => (!nil(o) && o.isName() ? o.asName() : '');
const textOf = (o) => (!nil(o) && o.isString() ? o.asString() : '');
const numOf = (o, fallback = 0) => (isNum(o) ? o.asNumber() : fallback);
const itemsOf = (o) => (isArr(o) ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const numbersOf = (o) => itemsOf(o).map((v) => numOf(v));

/** Pasangan [kunci, nilai]; dikumpulkan dulu supaya kamus aman diubah selagi ditelusuri. */
function entriesOf(o) {
  const out = [];
  if (isDict(o)) o.forEach((v, k) => out.push([k, v]));
  return out;
}

function arrayOf(doc, list) {
  const arr = doc.newArray();
  for (const v of list) arr.push(v);
  return arr;
}

/**
 * Tulis rujukan hanya bila berubah. Setiap objek yang ditulis ikut tersimpan di revisi dokumen bertanda tangan, dan
 * jurnal pembaca melambat kuadratis menurut jumlah objek yang ditulis dalam satu langkah.
 */
function pointTo(owner, key, target) {
  const id = idOf(target);
  if (!id || idOf(owner.get(key)) !== id) owner.put(key, target);
}

function removeKey(owner, key) {
  if (!nil(owner.get(key))) owner.delete(key);
}

/** Salin kamus/larik langsung sampai habis. Objek tak langsung tetap dirujuk, tidak disalin. */
function cloneValue(doc, value) {
  if (nil(value) || value.isIndirect()) return value;
  if (value.isDictionary()) return cloneDict(doc, value);
  if (value.isArray()) return arrayOf(doc, itemsOf(value).map((v) => cloneValue(doc, v)));
  return value;
}

/**
 * Salinan kamus, juga kamus di balik rujukan. Sengaja tanpa ref.resolve(): pada aliran, panggilan itu membuat
 * MuPDF menulis alirannya TANPA data bila dokumen kemudian disimpan dengan garbage=2 ke atas.
 */
function cloneDict(doc, dict, skip = null) {
  const out = doc.newDictionary();
  for (const [k, v] of entriesOf(dict)) if (!skip?.has(k)) out.put(k, cloneValue(doc, v));
  return out;
}

const cloneArray = (doc, list) => arrayOf(doc, itemsOf(list).map((v) => cloneValue(doc, v)));

const LENGTH = new Set(['Length']);
function cloneStream(doc, ref) {
  const raw = ref.readRawStream();
  try {
    return doc.addRawStream(raw, cloneDict(doc, ref, LENGTH));
  } finally {
    core.destroyQuietly(raw);
  }
}

function readStreamBytes(ref) {
  const buf = ref.readStream();
  try {
    return Buffer.from(buf.asUint8Array());
  } finally {
    core.destroyQuietly(buf);
  }
}

/**
 * True bila aliran berisi data tetapi tidak bisa diurai; MuPDF tidak melempar kesalahan, hasilnya hanya kosong.
 * Yang diukur data setelah dekripsi, karena enkripsi menambah sampai 32 byte pada aliran yang memang kosong.
 */
function isUndecodable(ref, decodedLength) {
  if (decodedLength) return false;
  const raw = ref.readRawStream();
  const size = raw.getLength();
  core.destroyQuietly(raw);
  return size > 20; // aliran kosong yang dikompres hanya belasan byte
}

/** Isi pohon nama atau pohon angka sebagai [[kunci PDF, nilai]], berapa pun tingkat pohonnya. */
function readTree(node, leafKey) {
  const out = [];
  const seen = new Set();
  const visit = (n, depth) => {
    const id = idOf(n);
    if (!isDict(n) || depth > 60 || (id && seen.has(id))) return;
    if (id) seen.add(id);
    const leaf = itemsOf(n.get(leafKey));
    for (let i = 0; i + 1 < leaf.length; i += 2) out.push([leaf[i], leaf[i + 1]]);
    for (const kid of itemsOf(n.get('Kids'))) visit(kid, depth + 1);
  };
  visit(node, 0);
  return out;
}

/** Kamus pohon satu tingkat; kunci nama diurutkan per byte seperti yang diwajibkan ISO 32000. */
function buildTree(doc, leafKey, pairs) {
  const sorted =
    leafKey === 'Nums'
      ? [...pairs].sort((a, b) => a[0].asNumber() - b[0].asNumber())
      : pairs
          .map((p) => ({ p, bytes: Buffer.from(p[0].asByteString()) }))
          .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
          .map((x) => x.p);
  const dict = doc.newDictionary();
  dict.put(leafKey, arrayOf(doc, sorted.flat()));
  return dict;
}

/** Pohon nama di bawah /Names; daftar kosong menghapus pohonnya. */
function writeNamesEntry(doc, key, pairs) {
  const root = core.getCatalog(doc);
  let names = root.get('Names');
  if (!isDict(names)) {
    if (!pairs.length) return;
    root.put('Names', doc.addObject(doc.newDictionary()));
    names = root.get('Names');
  }
  if (pairs.length) names.put(key, doc.addObject(buildTree(doc, 'Names', pairs)));
  else names.delete(key);
  if (!entriesOf(names).length) root.delete('Names');
}

// ============================================================================
// 3. POHON HALAMAN
// ============================================================================
const pageRefs = (doc) => Array.from({ length: doc.countPages() }, (_, i) => doc.findPage(i));

const INHERITED = { Resources: isDict, MediaBox: isArr, CropBox: isArr, Rotate: isNum };

/** Tulis sifat yang diwarisi dari simpul induk langsung di halamannya, sehingga halaman bebas dipindah. */
function pushDownInherited(doc, pages) {
  const shared = new Map();
  for (const page of pages) {
    for (const [key, valid] of Object.entries(INHERITED)) {
      if (valid(page.get(key))) continue;
      let value = page.getInheritable(key);
      if (!valid(value)) continue;
      if (!value.isIndirect() && value.isDictionary()) {
        // Resources yang tertulis langsung di induk dijadikan satu objek agar tidak tersalin per halaman.
        if (!shared.has(value.pointer)) shared.set(value.pointer, doc.addObject(cloneValue(doc, value)));
        value = shared.get(value.pointer);
      }
      page.put(key, cloneValue(doc, value));
    }
  }
}

function writePageTree(doc, pages) {
  const root = core.getCatalog(doc);
  if (!idOf(root.get('Pages'))) root.put('Pages', doc.addObject(root.get('Pages')));
  const tree = root.get('Pages');
  for (const page of pages) pointTo(page, 'Parent', tree);
  Object.keys(INHERITED).forEach((key) => tree.delete(key));
  tree.delete('Parent');
  tree.put('Type', doc.newName('Pages'));
  tree.put('Kids', arrayOf(doc, pages));
  tree.put('Count', pages.length);
  doc.setPageTreeCache(false); // buang indeks halaman lama
  doc.setPageTreeCache(true);
}

const annotsOf = (page) => itemsOf(page.get('Annots')).filter(isDict);

function setAnnots(doc, page, list) {
  if (list.length) page.put('Annots', arrayOf(doc, list));
  else page.delete('Annots');
}

const rotationOf = (page) => ((Math.round(numOf(page.getInheritable('Rotate')) / 90) * 90) % 360 + 360) % 360;

// ============================================================================
// 4. TUJUAN & AKSI
// ============================================================================
/** Pelacak tujuan halaman: menerima larik, nama (pohon Names maupun kamus Dests lama), atau nomor halaman. */
function createDestinations(doc, pages) {
  const root = core.getCatalog(doc);
  let named = null;
  const lookup = (key) => {
    if (!named) {
      named = new Map(readTree(root.get('Names', 'Dests'), 'Names').map(([k, v]) => [textOf(k), v]));
      for (const [k, v] of entriesOf(root.get('Dests'))) if (!named.has(k)) named.set(k, v);
    }
    return named.get(key);
  };
  const explicit = (dest, depth = 0) => {
    if (nil(dest) || depth > 6) return null;
    if (dest.isArray()) return dest;
    if (dest.isDictionary()) return explicit(dest.get('D'), depth + 1);
    if (dest.isName()) return explicit(lookup(dest.asName()), depth + 1);
    if (dest.isString()) return explicit(lookup(dest.asString()), depth + 1);
    return null;
  };
  /** Nomor objek halaman tujuan; 0 bila tujuan tidak bisa dilacak. */
  const pageId = (dest) => {
    const first = explicit(dest)?.get(0);
    if (nil(first)) return 0;
    if (first.isIndirect()) return first.isDictionary() ? first.asIndirect() : 0;
    return first.isNumber() ? idOf(pages[first.asNumber()]) : 0;
  };
  return { explicit, pageId };
}

function eachAction(action, fn, depth = 0) {
  if (nil(action) || depth > 40) return;
  if (action.isArray()) {
    for (const a of itemsOf(action)) eachAction(a, fn, depth + 1);
  } else if (action.isDictionary()) {
    fn(action);
    eachAction(action.get('Next'), fn, depth + 1);
  }
}

/** Semua tempat aksi bisa menempel pada satu objek: fn(kamus, kunci). */
function eachActionSlot(owner, fn) {
  for (const key of ['OpenAction', 'Dest', 'A', 'PA']) if (!nil(owner.get(key))) fn(owner, key);
  const events = owner.get('AA');
  for (const [key] of entriesOf(events)) fn(events, key);
}

function outlineSiblings(parent, seen) {
  const out = [];
  let item = parent.get('First');
  while (isDict(item)) {
    const id = idOf(item);
    if (!id || seen.has(id)) break;
    seen.add(id);
    out.push(item);
    item = item.get('Next');
  }
  return out;
}

/** Semua butir daftar isi, berapa pun panjang dan dalamnya. */
function outlineItems(doc) {
  const root = core.getCatalog(doc).get('Outlines');
  const seen = new Set();
  const out = [];
  const pending = isDict(root) ? outlineSiblings(root, seen).reverse() : [];
  while (pending.length) {
    const item = pending.pop();
    out.push(item);
    pending.push(...outlineSiblings(item, seen).reverse());
  }
  return out;
}

const isOpenItem = (item) => numOf(item.get('Count')) > 0;

/** Tujuan butir daftar isi, atau null bila butir itu hanya judul atau menjalankan aksi lain. */
function outlineTarget(item) {
  if (!nil(item.get('Dest'))) return item.get('Dest');
  const action = item.get('A');
  return isDict(action) && nameOf(action.get('S')) === 'GoTo' ? action.get('D') : null;
}

/** Jalin ulang satu tingkat daftar isi. Mengembalikan jumlah butir yang terlihat bila induknya terbuka. */
function linkSiblings(doc, parent, items, open = true) {
  items.forEach((item, i) => {
    pointTo(item, 'Parent', parent);
    if (i > 0) pointTo(item, 'Prev', items[i - 1]);
    else removeKey(item, 'Prev');
    if (i < items.length - 1) pointTo(item, 'Next', items[i + 1]);
    else removeKey(item, 'Next');
  });
  if (!items.length) {
    for (const key of ['First', 'Last', 'Count']) parent.delete(key);
    return 0;
  }
  parent.put('First', items[0]);
  parent.put('Last', items[items.length - 1]);
  const visible = items.reduce((sum, item) => sum + 1 + Math.max(0, numOf(item.get('Count'))), 0);
  parent.put('Count', open ? visible : -visible);
  return visible;
}

function setOutlineItems(doc, items) {
  const root = core.getCatalog(doc);
  if (items.length) {
    let outlines = root.get('Outlines');
    if (!idOf(outlines)) {
      const dict = doc.newDictionary();
      dict.put('Type', doc.newName('Outlines'));
      outlines = doc.addObject(dict);
      root.put('Outlines', outlines);
    }
    linkSiblings(doc, outlines, items);
    return;
  }
  root.delete('Outlines');
  if (nameOf(root.get('PageMode')) === 'UseOutlines') root.delete('PageMode');
}

function newOutlineItem(doc, title, page) {
  const dict = doc.newDictionary();
  dict.put('Title', doc.newString(title));
  dict.put('Dest', arrayOf(doc, [page, doc.newName('Fit')]));
  return doc.addObject(dict);
}

/** Semua pemilik aksi di dokumen: katalog, halaman, anotasi, daftar isi, dan kolom formulir. */
function eachActionOwner(doc, pages, fn) {
  fn(core.getCatalog(doc));
  for (const page of pages) {
    fn(page);
    annotsOf(page).forEach(fn);
  }
  outlineItems(doc).forEach(fn);
  eachField(doc, (field) => {
    if (nil(field.get('Subtype'))) fn(field); // widget sudah dikunjungi lewat halamannya
  });
}

/** fn(kamus, kunci) untuk setiap tujuan halaman di dokumen, termasuk yang ada di dalam rantai aksi. */
function eachDestination(doc, pages, fn) {
  eachActionOwner(doc, pages, (owner) =>
    eachActionSlot(owner, (holder, key) => {
      const value = holder.get(key);
      if (!isDict(value)) {
        fn(holder, key);
        return;
      }
      eachAction(value, (action) => {
        if (nameOf(action.get('S')) === 'GoTo') fn(action, 'D');
      });
    })
  );
}

/** Tujuan bernama: fn(larik tujuan). */
function eachNamedDestination(doc, fn) {
  const root = core.getCatalog(doc);
  const values = [...readTree(root.get('Names', 'Dests'), 'Names').map((e) => e[1]), ...entriesOf(root.get('Dests')).map((e) => e[1])];
  for (const value of values) {
    const dest = isDict(value) ? value.get('D') : value;
    if (isArr(dest)) fn(dest);
  }
}

/**
 * Tulis halaman tujuan sebagai rujukan, bukan nomor, karena nomor tidak lagi benar setelah urutan
 * berubah. Dengan `namesToo`, tujuan bernama ikut dijabarkan: nama tidak ikut pindah ke dokumen lain.
 */
function makeDestinationsExplicit(doc, pages, { namesToo = false } = {}) {
  const dests = createDestinations(doc, pages);
  const byReference = (dest) => {
    const page = isNum(dest.get(0)) ? pages[dest.get(0).asNumber()] : null;
    if (page) dest.put(0, page);
  };
  eachNamedDestination(doc, byReference);
  eachDestination(doc, pages, (holder, key) => {
    const dest = holder.get(key);
    if (isArr(dest)) byReference(dest);
    else if (namesToo) {
      const target = dests.explicit(dest);
      if (target) holder.put(key, cloneArray(doc, target));
      else holder.delete(key); // nama yang sudah putus bisa kebetulan ada di dokumen tujuan
    }
  });
}

// ============================================================================
// 5. KOLOM FORMULIR
// ============================================================================
const fieldRoots = (doc) => itemsOf(core.getCatalog(doc).get('AcroForm', 'Fields')).filter(isDict);
const fieldKids = (field) => itemsOf(field.get('Kids')).filter(isDict);

/** Semua simpul pohon formulir: kolom induk, kolom, dan widget. */
function eachField(doc, fn) {
  const seen = new Set();
  const visit = (field, depth) => {
    const id = idOf(field);
    if (depth > 60 || (id && seen.has(id))) return;
    if (id) seen.add(id);
    fn(field);
    for (const kid of fieldKids(field)) visit(kid, depth + 1);
  };
  fieldRoots(doc).forEach((field) => visit(field, 0));
}

/** Nama lengkap kolom: "alamat.kota". */
function fieldName(field) {
  const parts = [];
  for (let f = field, depth = 0; isDict(f) && depth < 60; f = f.get('Parent'), depth++) {
    if (!nil(f.get('T'))) parts.unshift(textOf(f.get('T')));
  }
  return parts.join('.');
}

const isSignedField = (field) => nameOf(field.getInheritable('FT')) === 'Sig' && isDict(field.getInheritable('V'));

/** Nomor objek semua kolom yang sudah ditandatangani digital. */
function signedFields(doc) {
  const found = new Set();
  eachField(doc, (field) => {
    if (isSignedField(field)) found.add(idOf(field));
  });
  return found;
}

/** "nama" → "nama_2" bila sudah terpakai; hasilnya langsung dipesan di `taken`. */
function reserveName(base, taken) {
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  taken.add(name);
  return name;
}

/** Nama baru untuk kolom yang namanya berubah, termasuk kolom di bawahnya. */
function renamedField(name, renames) {
  for (const [from, to] of renames) {
    if (name === from) return to;
    if (name.startsWith(`${from}.`)) return to + name.slice(from.length);
  }
  return null;
}

/** Skrip menyebut kolom lewat namanya ("harga" atau "harga, jumlah"); tanpa ini rumus menghitung kolom yang salah. */
function renameInScript(script, renames) {
  return script.replace(/(["'])((?:\\.|(?!\1)[^\\\r\n])*)\1/g, (whole, quote, body) => {
    const next = body
      .split(',')
      .map((part) => {
        const to = renamedField(part.trim(), renames);
        return to === null ? part : part.replace(part.trim(), () => to);
      })
      .join(',');
    return quote + next + quote;
  });
}

function decodePdfText(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString('utf8', 3);
  return bytes.toString('latin1');
}

function renameInAction(doc, action, renames) {
  const js = action.get('JS');
  if (!nil(js)) {
    const before = js.isStream() ? decodePdfText(readStreamBytes(js)) : textOf(js);
    const after = renameInScript(before, renames);
    if (after !== before) action.put('JS', doc.newString(after));
  }
  // Daftar kolom pada aksi kirim/kosongkan formulir dan sembunyikan kolom
  for (const key of ['Fields', 'T']) {
    const value = action.get(key);
    const fix = (item, put) => {
      const to = !nil(item) && item.isString() ? renamedField(item.asString(), renames) : null;
      if (to !== null) put(doc.newString(to));
    };
    if (isArr(value)) itemsOf(value).forEach((item, i) => fix(item, (v) => value.put(i, v)));
    else fix(value, (v) => action.put(key, v));
  }
}

// ============================================================================
// 6. TAG AKSESIBILITAS
// ============================================================================
const structTree = (doc) => {
  const tree = core.getCatalog(doc).get('StructTreeRoot');
  return isDict(tree) ? tree : null;
};
const structKids = (elem) => {
  const k = elem.get('K');
  return isArr(k) ? itemsOf(k) : nil(k) ? [] : [k];
};
const isContentRef = (kid) => nameOf(kid.get('Type')) === 'MCR' || !nil(kid.get('MCID'));
const isObjectRef = (kid) => nameOf(kid.get('Type')) === 'OBJR' || !nil(kid.get('Obj'));
const isElement = (kid) => isDict(kid) && !isContentRef(kid) && !isObjectRef(kid);

function dropTags(doc, pages) {
  const root = core.getCatalog(doc);
  root.delete('StructTreeRoot');
  root.delete('MarkInfo');
  for (const page of pages) {
    page.delete('StructParents');
    for (const annot of annotsOf(page)) annot.delete('StructParent');
  }
}

/** Peran baku elemen; peran buatan sendiri ("Judul 1") diterjemahkan lewat RoleMap. */
function roleOf(tree, elem) {
  const role = nameOf(elem.get('S'));
  const roles = tree.get('RoleMap');
  return (isDict(roles) && nameOf(roles.get(role))) || role;
}

/** True bila elemen tidak pernah punya isi, misalnya sel tabel kosong. */
function isHollow(elem, depth = 0) {
  return depth < 20 && structKids(elem).every((kid) => isElement(kid) && isHollow(kid, depth + 1));
}

/**
 * Sisakan tag milik halaman yang dipertahankan saja; teks pengganti dan judul dari halaman yang
 * dibuang tidak boleh tertinggal. Mengembalikan nomor objek elemen yang tersisa, atau null.
 * `emptied` = halaman yang isinya akan diganti: tag isinya dibuang, tag tautan dan kolomnya tetap.
 */
function pruneTags(doc, kept, gone, goneAnnots, emptied = []) {
  const tree = structTree(doc);
  if (!tree) return null;
  const keptIds = new Set(kept.map(idOf));
  const pageIds = new Set([...kept, ...emptied].map(idOf));
  const emptiedAnnots = new Set(emptied.flatMap(annotsOf).map(idOf));
  const entries = readTree(tree.get('ParentTree'), 'Nums');
  const keysOf = (owners, key) => owners.map((owner) => owner.get(key)).filter(isNum).map((k) => k.asNumber());
  const keptKeys = new Set([
    ...keysOf(kept, 'StructParents'),
    ...keysOf([...kept, ...emptied].flatMap(annotsOf).filter((annot) => !goneAnnots.has(idOf(annot))), 'StructParent'),
  ]);
  const goneKeys = new Set([...keysOf([...gone, ...emptied], 'StructParents'), ...keysOf(gone.flatMap(annotsOf), 'StructParent')]);
  const elementsOf = (value) => (isArr(value) ? itemsOf(value) : [value]).filter(isDict);
  const survivors = entries.filter(([k, value]) => {
    const key = k.asNumber();
    if (keptKeys.has(key)) return true;
    // Kunci yang bukan milik halaman atau anotasi adalah milik gambar/form; halamannya tercatat di elemennya.
    return !goneKeys.has(key) && elementsOf(value).some((elem) => keptIds.has(idOf(elem.get('Pg'))));
  });

  const live = new Set([idOf(tree)]);
  for (const [, value] of survivors) {
    for (const elem of elementsOf(value)) {
      for (let e = elem, depth = 0; isDict(e) && depth < 500 && !live.has(idOf(e)); e = e.get('P'), depth++) live.add(idOf(e));
    }
  }
  if (live.size === 1) {
    dropTags(doc, [...kept, ...emptied]);
    return null;
  }

  const pending = [[tree, 0, false]];
  while (pending.length) {
    const [elem, inheritedPage, hollow] = pending.pop();
    const ownPage = idOf(elem.get('Pg'));
    const pageId = ownPage || inheritedPage;
    const before = structKids(elem);
    const row = !hollow && roleOf(tree, elem) === 'TR';
    const after = before.filter((kid) => {
      if (isNum(kid)) return keptIds.has(pageId);
      if (!isDict(kid)) return false;
      if (isContentRef(kid)) return keptIds.has(idOf(kid.get('Pg')) || pageId);
      if (isObjectRef(kid)) {
        const object = idOf(kid.get('Obj'));
        return keptIds.has(idOf(kid.get('Pg')) || pageId) ? !goneAnnots.has(object) : emptiedAnnots.has(object);
      }
      // Sel kosong dipertahankan supaya jumlah kolom setiap baris tetap sama.
      const empty = hollow || (row && !live.has(idOf(kid)) && isHollow(kid));
      if (!empty && !live.has(idOf(kid))) return false;
      pending.push([kid, pageId, empty]);
      return true;
    });
    if (after.length !== before.length) {
      if (after.length) elem.put('K', arrayOf(doc, after));
      else elem.delete('K');
    }
    if (ownPage && !pageIds.has(ownPage)) {
      const page = after.map((kid) => (isDict(kid) ? kid.get('Pg') : null)).find((p) => pageIds.has(idOf(p)));
      if (page) elem.put('Pg', page);
      else elem.delete('Pg');
    }
  }
  tree.put('ParentTree', doc.addObject(buildTree(doc, 'Nums', survivors)));
  const ids = readTree(tree.get('IDTree'), 'Names');
  if (ids.length) tree.put('IDTree', doc.addObject(buildTree(doc, 'Names', ids.filter(([, elem]) => live.has(idOf(elem))))));
  return live;
}

// Elemen pengelompok boleh ditambah isinya. Tabel dan daftar tidak: baris salinan akan menyatu dengan tabel aslinya.
const GROUPING_ROLES = new Set(['Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'NonStruct']);
const COPIED_ELEMENT_SKIP = new Set(['K', 'P', 'Pg', 'ID', 'Ref']);

/**
 * Penyalin tag untuk halaman yang digandakan; tanpa ini pembaca layar melewati halaman salinan. Elemen yang
 * isinya ada di halaman asal disalin tepat di belakang aslinya. Panggil finish() setelah semua halaman disalin.
 */
function createTagCopier(doc) {
  const tree = structTree(doc);
  if (!tree) return null;
  const parents = new Map(readTree(tree.get('ParentTree'), 'Nums').map(([k, v]) => [k.asNumber(), v]));
  const ids = readTree(tree.get('IDTree'), 'Names');
  const takenIds = new Set(ids.map(([id]) => textOf(id)));
  const inserted = new Map(); // halaman asal → nomor elemen salinan sebelumnya, supaya salinan berikutnya menyusul di belakangnya
  let next = [...parents.keys()].reduce((max, key) => Math.max(max, key + 1), numOf(tree.get('ParentTreeNextKey')));
  let changed = false;

  /** annots: Map nomor anotasi asal → anotasi salinan. False bila ada isi halaman yang tagnya tidak bisa disalin. */
  const copyPage = (page, copy, annots) => {
    const pageId = idOf(page);
    const pageKey = page.get('StructParents');
    const leaves = isNum(pageKey) ? itemsOf(parents.get(pageKey.asNumber())) : [];
    const tagged = [...annots].map(([id, twin]) => [doc.newIndirect(id).get('StructParent'), twin]).filter(([key]) => isNum(key) && isDict(parents.get(key.asNumber())));
    const live = new Map();
    for (const leaf of [...leaves, ...tagged.map(([key]) => parents.get(key.asNumber()))]) {
      for (let e = leaf, depth = 0; isDict(e) && idOf(e) !== idOf(tree) && !live.has(idOf(e)) && depth < 500; e = e.get('P'), depth++) live.set(idOf(e), e);
    }
    if (!live.size) return !isNum(pageKey);

    const twins = new Map();
    const newIds = new Map();
    let complete = true;
    const cloneElement = (elem, parent, inheritedPage, hollow, depth) => {
      const twin = doc.addObject(cloneDict(doc, elem, COPIED_ELEMENT_SKIP));
      twins.set(idOf(elem), twin);
      twin.put('P', parent);
      twin.put('Pg', copy);
      if (!nil(elem.get('ID'))) {
        newIds.set(textOf(elem.get('ID')), reserveName(textOf(elem.get('ID')), takenIds));
        twin.put('ID', doc.newString(newIds.get(textOf(elem.get('ID')))));
        ids.push([twin.get('ID'), twin]);
      }
      const from = idOf(elem.get('Pg')) || inheritedPage;
      const row = roleOf(tree, elem) === 'TR';
      const kids = [];
      for (const kid of depth > 200 ? [] : structKids(elem)) {
        if (isNum(kid)) {
          if (from === pageId) kids.push(kid);
        } else if (!isDict(kid)) continue;
        else if (isContentRef(kid)) {
          if ((idOf(kid.get('Pg')) || from) !== pageId) continue;
          if (!nil(kid.get('Stm'))) complete = false; // isi di dalam Form XObject dipakai bersama, jadi hanya bisa punya satu induk
          else {
            const ref = cloneDict(doc, kid);
            ref.put('Pg', copy);
            kids.push(ref);
          }
        } else if (isObjectRef(kid)) {
          const target = annots.get(idOf(kid.get('Obj')));
          if (!target) continue;
          const ref = cloneDict(doc, kid);
          ref.put('Obj', target);
          ref.put('Pg', copy);
          kids.push(ref);
        } else if (live.has(idOf(kid))) kids.push(cloneElement(kid, twin, from, false, depth + 1));
        else if (hollow || (row && isHollow(kid))) kids.push(cloneElement(kid, twin, from, true, depth + 1));
      }
      if (kids.length) twin.put('K', arrayOf(doc, kids));
      return twin;
    };

    let host = tree;
    for (let depth = 0; depth < 200; depth++) {
      const inside = structKids(host).filter((kid) => live.has(idOf(kid)));
      if (inside.length !== 1 || !GROUPING_ROLES.has(roleOf(tree, inside[0])) || !structKids(inside[0]).every(isElement)) break;
      [host] = inside;
    }
    const kids = structKids(host);
    const earlier = inserted.get(pageId) || new Set();
    const last = kids.reduce((found, kid, i) => (live.has(idOf(kid)) || earlier.has(idOf(kid)) ? i : found), -1);
    const clones = kids.filter((kid) => live.has(idOf(kid))).map((kid) => cloneElement(kid, host, idOf(host.get('Pg')), false, 0));
    host.put('K', arrayOf(doc, [...kids.slice(0, last + 1), ...clones, ...kids.slice(last + 1)]));
    inserted.set(pageId, new Set([...earlier, ...clones.map(idOf)]));

    // Sel tabel menyebut judul kolomnya lewat ID, dan ID salinan sudah berbeda.
    for (const twin of newIds.size ? twins.values() : []) {
      const attributes = isArr(twin.get('A')) ? itemsOf(twin.get('A')) : [twin.get('A')];
      if (!attributes.some((a) => isDict(a) && isArr(a.get('Headers')))) continue;
      const renamed = attributes.map((attribute) => {
        if (!isDict(attribute) || !isArr(attribute.get('Headers'))) return attribute;
        const own = cloneDict(doc, attribute);
        own.put('Headers', arrayOf(doc, itemsOf(attribute.get('Headers')).map((id) => (newIds.has(textOf(id)) ? doc.newString(newIds.get(textOf(id))) : id))));
        return own;
      });
      twin.put('A', isArr(twin.get('A')) ? arrayOf(doc, renamed) : renamed[0]);
    }
    if (isNum(pageKey)) {
      copy.put('StructParents', next);
      parents.set(next++, arrayOf(doc, leaves.map((elem) => twins.get(idOf(elem)) || null)));
    }
    for (const [key, annot] of tagged) {
      const twin = twins.get(idOf(parents.get(key.asNumber())));
      if (!twin) continue;
      annot.put('StructParent', next);
      parents.set(next++, twin);
    }
    changed = true;
    return complete;
  };

  return {
    copyPage,
    finish() {
      if (!changed) return;
      tree.put('ParentTree', doc.addObject(buildTree(doc, 'Nums', [...parents].map(([key, value]) => [doc.newInteger(key), value]))));
      tree.put('ParentTreeNextKey', next);
      if (ids.length) tree.put('IDTree', doc.addObject(buildTree(doc, 'Names', ids)));
    },
  };
}

// ============================================================================
// 7. MENYUSUN ULANG HALAMAN
// ============================================================================
const NO_LABEL = { style: '', prefix: '', number: 1 };
const PLAIN_LABELS = { start: 0, style: 'D', prefix: '', first: 1 };
const isPlainNumbering = (rules) => rules.length === 1 && Object.keys(PLAIN_LABELS).every((key) => rules[0][key] === PLAIN_LABELS[key]);

/**
 * Aturan label yang benar-benar mengubah nomor halaman. Banyak aplikasi menulis aturan "1, 2, 3, …" yang sama saja
 * dengan tanpa label; kalau dianggap label, nomornya menjadi ganda begitu ada halaman yang disisipkan.
 */
function labelRules(doc) {
  const rules = core.readPageLabelRules(doc);
  return isPlainNumbering(rules) ? [] : rules;
}

function labelAt(rules, index) {
  const rule = rules.filter((r) => r.start <= index).pop();
  return rule ? { style: rule.style, prefix: rule.prefix, number: rule.first + index - rule.start } : { style: 'D', prefix: '', number: index + 1 };
}

/** Ringkas label per halaman menjadi aturan /PageLabels: nomor yang berurutan cukup satu aturan. */
function rulesFromLabels(labels) {
  const rules = [];
  labels.forEach((label, i) => {
    const prev = labels[i - 1];
    const continues = prev && prev.style === label.style && prev.prefix === label.prefix && (!label.style || label.number === prev.number + 1);
    if (!continues) rules.push({ start: i, style: label.style, prefix: label.prefix, first: label.number });
  });
  return rules;
}

/** Buang aksi "buka halaman" yang halamannya sudah tidak ada; aksi lain dalam rantainya tetap ada. */
function pruneSlot(doc, holder, key, isGone, depth = 0) {
  const value = holder.get(key);
  if (nil(value) || depth > 40) return;
  if (isDict(value)) {
    if (nameOf(value.get('S')) === 'GoTo') {
      removeKey(value, 'SD'); // tujuan lewat tag hanya pelengkap /D dan bisa menyeret tag halaman yang dibuang
      if (isGone(value.get('D'))) {
        const next = value.get('Next');
        if (nil(next)) holder.delete(key);
        else {
          holder.put(key, next);
          pruneSlot(doc, holder, key, isGone, depth + 1);
        }
        return;
      }
    }
    pruneSlot(doc, value, 'Next', isGone, depth + 1);
  } else if (key === 'Next' && isArr(value)) {
    const left = itemsOf(value).filter((a) => !(isDict(a) && nameOf(a.get('S')) === 'GoTo' && isGone(a.get('D'))));
    if (left.length !== value.length) {
      if (left.length) holder.put(key, arrayOf(doc, left));
      else holder.delete(key);
    }
  } else if (isGone(value)) {
    holder.delete(key);
  }
}

/** Tujuan pertama yang ditemukan pada butir-butir ini atau di bawahnya. */
function firstTarget(dests, items, depth = 0) {
  for (const item of depth < 200 ? items : []) {
    const dest = dests.explicit(outlineTarget(item)) || firstTarget(dests, outlineSiblings(item, new Set()), depth + 1);
    if (dest) return dest;
  }
  return null;
}

function pruneOutline(doc, dests, isGone, liveTags) {
  const root = core.getCatalog(doc).get('Outlines');
  if (!isDict(root)) return;
  const seen = new Set();
  const visit = (parent, depth) => {
    const before = outlineSiblings(parent, seen);
    let changed = false;
    const items = before.filter((item) => {
      const hadKids = !nil(item.get('First'));
      const open = isOpenItem(item);
      const kids = hadKids && depth < 200 ? visit(item, depth + 1) : { items: [], changed: false };
      const target = outlineTarget(item);
      const gone = isGone(target);
      const heading = hadKids && !target && nil(item.get('A'));
      if (!kids.items.length && (gone || heading)) {
        changed = true;
        return false;
      }
      if (gone) {
        // Bab yang halaman judulnya dibuang tetap menaungi sub-bab yang tersisa.
        const dest = firstTarget(dests, kids.items);
        item.delete('A');
        item.delete('Dest');
        if (dest) item.put('Dest', cloneArray(doc, dest));
      }
      if (!nil(item.get('SE')) && !liveTags?.has(idOf(item.get('SE')))) item.delete('SE');
      if (kids.changed) {
        linkSiblings(doc, item, kids.items, open);
        changed = true;
      }
      return true;
    });
    return { items, changed };
  };
  const { items, changed } = visit(root, 0);
  if (changed) setOutlineItems(doc, items);
}

function pruneNamedDestinations(doc, dests, isGone) {
  const root = core.getCatalog(doc);
  const pairs = readTree(root.get('Names', 'Dests'), 'Names');
  const left = pairs.filter(([, value]) => !isGone(value));
  if (left.length !== pairs.length) writeNamesEntry(doc, 'Dests', left);
  const legacy = root.get('Dests');
  for (const [key, value] of entriesOf(legacy)) if (isGone(value)) legacy.delete(key);
}

function pruneFields(doc, goneWidgets) {
  const root = core.getCatalog(doc);
  const form = root.get('AcroForm');
  if (!isDict(form)) return;
  const dropped = new Set();
  const keep = (field, depth) => {
    const kids = depth > 60 ? [] : fieldKids(field);
    let alive = !goneWidgets.has(idOf(field));
    if (kids.length) {
      const left = kids.filter((kid) => keep(kid, depth + 1));
      if (left.length !== kids.length) field.put('Kids', arrayOf(doc, left));
      alive = left.length > 0;
    }
    if (!alive) dropped.add(idOf(field));
    return alive;
  };
  const fields = fieldRoots(doc).filter((field) => keep(field, 0));
  if (!dropped.size) return;
  if (!fields.length) {
    root.delete('AcroForm');
    return;
  }
  form.put('Fields', arrayOf(doc, fields));
  const order = itemsOf(form.get('CO')).filter((field) => !dropped.has(idOf(field)));
  if (order.length) form.put('CO', arrayOf(doc, order));
  else form.delete('CO');
}

function pruneThreads(doc, goneIds) {
  const root = core.getCatalog(doc);
  const threads = itemsOf(root.get('Threads')).filter(isDict);
  if (!threads.length) return;
  const left = threads.filter((thread) => {
    const seen = new Set();
    const beads = [];
    for (let bead = thread.get('F'); isDict(bead) && !seen.has(idOf(bead)); bead = bead.get('N')) {
      seen.add(idOf(bead));
      if (!goneIds.has(idOf(bead.get('P')))) beads.push(bead);
    }
    if (beads.length && beads.length !== seen.size) {
      beads.forEach((bead, i) => {
        bead.put('N', beads[(i + 1) % beads.length]);
        bead.put('V', beads[(i + beads.length - 1) % beads.length]);
      });
      beads[0].put('T', thread);
      thread.put('F', beads[0]);
    }
    return beads.length > 0;
  });
  if (left.length) root.put('Threads', arrayOf(doc, left));
  else root.delete('Threads');
}

/** Bersihkan semua yang menunjuk ke halaman yang dibuang. Mengembalikan nomor objek yang tidak dipakai lagi. */
function removePages(doc, kept, gone) {
  const goneIds = new Set(gone.map(idOf));
  const dests = createDestinations(doc, []);
  const isGone = (dest) => goneIds.has(dests.pageId(dest));

  const keptAnnots = new Set(kept.flatMap((page) => annotsOf(page).map(idOf)));
  const goneAnnots = new Set(gone.flatMap((page) => annotsOf(page).map(idOf)).filter((id) => id && !keptAnnots.has(id)));

  const pruneActions = (owner) => eachActionSlot(owner, (holder, key) => pruneSlot(doc, holder, key, isGone));
  pruneActions(core.getCatalog(doc));
  eachField(doc, pruneActions);
  for (const page of kept) {
    pruneActions(page);
    const annots = annotsOf(page);
    const left = annots.filter((annot) => {
      const worked = !nil(annot.get('Dest')) || !nil(annot.get('A'));
      pruneActions(annot);
      const dead = worked && nameOf(annot.get('Subtype')) === 'Link' && nil(annot.get('Dest')) && nil(annot.get('A'));
      if (dead && idOf(annot)) goneAnnots.add(idOf(annot));
      return !dead;
    });
    if (left.length !== annots.length) setAnnots(doc, page, left);
  }

  pruneFields(doc, goneAnnots);
  const liveTags = pruneTags(doc, kept, gone, goneAnnots);
  pruneOutline(doc, dests, isGone, liveTags);
  pruneNamedDestinations(doc, dests, isGone);
  pruneThreads(doc, goneIds);
  return [...goneAnnots, ...goneIds].filter(Boolean);
}

const COPIED_PAGE_SKIP = new Set(['Parent', 'Annots', 'Contents', 'StructParents', 'B']);
const COPIED_ANNOT_SKIP = new Set(['P', 'AP', 'StructParent']);
const FIELD_ONLY_KEYS = ['FT', 'T', 'TU', 'TM', 'V', 'DV', 'Ff', 'Parent', 'Lock', 'SV', 'DA', 'MK', 'A', 'AA'];

function copyAppearance(doc, value, depth = 0) {
  if (nil(value) || depth > 3) return value;
  if (value.isStream()) return cloneStream(doc, value);
  if (!value.isDictionary()) return value;
  const out = doc.newDictionary();
  for (const [key, v] of entriesOf(value)) out.put(key, copyAppearance(doc, v, depth + 1));
  return out;
}

function copyAction(doc, value, depth = 0) {
  if (depth > 40) return value;
  if (isArr(value)) return arrayOf(doc, itemsOf(value).map((v) => copyAction(doc, v, depth + 1)));
  if (!isDict(value)) return value;
  const out = cloneDict(doc, value);
  if (!nil(out.get('Next'))) out.put('Next', copyAction(doc, out.get('Next'), depth + 1));
  return out;
}

function copyEvents(doc, events) {
  const out = doc.newDictionary();
  for (const [key, action] of entriesOf(events)) out.put(key, copyAction(doc, action));
  return out;
}

/**
 * Salinan mandiri sebuah halaman. Isi, komentar, dan tampilannya disalin (bukan dirujuk bersama) supaya
 * menyunting salah satunya tidak mengubah yang lain. Kolom formulir mendapat nama baru, karena dua kolom
 * bernama sama selalu berisi nilai yang sama.
 */
function duplicatePage(doc, page, notes, tags) {
  const copy = doc.addObject(cloneDict(doc, page, COPIED_PAGE_SKIP));
  const contents = page.get('Contents');
  const streams = (isArr(contents) ? itemsOf(contents) : [contents]).filter((s) => !nil(s) && s.isStream());
  copy.put('Contents', arrayOf(doc, streams.map((s) => cloneStream(doc, s))));

  const originals = annotsOf(page);
  const copies = new Map();
  const list = originals.map((annot) => {
    const ref = doc.addObject(cloneDict(doc, annot, COPIED_ANNOT_SKIP));
    ref.put('P', copy);
    if (isDict(annot.get('AP'))) ref.put('AP', copyAppearance(doc, annot.get('AP')));
    if (idOf(annot)) copies.set(idOf(annot), ref);
    return ref;
  });
  const dests = createDestinations(doc, []);
  list.forEach((ref) => {
    for (const key of ['Popup', 'IRT']) {
      const twin = copies.get(idOf(ref.get(key)));
      if (twin) ref.put(key, twin);
    }
    if (nameOf(ref.get('Subtype')) === 'Popup' && copies.has(idOf(ref.get('Parent')))) ref.put('Parent', copies.get(idOf(ref.get('Parent'))));
    if (!nil(ref.get('A'))) ref.put('A', copyAction(doc, ref.get('A')));
    if (isDict(ref.get('AA'))) ref.put('AA', copyEvents(doc, ref.get('AA')));
    // Tautan ke halaman itu sendiri harus mengarah ke salinannya.
    eachActionSlot(ref, (holder, key) => {
      const retarget = (owner, slot) => {
        if (dests.pageId(owner.get(slot)) !== idOf(page)) return;
        const dest = cloneArray(doc, dests.explicit(owner.get(slot)));
        dest.put(0, copy);
        owner.put(slot, dest);
      };
      const value = holder.get(key);
      if (isDict(value)) eachAction(value, (action) => nameOf(action.get('S')) === 'GoTo' && retarget(action, 'D'));
      else retarget(holder, key);
    });
  });
  setAnnots(doc, copy, duplicateFields(doc, originals, list, notes));
  if (tags && !tags.copyPage(page, copy, copies)) notes.untaggedCopies++;
  return copy;
}

/** Jadikan widget di halaman salinan sebagai kolom tersendiri. Mengembalikan anotasi yang dipasang di halaman. */
function duplicateFields(doc, originals, copies, notes) {
  const form = core.getCatalog(doc).get('AcroForm');
  const renames = new Map();
  const groups = new Map(); // kolom asal → kolom baru untuk kolom dengan beberapa widget
  const fresh = [];
  const order = itemsOf(isDict(form) ? form.get('CO') : null).map(idOf);
  const takenNames = new Map();

  const register = (source, target) => {
    const parent = source.get('Parent');
    const siblings = isDict(parent) ? fieldKids(parent) : fieldRoots(doc);
    const key = idOf(parent);
    if (!takenNames.has(key)) takenNames.set(key, new Set(siblings.map((f) => textOf(f.get('T')))));
    const before = fieldName(source);
    target.put('T', doc.newString(reserveName(textOf(source.get('T')) || 'kolom', takenNames.get(key))));
    if (!isDict(parent)) form.get('Fields').push(target);
    else if (isArr(parent.get('Kids'))) parent.get('Kids').push(target);
    else parent.put('Kids', arrayOf(doc, [source, target]));
    renames.set(before, fieldName(target));
    if (order.includes(idOf(source))) form.get('CO').push(target);
    fresh.push(target);
  };

  const visible = copies.filter((ref, i) => {
    const source = originals[i];
    if (nameOf(source.get('Subtype')) !== 'Widget') return true;
    if (isSignedField(source)) {
      // Tanda tangan digital tidak bisa digandakan; yang tersisa hanya gambarnya.
      FIELD_ONLY_KEYS.forEach((key) => ref.delete(key));
      ref.put('Subtype', doc.newName('Stamp'));
      notes.copiedSignatures++;
      return !nil(ref.get('AP'));
    }
    if (!isDict(form) || !isArr(form.get('Fields'))) return true;
    if (!nil(source.get('T'))) {
      register(source, ref);
      return true;
    }
    const parent = source.get('Parent');
    if (!isDict(parent)) return true;
    if (!groups.has(idOf(parent))) {
      const group = doc.addObject(cloneDict(doc, parent, new Set(['Kids', 'AA', 'A'])));
      group.put('Kids', doc.newArray());
      for (const key of ['A', 'AA']) {
        const value = parent.get(key);
        if (isDict(value)) group.put(key, key === 'A' ? copyAction(doc, value) : copyEvents(doc, value));
      }
      register(parent, group);
      groups.set(idOf(parent), group);
    }
    const group = groups.get(idOf(parent));
    group.get('Kids').push(ref);
    ref.put('Parent', group);
    return true;
  });

  for (const group of groups.values()) {
    if (nameOf(group.getInheritable('FT')) !== 'Btn' || nil(group.get('V'))) continue;
    // Nilai yang tombolnya tidak ikut tersalin akan membuat grup salinan tampak terisi padahal kosong.
    const states = fieldKids(group).flatMap((kid) => entriesOf(kid.get('AP', 'N')).map(([state]) => state));
    if (!states.includes(nameOf(group.get('V')))) group.put('V', doc.newName('Off'));
  }

  if (renames.size) {
    const rename = (owner) => eachActionSlot(owner, (holder, key) => eachAction(holder.get(key), (action) => renameInAction(doc, action, renames)));
    [...fresh, ...copies].forEach(rename);
    for (const [from, to] of renames) notes.renamedFields.push(`${from} → ${to}`);
  }
  return visible;
}

const newNotes = () => ({ renamedFields: [], copiedSignatures: 0, untaggedCopies: 0, xfaRemoved: false });

/** Data XFA menyimpan susunan halamannya sendiri; selama masih ada, Acrobat mengabaikan halaman yang kita ubah. */
function dropXfa(doc, notes) {
  const form = core.getCatalog(doc).get('AcroForm');
  if (!isDict(form) || nil(form.get('XFA'))) return;
  form.delete('XFA');
  notes.xfaRemoved = true;
}

/**
 * Susun ulang halaman dokumen di tempat. `sequence` berisi indeks halaman sekarang, atau rujukan halaman
 * baru yang belum ada di pohon. Indeks yang berulang menjadi salinan mandiri; yang tidak disebut dibuang.
 * Mengembalikan { pages, notes, gone }; `gone` = nomor objek halaman dan anotasi yang tidak dipakai lagi.
 */
function arrangePages(doc, sequence) {
  const before = pageRefs(doc).map((page) => (idOf(page) ? page : doc.addObject(page)));
  const notes = newNotes();
  const rules = labelRules(doc);
  const labels = rules.length ? sequence.map((s) => (typeof s === 'number' ? labelAt(rules, s) : NO_LABEL)) : null;

  const pages = sequence.map((s) => (typeof s === 'number' ? before[s] : s));
  const unique = [...new Map(pages.map((page) => [idOf(page), page])).values()];
  const uniqueIds = new Set(unique.map(idOf));
  const gone = [...new Map(before.filter((page) => !uniqueIds.has(idOf(page))).map((page) => [idOf(page), page])).values()];

  pushDownInherited(doc, unique);
  makeDestinationsExplicit(doc, before);
  const goneIds = gone.length ? removePages(doc, unique, gone) : [];
  const placed = new Set();
  const tags = unique.length < pages.length ? createTagCopier(doc) : null;
  const result = pages.map((page) => {
    if (placed.has(idOf(page))) return duplicatePage(doc, page, notes, tags);
    placed.add(idOf(page));
    return page;
  });
  tags?.finish();
  writePageTree(doc, result);
  if (labels) core.writePageLabelRules(doc, rulesFromLabels(labels));
  dropXfa(doc, notes);
  return { pages: result, notes, gone: goneIds };
}

/**
 * arrangePages() untuk dokumen yang langsung disimpan: objek yang dibuang dihapus sungguhan, supaya rujukan yang
 * terlewat tidak bisa menghidupkan isi halaman lama. Dokumen berjurnal memakai inPlace: jurnal tidak bisa
 * mengurungkan deleteObject().
 */
function restructurePages(doc, sequence) {
  const result = arrangePages(doc, sequence);
  for (const id of result.gone) doc.deleteObject(id);
  return result;
}

// ============================================================================
// 8. MENYALIN ANTAR-DOKUMEN
// ============================================================================
/**
 * Penyalin objek dari `src` ke `dst`. Rujukan diantrekan, bukan ditelusuri rekursif, sehingga rantai
 * sepanjang apa pun tersalin utuh dan setiap objek disalin tepat satu kali. `replace` memetakan nomor
 * objek sumber ke objek tujuan yang sudah ada; `structOffset` menggeser kunci tag (null = tag tidak ikut).
 */
function createCopier(dst, { replace = new Map(), structOffset = null } = {}) {
  const map = new Map(replace);
  const queue = [];
  const value = (v) => {
    if (nil(v)) return null;
    if (v.isIndirect()) {
      const id = v.asIndirect();
      if (!map.has(id)) {
        const exists = !nil(v.resolve());
        map.set(id, exists ? dst.createObject() : null);
        if (exists) queue.push(v);
      }
      return map.get(id);
    }
    if (v.isDictionary()) return dictionary(v);
    if (v.isArray()) return arrayOf(dst, itemsOf(v).map(value));
    return v; // angka, nama, dan string tidak terikat ke dokumen asalnya
  };
  const dictionary = (v, skip = null) => {
    const out = dst.newDictionary();
    for (const [key, item] of entriesOf(v)) {
      if (skip?.has(key)) continue;
      if ((key === 'StructParents' || key === 'StructParent') && isNum(item)) {
        if (structOffset !== null) out.put(key, item.asNumber() + structOffset);
      } else out.put(key, value(item));
    }
    return out;
  };
  const drain = () => {
    while (queue.length) {
      const from = queue.pop();
      const to = map.get(from.asIndirect());
      const isStream = from.isStream();
      const body = from.resolve();
      to.writeObject(body.isDictionary() ? dictionary(body, isStream ? LENGTH : null) : value(body));
      if (isStream) {
        const raw = from.readRawStream();
        to.writeRawStream(raw);
        core.destroyQuietly(raw);
      }
    }
  };
  return {
    /** Salinan `v` beserta semua yang dirujuknya. */
    copy: (v) => {
      const out = value(v);
      drain();
      return out;
    },
    /** Pasangan [kunci, salinan nilai] sebuah kamus, tanpa kunci di `skip`. */
    copyEntries: (dict, skip) => {
      const out = dictionary(dict, skip);
      drain();
      return entriesOf(out);
    },
  };
}

const FORM_FONT = /\/([^\s/[\]()<>{}%]+)(\s+[-+.\d]+\s+Tf)/g;

/** Sesuaikan formulir `src` sebelum digabung: nama kolom dan nama font yang bentrok diganti. */
function prepareFields(dst, src, notes) {
  const from = core.getCatalog(src).get('AcroForm');
  if (!isDict(from)) return;
  if (!nil(from.get('XFA'))) notes.xfaRemoved = true;
  if (!fieldRoots(src).length) return;

  const taken = new Set(fieldRoots(dst).map((field) => textOf(field.get('T'))));
  const renames = new Map();
  for (const field of fieldRoots(src)) {
    const name = textOf(field.get('T'));
    const unique = reserveName(name, taken);
    if (unique === name) continue;
    field.put('T', src.newString(unique));
    renames.set(name, unique);
    notes.renamedFields.push(`${name} → ${unique}`);
  }
  if (renames.size) {
    const pages = pageRefs(src);
    const rename = (action) => renameInAction(src, action, renames);
    eachActionOwner(src, pages, (owner) => eachActionSlot(owner, (holder, key) => eachAction(holder.get(key), rename)));
    for (const [, action] of readTree(core.getCatalog(src).get('Names', 'JavaScript'), 'Names')) eachAction(action, rename);
  }

  // DA dan Q di tingkat formulir hanya nilai bawaan; tulis di kolomnya karena dst bisa punya nilai lain.
  const to = core.getCatalog(dst).get('AcroForm');
  const fontRenames = new Map();
  const ownFonts = isDict(to) ? to.get('DR', 'Font') : null;
  const fonts = from.get('DR', 'Font');
  if (isDict(ownFonts) && isDict(fonts)) {
    const names = new Set([...entriesOf(ownFonts), ...entriesOf(fonts)].map(([key]) => key));
    const sameFont = (a, b) => nameOf(a.get('BaseFont')) === nameOf(b.get('BaseFont')) && String(a.get('Encoding')) === String(b.get('Encoding')) && nil(a.get('FontDescriptor'));
    for (const [key, font] of entriesOf(fonts)) {
      const other = ownFonts.get(key);
      if (!isDict(other) || !isDict(font) || sameFont(font, other)) continue;
      const unique = reserveName(key, names);
      fontRenames.set(key, unique);
      fonts.put(unique, font);
      fonts.delete(key);
    }
  }
  const defaultAppearance = from.get('DA');
  const align = numOf(from.get('Q'));
  for (const field of fieldRoots(src)) {
    if (nil(field.get('DA')) && !nil(defaultAppearance)) field.put('DA', defaultAppearance);
    if (nil(field.get('Q')) && align !== numOf(isDict(to) ? to.get('Q') : null)) field.put('Q', align);
  }
  if (fontRenames.size) {
    eachField(src, (field) => {
      const before = textOf(field.get('DA'));
      const after = before.replace(FORM_FONT, (whole, name, rest) => (fontRenames.has(name) ? `/${fontRenames.get(name)}${rest}` : whole));
      if (after !== before) field.put('DA', src.newString(after));
    });
  }
}

function appendFields(dst, src, copier) {
  const from = core.getCatalog(src).get('AcroForm');
  const fields = fieldRoots(src);
  if (!isDict(from) || !fields.length) return;
  const root = core.getCatalog(dst);
  if (!isDict(root.get('AcroForm'))) root.put('AcroForm', dst.addObject(dst.newDictionary()));
  const form = root.get('AcroForm');
  const push = (key, list) => {
    if (!list.length) return;
    if (!isArr(form.get(key))) form.put(key, dst.newArray());
    list.forEach((item) => form.get(key).push(copier.copy(item)));
  };
  if (!isArr(form.get('Fields'))) form.put('Fields', dst.newArray());
  push('Fields', fields);
  push('CO', itemsOf(from.get('CO')).filter(isDict));
  if (String(from.get('NeedAppearances')) === 'true') form.put('NeedAppearances', dst.newBoolean(true));
  if (isDict(from.get('DR'))) {
    if (!isDict(form.get('DR'))) form.put('DR', dst.newDictionary());
    const resources = form.get('DR');
    for (const [kind, group] of entriesOf(from.get('DR'))) {
      if (!isDict(group)) continue;
      if (!isDict(resources.get(kind))) resources.put(kind, dst.newDictionary());
      const target = resources.get(kind);
      for (const [key, item] of entriesOf(group)) if (nil(target.get(key))) target.put(key, copier.copy(item));
    }
  }
}

function appendLayers(dst, src, copier) {
  const from = core.getCatalog(src).get('OCProperties');
  if (!isDict(from)) return;
  const root = core.getCatalog(dst);
  if (!isDict(root.get('OCProperties'))) {
    root.put('OCProperties', copier.copy(from));
    return;
  }
  const to = root.get('OCProperties');
  if (!isDict(to.get('D'))) to.put('D', dst.newDictionary());
  const config = to.get('D');
  const push = (holder, key, list) => {
    if (!list.length) return;
    if (!isArr(holder.get(key))) holder.put(key, dst.newArray());
    list.forEach((item) => holder.get(key).push(copier.copy(item)));
  };
  const source = from.get('D');
  const listed = (key) => new Set(itemsOf(isDict(source) ? source.get(key) : null).map(idOf));
  const [on, off] = [listed('ON'), listed('OFF')];
  const hiddenByDefault = isDict(source) && nameOf(source.get('BaseState')) === 'OFF';
  const groups = itemsOf(from.get('OCGs')).filter(isDict);
  const visible = (group) => (hiddenByDefault ? on.has(idOf(group)) : !off.has(idOf(group)));
  push(to, 'OCGs', groups);
  // Ditulis di ON dan OFF sekaligus supaya benar apa pun keadaan awal (BaseState) dokumen tujuan.
  push(config, 'ON', groups.filter(visible));
  push(config, 'OFF', groups.filter((group) => !visible(group)));
  for (const key of ['Order', 'RBGroups', 'Locked', 'AS']) push(config, key, itemsOf(isDict(source) ? source.get(key) : null));
}

function appendNames(dst, src, copier, key, unique) {
  const pairs = readTree(core.getCatalog(src).get('Names', key), 'Names');
  if (!pairs.length) return;
  const existing = readTree(core.getCatalog(dst).get('Names', key), 'Names');
  const taken = new Set(existing.map(([k]) => textOf(k)));
  const added = pairs.map(([k, v]) => {
    const name = textOf(k);
    if (!taken.has(name)) {
      taken.add(name);
      return [k, copier.copy(v)];
    }
    return [dst.newString(unique(name, taken)), copier.copy(v)];
  });
  writeNamesEntry(dst, key, [...existing, ...added]);
}

/** Pohon tag `src` menjadi lanjutan pohon tag `dst`. Dipanggil dua tahap karena elemen dan halaman saling merujuk. */
function prepareTags(dst, src) {
  const from = structTree(src);
  if (!from || !structKids(from).length) return null;
  const root = core.getCatalog(dst);
  let to = structTree(dst);
  if (!to) {
    const dict = dst.newDictionary();
    dict.put('Type', dst.newName('StructTreeRoot'));
    root.put('StructTreeRoot', dst.addObject(dict));
    to = root.get('StructTreeRoot');
  } else if (!idOf(to)) {
    root.put('StructTreeRoot', dst.addObject(to));
    to = root.get('StructTreeRoot');
  }
  const keys = readTree(to.get('ParentTree'), 'Nums').map(([k]) => k.asNumber());
  const offset = Math.max(numOf(to.get('ParentTreeNextKey')), keys.reduce((max, k) => Math.max(max, k + 1), 0));

  // Nama peran, kelas, dan ID yang sama tetapi berbeda arti diganti di sisi `src`.
  const clash = (key, same) => {
    const own = to.get(key);
    const other = from.get(key);
    const renames = new Map();
    if (!isDict(own) || !isDict(other)) return renames;
    const taken = new Set([...entriesOf(own), ...entriesOf(other)].map(([k]) => k));
    for (const [k, v] of entriesOf(other)) {
      if (nil(own.get(k)) || same(own.get(k), v)) continue;
      renames.set(k, reserveName(k, taken));
      other.put(renames.get(k), v);
      other.delete(k);
    }
    return renames;
  };
  const roles = clash('RoleMap', (a, b) => nameOf(a) === nameOf(b));
  const printed = (doc, o) => String(isArr(o) ? cloneArray(doc, o) : cloneDict(doc, o));
  const classes = clash('ClassMap', (a, b) => printed(dst, a) === printed(src, b));
  const ownIds = new Set(readTree(to.get('IDTree'), 'Names').map(([k]) => textOf(k)));
  const ids = readTree(from.get('IDTree'), 'Names');
  const idSuffix = ids.some(([k]) => ownIds.has(textOf(k))) ? `-${offset}` : '';
  if (roles.size || classes.size || idSuffix) renameTagNames(src, from, roles, classes, idSuffix);
  return { from, to, offset, idSuffix };
}

function renameTagNames(src, tree, roles, classes, idSuffix) {
  const seen = new Set();
  const pending = structKids(tree).filter(isElement);
  const withSuffix = (id) => src.newString(textOf(id) + idSuffix);
  while (pending.length) {
    const elem = pending.pop();
    const id = idOf(elem);
    if (id && seen.has(id)) continue;
    seen.add(id);
    const role = nameOf(elem.get('S'));
    if (roles.has(role)) elem.put('S', src.newName(roles.get(role)));
    if (classes.size && !nil(elem.get('C'))) {
      const list = isArr(elem.get('C')) ? itemsOf(elem.get('C')) : [elem.get('C')];
      elem.put('C', arrayOf(src, list.map((c) => (classes.has(nameOf(c)) ? src.newName(classes.get(nameOf(c))) : c))));
    }
    if (idSuffix) {
      if (!nil(elem.get('ID'))) elem.put('ID', withSuffix(elem.get('ID')));
      const attributes = isArr(elem.get('A')) ? itemsOf(elem.get('A')) : [elem.get('A')];
      for (const attribute of attributes.filter(isDict)) {
        const headers = attribute.get('Headers');
        if (isArr(headers)) attribute.put('Headers', arrayOf(src, itemsOf(headers).map(withSuffix)));
      }
    }
    pending.push(...structKids(elem).filter(isElement));
  }
}

function appendTags(dst, src, copier, { from, to, offset, idSuffix }) {
  const language = core.getCatalog(src).get('Lang');
  const differs = !nil(language) && textOf(language) !== textOf(core.getCatalog(dst).get('Lang'));
  const added = structKids(from).map((kid) => {
    const copy = copier.copy(kid);
    if (differs && isDict(copy) && nil(copy.get('Lang'))) copy.put('Lang', language);
    return copy;
  });
  to.put('K', arrayOf(dst, [...structKids(to), ...added]));
  const parents = readTree(from.get('ParentTree'), 'Nums').map(([k, v]) => [dst.newInteger(k.asNumber() + offset), copier.copy(v)]);
  const next = parents.reduce((max, [k]) => Math.max(max, k.asNumber() + 1), offset);
  to.put('ParentTree', dst.addObject(buildTree(dst, 'Nums', [...readTree(to.get('ParentTree'), 'Nums'), ...parents])));
  to.put('ParentTreeNextKey', next);
  const ids = readTree(from.get('IDTree'), 'Names').map(([k, v]) => [idSuffix ? dst.newString(textOf(k) + idSuffix) : k, copier.copy(v)]);
  if (ids.length) to.put('IDTree', dst.addObject(buildTree(dst, 'Names', [...readTree(to.get('IDTree'), 'Names'), ...ids])));
  for (const key of ['RoleMap', 'ClassMap']) {
    const other = from.get(key);
    if (!isDict(other)) continue;
    if (!isDict(to.get(key))) to.put(key, dst.newDictionary());
    for (const [k, v] of entriesOf(other)) if (nil(to.get(key).get(k))) to.get(key).put(k, copier.copy(v));
  }
  const spaces = itemsOf(from.get('Namespaces'));
  if (spaces.length) to.put('Namespaces', arrayOf(dst, [...itemsOf(to.get('Namespaces')), ...spaces.map(copier.copy)]));
}

const isTagged = (doc) => String(core.getCatalog(doc).get('MarkInfo', 'Marked')) === 'true' && structTree(doc) !== null;

const uniqueFileName = (name, taken) => {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let unique = name;
  for (let n = 2; taken.has(unique); n++) unique = `${base} (${n})${ext}`;
  taken.add(unique);
  return unique;
};

/**
 * Siapkan pemindahan halaman `src` ke `dst`: tujuan, nama kolom, dan tag `src` disesuaikan dulu supaya tidak
 * bentrok. `mapped` = pasangan [objek src, objek dst] untuk rujukan yang sudah punya padanan. Setelah halamannya
 * disalin, panggil finish() untuk membawa formulir, layer, lampiran, skrip, dan tagnya. `src` ikut berubah.
 */
function startTransfer(dst, src, srcPages, { mapped = [], tagged = isTagged(dst) } = {}) {
  const notes = newNotes();
  const dstRoot = core.getCatalog(dst);
  const srcRoot = core.getCatalog(src);
  const bothTagged = tagged && isTagged(src);
  notes.tagsMixed = tagged !== isTagged(src);

  makeDestinationsExplicit(src, srcPages, { namesToo: true });
  dropXfa(dst, notes);
  prepareFields(dst, src, notes);
  const tags = prepareTags(dst, src);

  const replace = new Map([[idOf(srcRoot.get('Pages')), dstRoot.get('Pages')]]);
  const rootId = idOf(src.getTrailer().get('Root'));
  if (rootId) replace.set(rootId, dst.getTrailer().get('Root'));
  if (tags && idOf(tags.from)) replace.set(idOf(tags.from), tags.to);
  // Butir teratas daftar isi dijalin ulang oleh pemanggil, jadi kamus Outlines milik src tidak perlu ikut.
  if (idOf(srcRoot.get('Outlines'))) replace.set(idOf(srcRoot.get('Outlines')), null);
  for (const [from, to] of mapped) replace.set(idOf(from), to);
  const copier = createCopier(dst, { replace, structOffset: tags ? tags.offset : null });

  const finish = () => {
    appendFields(dst, src, copier);
    appendLayers(dst, src, copier);
    appendNames(dst, src, copier, 'EmbeddedFiles', uniqueFileName);
    appendNames(dst, src, copier, 'JavaScript', reserveName);
    if (tags) appendTags(dst, src, copier, tags);
    if (structTree(dst)) {
      const info = dst.newDictionary();
      info.put('Marked', dst.newBoolean(bothTagged));
      dstRoot.put('MarkInfo', info);
    }
    for (const key of ['Threads', 'AF']) {
      const list = itemsOf(srcRoot.get(key)).filter(isDict);
      if (list.length) dstRoot.put(key, arrayOf(dst, [...itemsOf(dstRoot.get(key)), ...list.map(copier.copy)]));
    }
    const version = src.getVersion();
    if (version > dst.getVersion() && version < 100) dstRoot.put('Version', dst.newName(`${Math.floor(version / 10)}.${version % 10}`));
  };
  return { copier, notes, finish };
}

/**
 * Tambahkan SELURUH halaman `src` ke akhir `dst` beserta komentar, tautan, formulir, daftar isi, layer,
 * lampiran, label, dan tag. Argumen dan hasil dasarnya sama dengan core.appendDocument; `src` berubah dan
 * harus dibuang setelahnya.
 */
function appendDocument(dst, src, { bookmarkTitle = null } = {}) {
  const dstRoot = core.getCatalog(dst);
  const dstPages = flattenPages(dst);
  const srcPages = flattenPages(src);
  const firstPage = dstPages.length;
  const dstLabels = labelRules(dst);
  const srcLabels = labelRules(src);

  const { copier, notes, finish } = startTransfer(dst, src, srcPages);
  const newPages = srcPages.map(copier.copy);
  writePageTree(dst, [...dstPages, ...newPages]);
  finish();

  const outlines = core.getCatalog(src).get('Outlines');
  let items = isDict(outlines) ? outlineSiblings(outlines, new Set()).map(copier.copy) : [];
  if (bookmarkTitle) {
    const wrapper = newOutlineItem(dst, bookmarkTitle, newPages[0]);
    linkSiblings(dst, wrapper, items, false);
    items = [wrapper];
  }
  if (items.length) {
    const own = isDict(dstRoot.get('Outlines')) ? outlineSiblings(dstRoot.get('Outlines'), new Set()) : [];
    setOutlineItems(dst, [...own, ...items]);
  }

  if (srcLabels.length || dstLabels.length) {
    const shifted = (srcLabels.length ? srcLabels : [PLAIN_LABELS]).map((rule) => ({ ...rule, start: rule.start + firstPage }));
    core.writePageLabelRules(dst, [...(dstLabels.length ? dstLabels : [PLAIN_LABELS]).filter((rule) => rule.start < firstPage), ...shifted]);
  }
  return { firstPage, pageCount: newPages.length, bookmarkCount: items.length, renamedFields: notes.renamedFields, notes };
}

// Kunci yang melekat pada tempat halaman di dokumen dan bagian interaktifnya, bukan pada isinya.
const PLACE_KEYS = new Set(['Type', 'Parent', 'Annots', 'AA', 'B', 'Dur', 'Trans', 'Tabs', 'PresSteps', 'PZ', 'DPart']);

/** Komentar bersidik sama di halaman yang sama adalah komentar yang sama, misalnya dari cadangan dokumen ini. */
const commentKey = (annot) =>
  JSON.stringify([nameOf(annot.get('Subtype')), textOf(annot.get('T')), textOf(annot.get('Contents')), numbersOf(annot.get('Rect')).map(Math.round), numbersOf(annot.get('C'))]);

/**
 * Pilih anotasi halaman baru yang ikut ke halaman lama, yang anotasinya (`own`) semuanya tetap ada. Komentar ikut;
 * tautan dan kolom hanya bila halaman lama tidak punya, supaya tidak bertumpuk. `twins` = [baru, lama] yang sama.
 */
function selectIncoming(src, own, incoming) {
  const typeOf = (annot) => nameOf(annot.get('Subtype'));
  const ownTypes = new Set(own.map(typeOf));
  const ownComments = new Map(own.map((annot) => [commentKey(annot), annot]));
  const names = new Set(own.map((annot) => textOf(annot.get('NM'))).filter(Boolean));
  const twins = [];
  const same = new Set();
  const keep = incoming.filter((annot) => {
    if (typeOf(annot) === 'Link' || typeOf(annot) === 'Widget') return !ownTypes.has(typeOf(annot));
    const twin = typeOf(annot) === 'Popup' ? null : ownComments.get(commentKey(annot));
    if (!twin) return true;
    twins.push([annot, twin]);
    same.add(idOf(annot));
    return false;
  });
  const left = keep.filter((annot) => typeOf(annot) !== 'Popup' || !same.has(idOf(annot.get('Parent'))));
  for (const annot of left) {
    const name = textOf(annot.get('NM'));
    if (name) annot.put('NM', src.newString(reserveName(name, names)));
  }
  const leftOut = new Set(incoming.map(typeOf).filter((type) => (type === 'Link' || type === 'Widget') && ownTypes.has(type)));
  return { keep: left, twins, leftOut };
}

/**
 * Ganti isi halaman `targets[i]` dengan halaman ke-i milik `src`, seperti Replace Pages di Acrobat: komentar,
 * tautan, kolom formulir, dan tujuan daftar isi halaman lama tetap ada, komentar halaman baru ikut.
 * Mengembalikan { notes, gone, reshaped, leftOut }: `gone` true bila ada isi lama yang dilepas, `reshaped` dan
 * `leftOut` berisi nomor halaman mulai dari 1.
 */
function replacePages(dst, src, targets) {
  const tagged = isTagged(dst);
  const dstPages = flattenPages(dst);
  const srcPages = flattenPages(src);
  const number = new Map(dstPages.map((page, i) => [idOf(page), i + 1]));
  const gone = targets.some((page) => !nil(page.get('Contents')));
  const shape = (page) => [...(rectOf(page.get('CropBox')) || rectOf(page.get('MediaBox')) || []), rotationOf(page), numOf(page.get('UserUnit'), 1)];
  const reshaped = [];
  const leftOut = { Link: [], Widget: [] };
  const mapped = srcPages.map((page, i) => [page, targets[i]]);
  const removed = [];
  srcPages.forEach((page, i) => {
    const own = annotsOf(targets[i]);
    const incoming = annotsOf(page);
    const picked = selectIncoming(src, own, incoming);
    const kept = new Set(picked.keep.map(idOf));
    removed.push(...incoming.filter((annot) => !kept.has(idOf(annot))));
    mapped.push(...picked.twins);
    picked.leftOut.forEach((type) => leftOut[type].push(number.get(idOf(targets[i]))));
    setAnnots(src, page, picked.keep);
    const [before, after] = [shape(targets[i]), shape(page)];
    if (own.length && before.some((v, k) => Math.abs(v - after[k]) > 2)) reshaped.push(number.get(idOf(targets[i])));
  });
  detachFromTags(src, removed);
  pruneFields(src, new Set(removed.map(idOf)));
  // Bagian yang menyangkut seluruh file asal, bukan isi halamannya; skrip hanya dibutuhkan kolom yang ikut.
  for (const key of ['Outlines', 'Threads', 'AF']) core.getCatalog(src).delete(key);
  writeNamesEntry(src, 'EmbeddedFiles', []);
  if (!fieldRoots(src).length) writeNamesEntry(src, 'JavaScript', []);

  const targetIds = new Set(targets.map(idOf));
  pruneTags(dst, dstPages.filter((page) => !targetIds.has(idOf(page))), [], new Set(), targets);
  const { copier, notes, finish } = startTransfer(dst, src, srcPages, { mapped, tagged });
  srcPages.forEach((page, i) => {
    const target = targets[i];
    for (const [key] of entriesOf(target)) if (!PLACE_KEYS.has(key)) target.delete(key);
    for (const [key, value] of copier.copyEntries(page, PLACE_KEYS)) target.put(key, value);
    setAnnots(dst, target, [...annotsOf(target), ...annotsOf(page).map(copier.copy)]);
  });
  finish();
  return { notes, gone, reshaped, leftOut };
}

function flattenPages(doc) {
  const pages = pageRefs(doc).map((page) => (idOf(page) ? page : doc.addObject(page)));
  pushDownInherited(doc, pages);
  writePageTree(doc, pages);
  return pages;
}

// ============================================================================
// 9. TAMPILAN ANOTASI, TANDA TANGAN, DAN KLAIM STANDAR
// ============================================================================
const IDENTITY = [1, 0, 0, 1, 0, 0];
/** Matriks gabungan: terapkan `a` dulu, baru `b`. */
const concat = (a, b) => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];
const applyTo = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

function transformRect(m, [x0, y0, x1, y1]) {
  const points = [applyTo(m, x0, y0), applyTo(m, x1, y0), applyTo(m, x1, y1), applyTo(m, x0, y1)];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function rectOf(o) {
  const v = numbersOf(o);
  return v.length < 4 ? null : [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
}

const matrixOf = (o) => (isArr(o) && o.length === 6 ? numbersOf(o) : IDENTITY);
// Matriks skala kecil butuh ketelitian lebih dari 4 desimal supaya isi lembar besar tidak bergeser.
const matrixOps = (m) => `${m.map((v) => String(+v.toFixed(7))).map((v) => (v.includes('e') ? '0' : v)).join(' ')} cm`;

/** Operator yang menggambar tampilan normal anotasi di ruang halaman (ISO 32000-1, 12.5.5). '' bila tidak ada yang terlihat. */
function appearanceOps(doc, pageObj, annot) {
  const flags = numOf(annot.get('F'));
  const subtype = nameOf(annot.get('Subtype'));
  const printOnly = (flags & 32) !== 0 && (flags & 4) !== 0;
  if (subtype === 'Popup' || flags & 2 || (flags & 32 && !printOnly)) return '';
  let look = isDict(annot.get('AP')) ? annot.get('AP').get('N') : null;
  if (isDict(look) && !look.isStream()) look = nameOf(annot.get('AS')) ? look.get(nameOf(annot.get('AS'))) : null;
  if (nil(look) || !look.isStream()) return '';
  const rect = rectOf(annot.get('Rect'));
  const bbox = rectOf(look.get('BBox'));
  if (!rect || !bbox) return '';
  const box = transformRect(matrixOf(look.get('Matrix')), bbox);
  const [w, h] = [box[2] - box[0], box[3] - box[1]];
  if (!(w > 0 && h > 0 && rect[2] > rect[0] && rect[3] > rect[1])) return '';
  const sx = (rect[2] - rect[0]) / w;
  const sy = (rect[3] - rect[1]) / h;
  look.put('Type', doc.newName('XObject'));
  look.put('Subtype', doc.newName('Form')); // sebagian pembuat PDF menghilangkannya, padahal wajib untuk operator Do
  const name = core.addPageResource(doc, pageObj, 'XObject', look, 'PSAp');
  const draw = `q ${matrixOps([sx, 0, 0, sy, rect[0] - box[0] * sx, rect[1] - box[1] * sy])} /${name} Do Q`;
  const layer = annot.get('OC');
  return isDict(layer) && idOf(layer) ? `/OC /${core.addPageResource(doc, pageObj, 'Properties', layer, 'PSOc')} BDC ${draw} EMC` : draw;
}

const hasLook = (annot) => isDict(annot.get('AP')) && !nil(annot.get('AP').get('N'));
const isSignatureField = (annot) => nameOf(annot.get('Subtype')) === 'Widget' && nameOf(annot.getInheritable('FT')) === 'Sig';

/** Beri kolom tanda tangan yang belum diisi tampilan berupa latar dan bingkainya saja. */
function drawSignatureBox(doc, annot) {
  const rect = rectOf(annot.get('Rect'));
  const style = annot.get('MK');
  if (!rect || !isDict(style) || isSignedField(annot)) return;
  const paint = (key, operators) => {
    const color = numbersOf(style.get(key));
    return operators[color.length] ? `${color.map(core.num).join(' ')} ${operators[color.length]}` : '';
  };
  const [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
  const line = isDict(annot.get('BS')) ? numOf(annot.get('BS').get('W'), 1) : 1;
  const box = (inset) => `${[inset, inset, w - 2 * inset, h - 2 * inset].map(core.num).join(' ')} re`;
  const fill = paint('BG', { 1: 'g', 3: 'rg', 4: 'k' });
  const stroke = line > 0 ? paint('BC', { 1: 'G', 3: 'RG', 4: 'K' }) : '';
  if (!fill && !stroke) return;
  const form = doc.newDictionary();
  form.put('Type', doc.newName('XObject'));
  form.put('Subtype', doc.newName('Form'));
  form.put('BBox', arrayOf(doc, [0, 0, w, h]));
  const look = doc.newDictionary();
  look.put('N', doc.addStream(`${fill && `${fill} ${box(0)} f`}\n${stroke && `${stroke} ${core.num(line)} w ${box(line / 2)} S`}`, form));
  annot.put('AP', look);
}

/**
 * MuPDF menimpa kolom tanda tangan yang belum diisi, juga kolom cap waktu, dengan cap merah "SIGN" yang bukan isi
 * dokumen. Supaya tampilan aslinya yang tergambar, kolom itu disajikan sebagai stempel. Hanya untuk dokumen yang
 * tidak akan disimpan.
 */
function hideSignMarks(doc, pageObj) {
  for (const annot of annotsOf(pageObj).filter(isSignatureField)) {
    const value = annot.getInheritable('V');
    if (isDict(value) && ['', 'Sig'].includes(nameOf(value.get('Type')))) continue;
    if (!hasLook(annot)) drawSignatureBox(doc, annot);
    if (hasLook(annot)) annot.put('Subtype', doc.newName('Stamp'));
    else annot.put('F', numOf(annot.get('F')) | 2); // stempel tanpa tampilan akan digambar MuPDF sebagai "DRAFT"
  }
}

/** Lepaskan anotasi dari pohon tag supaya objeknya tidak ikut tersimpan setelah dihapus dari halaman. */
function detachFromTags(doc, annots) {
  const tree = structTree(doc);
  const keys = new Set(annots.map((a) => a.get('StructParent')).filter(isNum).map((k) => k.asNumber()));
  if (!tree || !keys.size) return;
  const ids = new Set(annots.map(idOf));
  const entries = readTree(tree.get('ParentTree'), 'Nums');
  for (const [k, elem] of entries) {
    if (!keys.has(k.asNumber()) || !isDict(elem)) continue;
    const left = structKids(elem).filter((kid) => !(isDict(kid) && isObjectRef(kid) && ids.has(idOf(kid.get('Obj')))));
    if (left.length) elem.put('K', arrayOf(doc, left));
    else elem.delete('K');
  }
  tree.put('ParentTree', doc.addObject(buildTree(doc, 'Nums', entries.filter(([k]) => !keys.has(k.asNumber())))));
}

/**
 * Menulis ulang file membuat tanda tangan digital tidak sah. Daripada meninggalkan kolom yang akan
 * dilaporkan "tidak valid", tampilannya dijadikan isi halaman dan data tanda tangannya dilepas.
 */
function flattenSignatures(doc) {
  const signed = signedFields(doc);
  if (!signed.size) return false;
  const removed = [];
  for (const page of pageRefs(doc)) {
    const annots = annotsOf(page);
    const mine = annots.filter((annot) => signed.has(idOf(annot)));
    if (!mine.length) continue;
    const ops = mine.map((annot) => appearanceOps(doc, page, annot)).filter(Boolean);
    if (ops.length) {
      const contents = page.get('Contents');
      // core.appendOverlayStream memanggil resolve() pada isi yang hanya satu aliran; lihat cloneDict().
      if (!nil(contents) && contents.isStream()) page.put('Contents', arrayOf(doc, [contents]));
      core.appendOverlayStream(doc, page, ops.join('\n'));
    }
    setAnnots(doc, page, annots.filter((annot) => !signed.has(idOf(annot))));
    removed.push(...mine);
  }
  detachFromTags(doc, removed);
  pruneFields(doc, signed);
  const root = core.getCatalog(doc);
  root.delete('DSS');
  if (isDict(root.get('AcroForm'))) root.get('AcroForm').delete('SigFlags');
  return true;
}

/** Hak tambahan Adobe Reader dan sertifikasi terikat pada byte file asal; setelah ditulis ulang hanya memicu peringatan. */
const dropUsageRights = (doc) => core.getCatalog(doc).delete('Perms');

const CLAIM_NAMES = { pdfaid: 'PDF/A', pdfuaid: 'PDF/UA', pdfxid: 'PDF/X', pdfx: 'PDF/X' };
const CLAIM_KEYS = '(?:part|conformance|amd|corr|rev|GTS_PDFXVersion|GTS_PDFXConformance)';
const CLAIM_ATTRIBUTE = new RegExp(`\\s+(pdfaid|pdfuaid|pdfxid|pdfx):${CLAIM_KEYS}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'g');
const CLAIM_ELEMENT = new RegExp(`<(pdfaid|pdfuaid|pdfxid|pdfx):(${CLAIM_KEYS})\\b[^>]*>[\\s\\S]*?</\\1:\\2>`, 'g');

/** Hapus pernyataan "sesuai PDF/A" dan sejenisnya dari metadata. Mengembalikan nama standar yang dihapus. */
function dropConformanceClaims(doc, only = null) {
  const claims = new Set();
  const meta = core.getCatalog(doc).get('Metadata');
  if (!nil(meta) && meta.isStream()) {
    const before = readStreamBytes(meta).toString('utf8');
    const strip = (whole, prefix) => {
      if (only && !only.includes(CLAIM_NAMES[prefix])) return whole;
      claims.add(CLAIM_NAMES[prefix]);
      return '';
    };
    const after = before.replace(CLAIM_ATTRIBUTE, strip).replace(CLAIM_ELEMENT, strip);
    if (after !== before) meta.writeStream(Buffer.from(after, 'utf8'));
  }
  const info = doc.getTrailer().get('Info');
  if (isDict(info) && (!only || only.includes('PDF/X'))) {
    for (const key of ['GTS_PDFXVersion', 'GTS_PDFXConformance']) {
      if (nil(info.get(key))) continue;
      claims.add('PDF/X');
      info.delete(key);
    }
  }
  return [...claims];
}

// ============================================================================
// 10. MEMBUKA & MENYIMPAN
// ============================================================================
function requirePages(doc, name) {
  let total = 0;
  try {
    total = doc.countPages();
  } catch {
    total = 0;
  }
  if (total > 0) return doc;
  core.destroyQuietly(doc);
  throw new PagesError(`"${name}" rusak: tidak ada halaman yang bisa dibaca.`, { code: 'INVALID' });
}

const openPdf = (mupdf, filePath, password, options) => requirePages(core.openAuthenticatedPdf(mupdf, filePath, password, options), path.basename(filePath));

const quoted = (filePath) => `"${path.basename(String(filePath))}"`;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const repairedWarning = (label) => `${capital(label)} rusak dan diperbaiki otomatis. Periksa apakah semua halamannya lengkap.`;

/**
 * Formulir XFA dinamis hanya berisi satu halaman "Please wait…"; halaman sebenarnya dibentuk Adobe Acrobat saat
 * dibuka. Menyusun ulang halamannya berarti kehilangan seluruh formulir, jadi ditolak.
 */
function refuseDynamicForm(doc, label) {
  const root = core.getCatalog(doc);
  if (String(root.get('NeedsRendering')) !== 'true' || nil(root.get('AcroForm', 'XFA'))) return;
  const reason = 'adalah formulir XFA dinamis yang halamannya baru dibentuk saat dibuka di Adobe Acrobat, jadi tidak bisa diolah di sini';
  throw new PagesError(`${capital(label)} ${reason}. Cetak dulu menjadi PDF biasa dari Acrobat.`, { code: 'DYNAMIC_FORM' });
}

const countAnnots = (doc) => pageRefs(doc).reduce((sum, page) => sum + annotsOf(page).length, 0);

/**
 * Telusuri semua objek yang terjangkau dari trailer, tanpa rekursi. `streams` = aliran yang datanya ada,
 * `broken` = kamus aliran yang datanya hilang, `depth` = kedalaman rantai rujukan terpanjang.
 */
function surveyObjects(doc) {
  const trailer = doc.getTrailer();
  const encryptId = idOf(trailer.get('Encrypt')); // /Length di kamus enkripsi adalah panjang kunci, bukan aliran
  const found = { live: new Set(), streams: 0, broken: 0, depth: 0 };
  const pending = [[trailer, 0]];
  while (pending.length) {
    const [o, depth] = pending.pop();
    const id = idOf(o);
    if (id) {
      if (found.live.has(id)) continue;
      found.live.add(id);
      if (o.isStream()) found.streams++;
      else if (id !== encryptId && o.isDictionary() && isNum(o.get('Length'))) found.broken++;
    }
    found.depth = Math.max(found.depth, depth);
    // Ditumpuk terbalik supaya urutannya sama dengan penelusuran MuPDF, sehingga kedalamannya juga sama.
    const children = o.isArray() ? itemsOf(o) : entriesOf(o).map(([, v]) => v);
    for (let i = children.length - 1; i >= 0; i--) {
      const v = children[i];
      if (!nil(v) && (v.isIndirect() || v.isDictionary() || v.isArray())) pending.push([v, depth + 1]);
    }
  }
  return found;
}

/** Buka lagi hasil di memori: jumlah halaman, anotasi, dan aliran datanya harus sama persis. */
function isIntact(mupdf, bytes, password, expected) {
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (doc.needsPassword()) doc.authenticatePassword(String(password));
    const { streams, broken } = surveyObjects(doc);
    return doc.countPages() === expected.pages && countAnnots(doc) === expected.annots && streams === expected.streams && broken === expected.broken;
  } catch (err) {
    core.reportError('pdf-pages-engine, pemeriksaan hasil', err);
    return false;
  } finally {
    core.destroyQuietly(doc);
  }
}

// MuPDF menandai objek secara rekursif (garbage=1 ke atas): pada ribuan halaman yang saling bertautan atau daftar
// isi yang sangat panjang tumpukannya habis, dan setelah itu mesinnya tidak bisa dipakai lagi.
const MAX_MARK_DEPTH = 4000;

/** Rapatkan nomor objek dari salinan yang baru dibuka. Null bila gagal; file yang belum dirapatkan tetap benar. */
function compactBytes(mupdf, bytes, password) {
  let doc = null;
  let buf = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (doc.needsPassword()) doc.authenticatePassword(String(password));
    buf = doc.saveToBuffer('garbage=2,compress');
    return Buffer.from(buf.asUint8Array());
  } catch (err) {
    core.reportError('pdf-pages-engine, merapatkan file', err);
    return null;
  } finally {
    core.destroyQuietly(buf, doc);
  }
}

/**
 * Serialkan dan periksa hasilnya sebelum menyentuh disk.
 *
 * Objek yang tidak terpakai dibuang di sini, bukan oleh MuPDF: garbage=2 ke atas menomori ulang objek, dan pada
 * dokumen yang sudah disentuh hal itu bisa menulis gambar atau tampilan anotasi TANPA datanya (halaman menjadi
 * kosong tanpa pesan apa pun). Merapatkan nomor baru aman bila dilakukan pada salinan yang baru dibuka.
 */
function serializeVerified(mupdf, doc, password, { allowIncremental = true, ...options } = {}) {
  const appends = allowIncremental && core.hasDigitalSignatures(doc) && doc.canBeSavedIncrementally();
  const { live, streams, broken, depth } = surveyObjects(doc);
  const total = doc.countObjects();
  if (!appends) for (let n = total - 1; n > 0; n--) if (!live.has(n)) doc.deleteObject(n);
  const expected = { pages: doc.countPages(), annots: countAnnots(doc), streams, broken };
  const result = core.serializePdf(doc, { ...options, allowIncremental: appends, garbage: 0 });
  if (!isIntact(mupdf, result.bytes, password, expected)) {
    throw new PagesError('Hasil tidak lolos pemeriksaan akhir, jadi tidak disimpan. File asli tidak berubah.', { code: 'VERIFY_FAILED' });
  }
  const emptySlots = (total - live.size) * 20; // setiap nomor kosong tetap memakan 20 byte di tabel rujukan
  if (!appends && depth <= MAX_MARK_DEPTH && emptySlots > result.bytes.length / 20) {
    const compact = compactBytes(mupdf, result.bytes, password);
    if (compact && compact.length < result.bytes.length && isIntact(mupdf, compact, password, expected)) result.bytes = compact;
  }
  return result;
}

function writeOutput(outputPath, fallbackPath, bytes) {
  return readable(() => {
    const target = core.resolveSavePath(outputPath, fallbackPath);
    core.writeFileAtomically(target, bytes);
    return target;
  });
}

/** Simpan dokumen dan kembalikan field baku hasil engine. */
function saveDocument(mupdf, doc, { password = '', outputPath, fallbackPath, warnings = [], ...options }) {
  const { bytes, warnings: saveWarnings } = serializeVerified(mupdf, doc, password, options);
  const target = writeOutput(outputPath, fallbackPath, bytes);
  const all = [...new Set([...warnings, ...saveWarnings])];
  return { outputPath: target, outputFileName: path.basename(target), outputSize: bytes.length, ...(all.length ? { warnings: all } : {}) };
}

const pagesFromRange = (text, total) => readable(() => core.parsePageRange(text, total));
const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
const isIdentity = (pages, total) => pages.length === total && pages.every((p, i) => p === i);

function listSome(items, max = 5) {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')}, dan ${items.length - max} lainnya`;
}

/** "a", "a dan b", atau "a, b, dan c". */
const joinAnd = (items) => (items.length < 3 ? items.join(' dan ') : `${items.slice(0, -1).join(', ')}, dan ${items.at(-1)}`);

function notesToWarnings(notes) {
  const out = [];
  if (notes.renamedFields.length) out.push(`Kolom formulir yang namanya sama diganti namanya supaya isinya tidak tercampur: ${listSome(notes.renamedFields)}.`);
  if (notes.copiedSignatures) out.push('Tanda tangan digital di halaman yang digandakan hanya tersalin sebagai gambar, bukan tanda tangan baru.');
  if (notes.untaggedCopies) out.push(`${notes.untaggedCopies} halaman salinan tidak punya tag aksesibilitas lengkap, jadi sebagian isinya mungkin dilewati pembaca layar.`);
  if (notes.xfaRemoved) out.push('Data formulir XFA dihapus karena tidak cocok lagi dengan halaman yang berubah; kolom formulir biasa tetap ada.');
  return out;
}

/** Yang berubah pada halaman file lain begitu dipindahkan ke `doc`; semuanya harus diketahui pengguna. */
function admitSource(doc, src, label) {
  refuseDynamicForm(src, label);
  const warnings = [];
  if (src.wasRepaired()) warnings.push(repairedWarning(label));
  if (core.isEncrypted(src) && !core.isEncrypted(doc)) warnings.push(`Halaman dari ${label} tidak lagi diproteksi password setelah masuk ke dokumen ini.`);
  if (flattenSignatures(src)) warnings.push(`Tanda tangan digital dari ${label} hanya ikut sebagai gambar.`);
  return warnings;
}

/** Dokumen yang kemasukan halaman lain belum tentu masih memenuhi standar yang dinyatakannya. */
function claimsAfterMixing(doc) {
  const claims = dropConformanceClaims(doc);
  return claims.length ? [`Keterangan ${claims.join(' dan ')} dihapus karena halaman dari file lain belum tentu memenuhi standar itu.`] : [];
}

/**
 * Tambahkan halaman `pages` milik `src` ke akhir `doc`. Label dokumen tidak bergeser dan halaman barunya tidak
 * berlabel. Dengan `pagesOnly`, daftar isi dan lampiran file asalnya tidak ikut.
 */
function adoptPages(doc, src, pages, { label, bookmarkTitle = null, pagesOnly = false }) {
  const root = core.getCatalog(src);
  const warnings = admitSource(doc, src, label);
  const notes = newNotes();
  const leftOut = [];
  const hasNames = (key) => readTree(root.get('Names', key), 'Names').length > 0;
  if (pagesOnly) {
    if (outlineItems(src).length) leftOut.push('daftar isi');
    if (hasNames('EmbeddedFiles')) leftOut.push('lampiran');
    root.delete('Outlines');
    writeNamesEntry(src, 'EmbeddedFiles', []);
  } else if (isDict(root.get('Collection'))) {
    warnings.push(`${capital(label)} adalah portofolio PDF; isinya ikut sebagai lampiran, bukan sebagai halaman.`);
  }
  if (!isIdentity(pages, src.countPages())) mergeNotes(notes, restructurePages(src, pages).notes);
  if (!fieldRoots(src).length && hasNames('JavaScript')) {
    leftOut.push('skrip dokumen'); // hanya dibutuhkan kolom formulir, dan bisa berjalan sendiri saat dokumen dibuka
    writeNamesEntry(src, 'JavaScript', []);
  }
  if (leftOut.length) warnings.push(`${capital(leftOut.join(' dan '))} dari ${label} tidak ikut disalin.`);

  const wasTagged = isTagged(doc);
  const labels = labelRules(doc);
  const { firstPage, pageCount, bookmarkCount, notes: added } = appendDocument(doc, src, { bookmarkTitle });
  core.writePageLabelRules(doc, labels.length ? [...labels, { start: firstPage, style: '', prefix: '', first: 1 }] : []);
  mergeNotes(notes, added);
  if (wasTagged && added.tagsMixed) warnings.push(`Halaman dari ${label} tidak punya tag aksesibilitas, jadi hasilnya tidak lagi ditandai sebagai PDF bertag.`);
  warnings.push(...claimsAfterMixing(doc));
  return { firstPage, pageCount, bookmarkCount, warnings, notes };
}

// ============================================================================
// 11. GABUNG
// ============================================================================
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.gif', '.tif', '.tiff']);
const isImageFile = (filePath) => IMAGE_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());

/** Buka PDF atau gambar sebagai dokumen. Gambar diubah menjadi PDF sementara, lalu dipaskan ke kertas A4. */
async function openSource(mupdf, { filePath, password = '', imagePageSize = 'a4' }) {
  if (!filePath || !fs.existsSync(filePath)) throw new core.PdfOpenError('NOT_FOUND', 'File tidak ditemukan.');
  if (!isImageFile(filePath)) return { doc: openPdf(mupdf, filePath, password, { fromDisk: true }), warnings: [] };
  const workDir = core.makeWorkDir('halaman');
  try {
    const result = await require('./pdf-optimize-engine').imagesToPdf({
      imagePaths: [filePath],
      pageSize: 'auto',
      orientation: 'portrait',
      marginPt: 0,
      outputPath: path.join(workDir, 'gambar.pdf'),
    });
    if (!result?.ok) {
      const reason = result?.skipped?.[0]?.error || result?.error; // alasan per gambar tidak mengulang nama filenya
      throw new PagesError(reason || 'Gambar rusak atau formatnya tidak didukung.', { code: result?.code || 'INVALID' });
    }
    const doc = openPdf(mupdf, result.outputPath, '');
    if (imagePageSize !== 'auto') {
      const [width, height] = PAPER_SIZES.A4;
      range(0, doc.countPages()).forEach((index) => {
        const page = doc.loadPage(index);
        const frame = core.getPageFrame(mupdf, page);
        core.destroyQuietly(page);
        const [long, short] = [Math.max(frame.width, frame.height), Math.min(frame.width, frame.height)];
        resizePage(mupdf, doc, index, { width, height, orientation: 'auto', mode: long > height || short > width ? 'fit' : 'canvas' });
      });
    }
    return { doc, warnings: result.warnings || [] };
  } finally {
    core.removeWorkDir(workDir);
  }
}

/** Beri tahu file mana yang bermasalah; `code` tetap dikirim supaya UI bisa meminta password file itu. */
function blameFile(err, filePath, extra = {}) {
  const name = path.basename(String(filePath || 'file'));
  if (!(err instanceof PagesError) && !(err instanceof core.PdfOpenError)) return err;
  const message = err.message.includes(`"${name}"`) ? err.message : `"${name}": ${err.message}`;
  return new PagesError(message, { ...(err.extra || {}), ...(err.code ? { code: err.code } : {}), filePath, ...extra });
}

/** Halaman yang diambil dari setiap file, menurut urutannya di `pageOrder`. null = seluruh file. */
function pagesPerItem(pageOrder, items) {
  const lists = items.map(() => []);
  for (const [item, page] of pageOrder) {
    if (!lists[item]) throw new PagesError('Susunan halaman tidak cocok dengan daftar filenya. Susun ulang, lalu coba lagi.');
    lists[item].push(page);
  }
  const wrong = lists.findIndex((list) => !list.length || (list.length > 1 && list.includes(null)));
  if (wrong >= 0) throw new PagesError('Susunan halaman tidak cocok dengan daftar filenya. Susun ulang, lalu coba lagi.', { itemIndex: wrong });
  return lists;
}

function checkPages(pages, total) {
  const outside = pages.find((page) => !Number.isInteger(page) || page < 0 || page >= total);
  if (outside !== undefined) throw new PagesError(`Halaman ${Number.isInteger(outside) ? outside + 1 : `"${outside}"`} tidak ada. Dokumen ini hanya punya ${total} halaman.`);
  return pages;
}

/**
 * items: [{ filePath, password?, pageRange? }] berisi PDF atau gambar. Satu item juga sah: perintah "Buat PDF" memakainya.
 * pageOrder: susunan halaman antarfile, [[nomor item, nomor halaman], …] mulai dari 0, menggantikan pageRange.
 *            Nomor halaman null = seluruh file itu di sana (dokumen yang jumlah halamannya belum diketahui).
 */
async function mergePdfs({ items = [], addBookmarks = true, imagePageSize = 'a4', pageOrder = null, outputPath = null } = {}, onProgress) {
  const action = 'PDF gagal digabungkan';
  if (!Array.isArray(items) || !items.length) return { ok: false, error: 'Tambahkan file yang akan digabungkan.' };
  let base = null;
  try {
    const ordered = pageOrder ? pagesPerItem(pageOrder, items) : null;
    const mupdf = await core.getMuPDF();
    const files = [];
    const warnings = [];
    const found = { encrypted: [], signed: [], portfolio: [], claims: new Set(), tagsMixed: false };
    const notes = newNotes();
    for (const [i, item] of items.entries()) {
      const filePath = item?.filePath;
      if (!filePath) throw new PagesError(`File ke-${i + 1} belum dipilih.`, { itemIndex: i });
      const name = path.basename(String(filePath));
      onProgress?.({ current: i, total: items.length + 1, stage: 'merge', message: `Menggabungkan ${name}` });
      await breathe();
      let src = null;
      try {
        const opened = await openSource(mupdf, { ...item, imagePageSize });
        src = opened.doc;
        warnings.push(...opened.warnings.map((w) => `"${name}": ${w}`));
        refuseDynamicForm(src, quoted(filePath));
        const total = src.countPages();
        const pages = !ordered ? pagesFromRange(item.pageRange, total) : ordered[i][0] === null ? range(0, total) : checkPages(ordered[i], total);

        if (core.isEncrypted(src)) found.encrypted.push(name);
        if (isDict(core.getCatalog(src).get('Collection'))) found.portfolio.push(name);
        if (flattenSignatures(src)) found.signed.push(name);
        dropConformanceClaims(src).forEach((claim) => found.claims.add(claim));
        if (!isIdentity(pages, total)) mergeNotes(notes, restructurePages(src, pages).notes);
        if (src.wasRepaired()) warnings.push(repairedWarning(quoted(filePath)));

        const title = addBookmarks && items.length > 1 ? path.basename(name, path.extname(name)) : null;
        const firstPage = base ? base.countPages() : 0;
        if (base) {
          const added = appendDocument(base, src, { bookmarkTitle: title }).notes;
          found.tagsMixed ||= added.tagsMixed;
          mergeNotes(notes, added);
          core.confirmRead(src);
        } else {
          const root = core.getCatalog(src);
          root.delete('Collection'); // tanpa ini hasil gabungan terbuka sebagai portofolio dan halamannya tersembunyi
          root.delete('DSS');
          dropUsageRights(src);
          if (title) core.wrapOutlineUnderTitle(src, title, 0);
        }
        files.push({ fileName: name, filePath, firstPage, pageCount: pages.length });
        if (!base) [base, src] = [src, null];
      } catch (err) {
        throw blameFile(core.readTrouble(src) || err, filePath, { itemIndex: i });
      } finally {
        core.destroyQuietly(src);
      }
    }

    if (ordered) {
      // Halaman setiap file sudah urut menurut susunannya; tinggal diselang-seling di dokumen gabungan.
      const next = files.map((f) => f.firstPage);
      const sequence = pageOrder.flatMap(([item, page]) => (page === null ? range(files[item].firstPage, files[item].firstPage + files[item].pageCount) : [next[item]++]));
      if (!isIdentity(sequence, base.countPages())) {
        mergeNotes(notes, restructurePages(base, sequence).notes);
        for (const file of files) file.firstPage = sequence.indexOf(file.firstPage);
      }
    }

    if (found.encrypted.length) warnings.push(`File gabungan tidak diproteksi password, padahal file asalnya terkunci: ${listSome(found.encrypted)}.`);
    if (found.signed.length) warnings.push(`Tanda tangan digital tidak berlaku lagi di file gabungan; hanya gambarnya yang tersisa: ${listSome(found.signed)}.`);
    if (found.portfolio.length) warnings.push(`File ini adalah portofolio PDF; isinya ikut sebagai lampiran, bukan sebagai halaman: ${listSome(found.portfolio)}.`);
    if (found.claims.size) warnings.push(`Keterangan ${[...found.claims].join(' dan ')} dihapus karena file gabungan belum tentu memenuhi standar itu.`);
    if (found.tagsMixed) warnings.push('Sebagian file tidak punya tag aksesibilitas, jadi hasil gabungan tidak ditandai sebagai PDF bertag.');
    warnings.push(...notesToWarnings(notes));

    onProgress?.({ current: items.length, total: items.length + 1, stage: 'save', message: 'Menyimpan file gabungan' });
    await breathe();
    const saved = saveDocument(mupdf, base, {
      outputPath,
      fallbackPath: core.siblingPath(items[0].filePath, '_gabungan', '.pdf'),
      encryption: 'none',
      allowIncremental: false,
      warnings,
    });
    onProgress?.({ current: items.length + 1, total: items.length + 1, stage: 'save', message: 'Selesai' });
    return { ok: true, ...saved, totalPages: base.countPages(), sourceCount: items.length, files };
  } catch (err) {
    return toFailure(core.readTrouble(base) || err, action);
  } finally {
    core.destroyQuietly(base);
  }
}

function mergeNotes(into, from) {
  into.renamedFields.push(...from.renamedFields);
  into.copiedSignatures += from.copiedSignatures;
  into.untaggedCopies += from.untaggedCopies;
  into.xfaRemoved ||= from.xfaRemoved;
}

// ============================================================================
// 12. PISAH
// ============================================================================
/**
 * Pembuat potongan. Setiap potongan dibangun dari dokumen asal yang dibuka lagi dari disk; `stat` memastikan filenya
 * masih yang sama. Biayanya sebanding dengan jumlah halaman sumber, jadi dokumen panjang dipotong kasar dulu menjadi
 * seksi, lalu potongan diambil dari seksi itu; tanpa ini memisah 1.000 halaman satu per satu memakan waktu hampir satu menit.
 */
function createPartBuilder(mupdf, filePath, password, total, stat) {
  const openWhole = () => core.openPdfSource(mupdf, core.diskSource(filePath, stat), password);
  const notes = newNotes();
  let section = null;
  let signed = false;
  const openSection = () => {
    const doc = mupdf.Document.openDocument(section.buffer, 'application/pdf');
    if (doc.needsPassword() || password) doc.authenticatePassword(String(password));
    return doc;
  };
  const cut = (open, pages, finish) => {
    const doc = open();
    try {
      signed = flattenSignatures(doc) || signed;
      dropUsageRights(doc);
      mergeNotes(notes, restructurePages(doc, pages).notes);
      return finish(doc);
    } catch (err) {
      throw core.readTrouble(doc) || err;
    } finally {
      core.destroyQuietly(doc);
    }
  };
  const useSection = (from, to) => {
    if (section && from >= section.from && to <= section.to) return true;
    core.destroyQuietly(section?.buffer);
    section = null;
    const size = Math.max(to - from, Math.ceil(Math.sqrt(total * (to - from))));
    if (size * 3 > total) return false;
    const end = Math.min(total, from + size);
    const bytes = cut(openWhole, range(from, end), (doc) => serializeVerified(mupdf, doc, password, { allowIncremental: false }).bytes);
    section = { from, to: end, buffer: new mupdf.Buffer(bytes) };
    return true;
  };
  return {
    build(pages, { includeAttachments = true } = {}) {
      const finish = (doc) => {
        if (!includeAttachments) writeNamesEntry(doc, 'EmbeddedFiles', []);
        return serializeVerified(mupdf, doc, password, { allowIncremental: false }).bytes;
      };
      return useSection(Math.min(...pages), Math.max(...pages) + 1)
        ? cut(openSection, pages.map((p) => p - section.from), finish)
        : cut(openWhole, pages, finish);
    },
    warnings: () => [
      ...(signed ? ['Tanda tangan digital tidak berlaku lagi di hasil pemisahan; hanya gambarnya yang tersisa.'] : []),
      ...notesToWarnings(notes),
    ],
    destroy: () => core.destroyQuietly(section?.buffer),
  };
}

const pageLabelName = (pages) => (pages.length === 1 ? `hal-${pages[0] + 1}` : `hal-${pages[0] + 1}-${pages[pages.length - 1] + 1}`);

/** Potongan menurut bookmark: setiap butir berlaku sampai halaman sebelum butir berikutnya. */
function bookmarkGroups(doc, level, baseName, warnings) {
  const pages = pageRefs(doc);
  const position = new Map(pages.map((page, i) => [idOf(page), i]));
  const dests = createDestinations(doc, pages);
  const starts = new Map();
  let missing = 0;
  const visit = (items, depth) => {
    for (const item of items) {
      const index = position.get(dests.pageId(outlineTarget(item)));
      const title = textOf(item.get('Title')).trim() || 'Tanpa judul';
      if (index === undefined) missing++;
      else starts.set(index, [...(starts.get(index) || []), title]);
      if (depth < level) visit(outlineSiblings(item, new Set()), depth + 1);
    }
  };
  const root = core.getCatalog(doc).get('Outlines');
  if (isDict(root)) visit(outlineSiblings(root, new Set()), 1);
  if (!starts.size) throw new PagesError('Dokumen ini tidak punya daftar isi (bookmark) yang menunjuk ke halaman, jadi tidak bisa dipisah menurut bookmark.', { code: 'NO_BOOKMARKS' });
  if (missing) warnings.push(`${missing} bookmark tidak menunjuk ke halaman, jadi tidak menjadi file sendiri.`);

  const order = [...starts.keys()].sort((a, b) => a - b);
  const groups = order.map((start, i) => ({ name: starts.get(start)[0], pages: range(start, order[i + 1] ?? pages.length) }));
  const shared = order.filter((start) => starts.get(start).length > 1);
  if (shared.length) warnings.push(`Beberapa bookmark berada di halaman yang sama (halaman ${listSome(shared.map((p) => p + 1))}); masing-masing digabung dalam satu file.`);
  if (order[0] > 0) groups.unshift({ name: `${baseName}_awal`, pages: range(0, order[0]) });
  return groups;
}

function planGroups(doc, { mode, everyN, rangeText, separateFiles, bookmarkLevel }, baseName, warnings) {
  const total = doc.countPages();
  if (mode === 'every') {
    const step = core.finiteOr(everyN, 1);
    if (!Number.isInteger(step) || step < 1) throw new PagesError('Jumlah halaman per file harus angka bulat, minimal 1.');
    return range(0, Math.ceil(total / step)).map((i) => {
      const pages = range(i * step, Math.min(total, (i + 1) * step));
      return { name: `${baseName}_${pageLabelName(pages)}`, pages };
    });
  }
  if (mode === 'extract') {
    if (!String(rangeText ?? '').trim()) throw new PagesError('Tentukan halaman yang akan diekstrak. Contoh: 1-3, 5, 8.');
    const pages = pagesFromRange(rangeText, total);
    return separateFiles ? pages.map((p) => ({ name: `${baseName}_${pageLabelName([p])}`, pages: [p] })) : [{ name: `${baseName}_ekstrak`, pages }];
  }
  if (mode === 'ranges') {
    const segments = String(rangeText ?? '').split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
    if (!segments.length) throw new PagesError('Masukkan rentang pemisahan. Pisahkan bagian dengan titik koma (;), contoh: 1-3; 4-6; 7-akhir.');
    return segments.map((segment, i) => ({ name: `${baseName}_bagian-${i + 1}`, pages: pagesFromRange(segment, total) }));
  }
  if (mode === 'bookmarks') return bookmarkGroups(doc, core.clamp(Math.trunc(core.finiteOr(bookmarkLevel, 1)), 1, 20), baseName, warnings);
  throw new PagesError('Cara pemisahan tidak dikenali. Pilih per jumlah halaman, rentang, ekstrak, bookmark, atau ukuran file.');
}

/** Isi setiap file sepadat mungkin tanpa melewati `maxBytes`. Ukuran sebenarnya diukur, bukan ditaksir. */
async function splitBySize(build, total, maxBytes, emit) {
  let start = 0;
  let guess = 1;
  while (start < total) {
    const left = total - start;
    let fits = 0;
    let best = null;
    let tooMany = left + 1;
    let count = core.clamp(guess, 1, left);
    while (fits + 1 < tooMany) {
      const bytes = build(range(start, start + count));
      if (bytes.length <= maxBytes) [fits, best] = [count, bytes];
      else {
        tooMany = count;
        if (count === 1) best = bytes; // satu halaman saja sudah terlalu besar; tetap dikeluarkan
      }
      count = core.clamp(Math.floor((count * maxBytes) / bytes.length), fits + 1, Math.max(fits + 1, tooMany - 1));
      await breathe();
    }
    const size = Math.max(1, fits);
    await emit(range(start, start + size), best);
    guess = size;
    start += size;
  }
}

async function splitPdf(
  {
    filePath,
    password = '',
    mode = 'every',
    everyN = 1,
    rangeText = '',
    separateFiles = false,
    bookmarkLevel = 1,
    maxBytes = 0,
    includeAttachments = true,
    outputMode = 'folder',
    outputDir = null,
    zipPath = null,
  } = {},
  onProgress
) {
  const written = [];
  let source = null;
  let parts = null;
  try {
    const mupdf = await core.getMuPDF();
    source = openPdf(mupdf, filePath, password, { fromDisk: true });
    const { stat } = core.sourceOf(source);
    refuseDynamicForm(source, quoted(filePath));
    const total = source.countPages();
    const baseName = core.safeFileName(path.basename(filePath, path.extname(filePath)));
    const warnings = source.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    const groups = mode === 'size' ? null : planGroups(source, { mode, everyN, rangeText, separateFiles, bookmarkLevel }, baseName, warnings);
    const limit = Math.trunc(core.finiteOr(maxBytes, 0));
    if (!groups && limit < 1) throw new PagesError('Tentukan ukuran maksimum setiap file.');
    const attachmentCount = readTree(core.getCatalog(source).get('Names', 'EmbeddedFiles'), 'Names').length;
    core.confirmRead(source);
    core.destroyQuietly(source);
    source = null;

    const toZip = outputMode === 'zip';
    const targetDir = outputDir || path.dirname(filePath);
    const zip = toZip ? new (require('jszip'))() : null;
    const taken = new Set();
    const files = [];
    const tooBig = [];
    const keep = (name, pages, bytes) => {
      const safe = core.safeFileName(name, `${baseName}_${files.length + 1}`);
      const entry = { fileName: '', pageCount: pages.length, size: bytes.length };
      if (zip) {
        entry.fileName = uniqueZipName(safe, taken);
        zip.file(entry.fileName, bytes);
      } else {
        entry.outputPath = readable(() => {
          const target = core.buildUniquePath(path.join(targetDir, `${safe}.pdf`), taken);
          core.writeFileAtomically(target, bytes);
          return target;
        });
        entry.fileName = path.basename(entry.outputPath);
        written.push(entry.outputPath);
      }
      files.push({ ...entry, firstPage: pages[0] + 1, lastPage: pages[pages.length - 1] + 1 });
    };

    parts = createPartBuilder(mupdf, filePath, password, total, stat);
    const build = (pages) => parts.build(pages, { includeAttachments });
    const report = (done, all) => onProgress?.({ current: done, total: all, stage: 'split', message: `Membuat file ${files.length + 1}` });
    if (groups) {
      for (const [i, group] of groups.entries()) {
        report(i, groups.length);
        await breathe();
        keep(group.name, group.pages, build(group.pages));
      }
    } else {
      report(0, total);
      await splitBySize(build, total, limit, async (pages, bytes) => {
        if (bytes.length > limit) tooBig.push(pages[0] + 1);
        keep(`${baseName}_${pageLabelName(pages)}`, pages, bytes);
        report(pages[pages.length - 1] + 1, total);
        await breathe();
      });
    }

    if (tooBig.length) warnings.push(`Halaman ${listSome(tooBig)} sendirian sudah melebihi batas ukuran, jadi filenya lebih besar dari yang diminta. Kompres dokumen lebih dulu bila perlu.`);
    if (attachmentCount && files.length > 1) {
      warnings.push(includeAttachments ? `${attachmentCount} lampiran dokumen ikut disertakan di setiap file hasil.` : `${attachmentCount} lampiran dokumen tidak disertakan di file hasil.`);
    } else if (attachmentCount && !includeAttachments) warnings.push(`${attachmentCount} lampiran dokumen tidak disertakan di file hasil.`);
    warnings.push(...parts.warnings());
    const extra = warnings.length ? { warnings } : {};

    if (!zip) {
      onProgress?.({ current: files.length, total: files.length, stage: 'save', message: 'Selesai' });
      return { ok: true, outputMode: 'folder', outputDir: targetDir, fileCount: files.length, files, ...extra };
    }
    onProgress?.({ current: files.length, total: files.length + 1, stage: 'save', message: 'Menyusun file ZIP' });
    const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    const target = writeOutput(zipPath, path.join(targetDir, `${baseName}_terpisah.zip`), zipBytes);
    onProgress?.({ current: files.length + 1, total: files.length + 1, stage: 'save', message: 'Selesai' });
    return { ok: true, outputMode: 'zip', zipPath: target, zipSize: zipBytes.length, fileCount: files.length, files, ...extra };
  } catch (err) {
    written.forEach(deleteQuietly); // sebagian file yang tertinggal mudah disangka hasil lengkap
    return toFailure(core.readTrouble(source) || err, 'PDF gagal dipisah');
  } finally {
    parts?.destroy();
    core.destroyQuietly(source);
  }
}

function deleteQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // sudah dibuka aplikasi lain
  }
}

function uniqueZipName(name, taken) {
  let unique = name;
  for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name} (${n})`;
  taken.add(unique.toLowerCase());
  return `${unique}.pdf`;
}

// ============================================================================
// 13. ATUR HALAMAN & GAMBAR MINI
// ============================================================================
const MIN_PAGE_PT = 3;
const MAX_PAGE_PT = 14400; // batas ukuran halaman Acrobat (200 inci)

const validPageSize = (value) => {
  const n = core.finiteOr(value, NaN);
  return n >= MIN_PAGE_PT && n <= MAX_PAGE_PT;
};

/** Periksa semua perintah sebelum dokumen disentuh; perintah yang salah tidak pernah dilewati diam-diam. */
function checkOperations(operations, total) {
  return operations.map((op, i) => {
    const bad = (reason) => new PagesError(`Perintah ke-${i + 1} tidak bisa dijalankan: ${reason}`, { code: 'INVALID_OPERATION', operationIndex: i });
    if (!op || typeof op !== 'object') throw bad('isinya kosong.');
    const kinds = ['sourceIndex', 'blank', 'external'].filter((key) => op[key] !== undefined && op[key] !== null && op[key] !== false);
    if (kinds.length !== 1) throw bad('pilih salah satu: halaman dokumen, halaman kosong, atau halaman dari file lain.');
    const rotation = core.finiteOr(op.extraRotation, 0);
    if (rotation % 90 !== 0) throw bad('putaran harus kelipatan 90 derajat.');
    if (kinds[0] === 'sourceIndex' && !(Number.isInteger(op.sourceIndex) && op.sourceIndex >= 0 && op.sourceIndex < total)) {
      throw bad(`halaman ${Number.isInteger(op.sourceIndex) ? op.sourceIndex + 1 : `"${op.sourceIndex}"`} tidak ada. Dokumen ini hanya punya ${total} halaman.`);
    }
    if (kinds[0] === 'external' && !op.external.filePath) throw bad('file asalnya belum dipilih.');
    if (kinds[0] === 'blank') {
      for (const side of ['width', 'height']) {
        const value = op.blank[side];
        if (value !== undefined && value !== null && !validPageSize(value)) throw bad('ukuran halaman kosong harus antara 1 mm dan 5 meter.');
      }
    }
    return { kind: kinds[0], op, rotation };
  });
}

async function organizePages({ filePath, password = '', operations = [], outputPath = null } = {}, onProgress) {
  let doc = null;
  try {
    if (!Array.isArray(operations) || !operations.length) throw new PagesError('Minimal 1 halaman harus dipertahankan sebelum menyimpan.');
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password, { fromDisk: true });
    refuseDynamicForm(doc, quoted(filePath));
    const total = doc.countPages();
    const plan = checkOperations(operations, total);
    const warnings = doc.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    const signed = core.hasDigitalSignatures(doc);
    const used = new Set(plan.filter((p) => p.kind === 'sourceIndex').map((p) => p.op.sourceIndex));
    const removes = used.size < total;
    if (signed && removes) {
      // Simpan inkremental menyisakan halaman yang dihapus di revisi lama, jadi file harus ditulis ulang.
      flattenSignatures(doc);
      warnings.push('Tanda tangan digital tidak berlaku lagi karena ada halaman yang dihapus; hanya gambarnya yang tersisa.');
    }
    if (!signed || removes) dropUsageRights(doc);

    // Halaman dari file lain ditambahkan di akhir dulu, satu kali per file, lalu ditempatkan bersama yang lain.
    const groups = new Map();
    const notes = newNotes();
    for (const [i, item] of plan.entries()) {
      if (item.kind !== 'external') continue;
      const key = `${path.resolve(item.op.external.filePath).toLowerCase()}|${item.op.external.password || ''}`;
      if (!groups.has(key)) groups.set(key, { ...item.op.external, items: [] });
      groups.get(key).items.push({ item, operationIndex: i });
    }
    let step = 0;
    for (const group of groups.values()) {
      const name = path.basename(group.filePath);
      onProgress?.({ current: step++, total: groups.size + 2, stage: 'external', message: `Mengambil halaman dari ${name}` });
      await breathe();
      let src = null;
      try {
        const opened = await openSource(mupdf, group);
        src = opened.doc;
        warnings.push(...opened.warnings.map((w) => `"${name}": ${w}`));
        const count = src.countPages();
        const wanted = group.items.map(({ item, operationIndex }) => {
          const index = item.op.external.pageIndex ?? (count === 1 ? 0 : null);
          if (!Number.isInteger(index) || index < 0 || index >= count) {
            const reason = index === null ? `pilih halaman yang diambil dari "${name}".` : `"${name}" hanya punya ${count} halaman.`;
            throw new PagesError(`Perintah ke-${operationIndex + 1} tidak bisa dijalankan: ${reason}`, { code: 'INVALID_OPERATION', operationIndex });
          }
          return index;
        });
        const adopted = adoptPages(doc, src, wanted, { label: quoted(group.filePath), pagesOnly: true });
        core.confirmRead(src);
        warnings.push(...adopted.warnings);
        mergeNotes(notes, adopted.notes);
        group.items.forEach(({ item }, k) => {
          item.index = adopted.firstPage + k;
        });
      } catch (err) {
        throw blameFile(core.readTrouble(src) || err, group.filePath);
      } finally {
        core.destroyQuietly(src);
      }
    }

    onProgress?.({ current: step, total: step + 2, stage: 'organize', message: 'Menyusun halaman' });
    await breathe();
    const pages = pageRefs(doc);
    const placed = plan.map((item) => (item.kind === 'sourceIndex' ? item.op.sourceIndex : item.kind === 'external' ? item.index : null));
    const blankSizes = [];
    /** Ukuran halaman ke-`at` di susunan baru, seperti yang terlihat di layar. */
    const shownSize = (at) => {
      if (placed[at] === null) return blankSizes[at];
      const page = doc.loadPage(placed[at]);
      const { width, height } = core.getPageFrame(mupdf, page);
      core.destroyQuietly(page);
      return rotationChange(plan[at]) % 180 ? [height, width] : [width, height];
    };
    const sequence = plan.map((item, i) => {
      if (item.kind !== 'blank') return placed[i];
      const neighbour = i > 0 ? i - 1 : placed.findIndex((index) => index !== null);
      const near = neighbour >= 0 ? shownSize(neighbour) : PAPER_SIZES.A4;
      blankSizes[i] = [Number(item.op.blank.width ?? near[0]), Number(item.op.blank.height ?? near[1])];
      return doc.addPage([0, 0, ...blankSizes[i]], 0, doc.newDictionary(), '');
    });
    const arranged = restructurePages(doc, sequence);
    const result = arranged.pages;
    mergeNotes(notes, arranged.notes);
    result.forEach((page, i) => {
      if (rotationChange(plan[i])) page.put('Rotate', (rotationOf(page) + rotationChange(plan[i])) % 360);
    });
    warnings.push(...notesToWarnings(notes));

    onProgress?.({ current: step + 1, total: step + 2, stage: 'save', message: 'Menyimpan dokumen' });
    await breathe();
    const saved = saveDocument(mupdf, doc, {
      password,
      outputPath,
      fallbackPath: core.siblingPath(filePath, '_diatur', '.pdf'),
      allowIncremental: !removes,
      warnings,
    });
    onProgress?.({ current: step + 2, total: step + 2, stage: 'save', message: 'Selesai' });
    return { ok: true, ...saved, pageCount: result.length };
  } catch (err) {
    return toFailure(core.readTrouble(doc) || err, 'Susunan halaman gagal disimpan');
  } finally {
    core.destroyQuietly(doc);
  }
}

const rotationChange = (item) => ((item.rotation % 360) + 360) % 360;

const ROMAN = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

function formatLabel({ style, prefix, number }) {
  let text = '';
  if (style === 'D') text = String(number);
  else if (style === 'R' || style === 'r') {
    let rest = number;
    for (const [value, letters] of ROMAN) for (; rest >= value; rest -= value) text += letters;
  } else if (style === 'A' || style === 'a') {
    text = String.fromCharCode(65 + ((number - 1) % 26)).repeat(Math.floor((number - 1) / 26) + 1);
  }
  return prefix + (style === 'r' || style === 'a' ? text.toLowerCase() : text);
}

/** Label setiap halaman seperti yang ditampilkan Acrobat; tanpa label dipakai nomor urutnya. */
function pageLabels(doc, total) {
  const rules = core.readPageLabelRules(doc);
  return range(0, total).map((i) => (rules.length ? formatLabel(labelAt(rules, i)) : '') || String(i + 1));
}

async function getPageThumbnails({ filePath, password = '', thumbMaxEdge = 220, pageIndexes = null } = {}, onProgress) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password, { fromDisk: true });
    const total = doc.countPages();
    const wanted = Array.isArray(pageIndexes) ? pageIndexes : range(0, total);
    const outside = wanted.find((i) => !Number.isInteger(i) || i < 0 || i >= total);
    if (outside !== undefined) throw new PagesError(`Halaman ${Number.isInteger(outside) ? outside + 1 : `"${outside}"`} tidak ada. Dokumen ini hanya punya ${total} halaman.`);
    const edge = core.clamp(core.finiteOr(thumbMaxEdge, 220), 16, 2000);
    const labels = pageLabels(doc, total);
    const pages = [];
    for (const [done, index] of wanted.entries()) {
      pages.push(renderThumbnail(mupdf, doc, index, edge, labels[index]));
      onProgress?.({ current: done + 1, total: wanted.length, stage: 'render', message: `Halaman ${index + 1}` });
      await breathe();
    }
    core.confirmRead(doc);
    return { ok: true, filePath, fileName: path.basename(filePath), totalPages: total, pageCount: total, pages };
  } catch (err) {
    return toFailure(err, 'Gambar mini halaman gagal dibuat');
  } finally {
    core.destroyQuietly(doc);
  }
}

/** MuPDF menampilkan halaman yang datanya rusak sebagai kertas kosong; periksa supaya tidak disangka memang kosong. */
function isContentLost(pageObj, pix) {
  if (pix.getPixels().some((v) => v < 250)) return false;
  const contents = pageObj.get('Contents');
  const streams = (isArr(contents) ? itemsOf(contents) : [contents]).filter((v) => !nil(v));
  return streams.some((ref) => !ref.isStream() || isUndecodable(ref, readStreamBytes(ref).length));
}

function renderThumbnail(mupdf, doc, index, edge, label) {
  const entry = { sourceIndex: index, pageIndex: index, pageNumber: index + 1, label };
  let page = null;
  let pix = null;
  try {
    const pageObj = doc.findPage(index);
    if (!isDict(pageObj)) throw new Error('objek halaman bukan kamus');
    hideSignMarks(doc, pageObj);
    page = doc.loadPage(index);
    const { width, height } = core.getPageFrame(mupdf, page);
    const scale = Math.max(Math.min(1, edge / Math.max(width, height)), 1 / Math.min(width, height)); // sisi pendek minimal 1 piksel
    pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    if (isContentLost(pageObj, pix)) throw new Error('isi halaman tidak bisa diurai');
    const png = Buffer.from(pix.asPNG());
    const jpeg = Buffer.from(pix.asJPEG(82));
    const dataUrl = jpeg.length < png.length ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : `data:image/png;base64,${png.toString('base64')}`;
    return { ...entry, width: Math.round(width), height: Math.round(height), rotation: rotationOf(pageObj), dataUrl };
  } catch (err) {
    if (core.isOutOfMemory(err)) throw err; // Periksa Dokumen menghitung halaman yang gagal sebagai halaman rusak
    core.reportError('pdf-pages-engine, gambar mini', err);
    return { ...entry, width: 595, height: 842, rotation: 0, dataUrl: null, error: `Halaman ${index + 1} rusak dan tidak bisa ditampilkan.` };
  } finally {
    core.destroyQuietly(pix, page);
  }
}

/** Halaman hasil yang dipratinjau. Pilihan baru bisa memperpendek hasilnya; nomor yang lewat memakai halaman terakhir. */
const previewIndex = (value, total) => core.clamp(Math.trunc(core.finiteOr(value, 0)), 0, total - 1);

/** Gambar satu halaman dengan sisi terpanjang `maxEdge` piksel. PNG, supaya teks kecil tetap tajam. Dokumennya jangan disimpan lagi. */
function previewDataUrl(mupdf, doc, index, maxEdge) {
  let page = null;
  let pix = null;
  try {
    hideSignMarks(doc, doc.findPage(index));
    page = doc.loadPage(index);
    const { width, height } = core.getPageFrame(mupdf, page);
    const scale = core.clamp(core.finiteOr(maxEdge, 900), 16, 4000) / Math.max(width, height);
    pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    return `data:image/png;base64,${Buffer.from(pix.asPNG()).toString('base64')}`;
  } finally {
    core.destroyQuietly(pix, page);
  }
}

// ============================================================================
// 14. LABEL HALAMAN
// ============================================================================
const LABEL_STYLES = ['D', 'R', 'r', 'A', 'a', ''];

async function getPageLabels({ filePath, password = '' } = {}) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const pageCount = doc.countPages();
    return { ok: true, filePath, pageCount, rules: core.readPageLabelRules(doc), labels: pageLabels(doc, pageCount) };
  } catch (err) {
    return toFailure(err, 'Label halaman gagal dibaca');
  } finally {
    core.destroyQuietly(doc);
  }
}

/** rules: [{ start (indeks halaman mulai 0), style 'D'|'R'|'r'|'A'|'a'|'', prefix, first }]. Daftar kosong menghapus label. */
async function setPageLabels({ filePath, password = '', rules = [], outputPath = null } = {}) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const pageCount = doc.countPages();
    if (!Array.isArray(rules)) throw new PagesError('Aturan label halaman tidak dikenali.');
    const starts = new Set();
    const clean = rules.map((rule, i) => {
      const bad = (reason) => new PagesError(`Aturan label ke-${i + 1}: ${reason}`);
      if (!rule || typeof rule !== 'object') throw bad('isinya kosong.');
      const start = core.finiteOr(rule.start, 0);
      if (!Number.isInteger(start) || start < 0 || start >= pageCount) throw bad(`halaman awal tidak ada. Dokumen ini hanya punya ${pageCount} halaman.`);
      if (starts.has(start)) throw bad(`halaman ${start + 1} sudah dipakai aturan lain.`);
      starts.add(start);
      const style = rule.style ?? 'D';
      if (!LABEL_STYLES.includes(style)) throw bad('gaya nomor harus 1, I, i, A, a, atau tanpa nomor.');
      const first = core.finiteOr(rule.first, 1);
      if (!Number.isInteger(first) || first < 1) throw bad('nomor awal harus angka bulat, minimal 1.');
      return { start, style, prefix: String(rule.prefix ?? ''), first };
    });
    core.writePageLabelRules(doc, clean);
    const labels = pageLabels(doc, pageCount);
    const saved = saveDocument(mupdf, doc, { password, outputPath, fallbackPath: core.siblingPath(filePath, '_label', '.pdf') });
    return { ok: true, ...saved, pageCount, rules: core.readPageLabelRules(doc), labels };
  } catch (err) {
    return toFailure(err, 'Label halaman gagal disimpan');
  } finally {
    core.destroyQuietly(doc);
  }
}

// ============================================================================
// 15. UBAH UKURAN HALAMAN
// ============================================================================
/** [lebar, tinggi] posisi tegak dalam titik. F4 = 215 × 330 mm, folio yang lazim di Indonesia. */
const PAPER_SIZES = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
  Legal: [612, 1008],
  F4: [609.45, 935.43],
};

function paperSize(value, label = 'Ukuran kertas') {
  if (typeof value === 'string') {
    const key = Object.keys(PAPER_SIZES).find((name) => name.toLowerCase() === value.trim().toLowerCase());
    if (!key) throw new PagesError(`${label} "${value}" tidak dikenali. Pilihannya: ${Object.keys(PAPER_SIZES).join(', ')}, atau lebar dan tinggi sendiri.`);
    return PAPER_SIZES[key];
  }
  if (!value || typeof value !== 'object') throw new PagesError(`${label} belum dipilih.`);
  if (!validPageSize(value.width) || !validPageSize(value.height)) throw new PagesError('Lebar dan tinggi halaman harus antara 1 mm dan 5 meter.');
  return [Number(value.width), Number(value.height)];
}

const invert = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};

/** Koordinat tampilan (dari kiri-bawah) → ruang halaman untuk MediaBox [0 0 w h] yang diputar `rotate` derajat. */
function upright(rotate, w, h) {
  if (rotate === 90) return [0, 1, -1, 0, w, 0];
  if (rotate === 180) return [-1, 0, 0, -1, w, h];
  if (rotate === 270) return [0, -1, 1, 0, 0, h];
  return IDENTITY;
}

const isSpace = (c) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelimiter = (c) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

/**
 * Periksa pasangan q/Q isi halaman. Isi akan dibungkus "q … Q"; satu Q berlebih saja membatalkan bungkusnya
 * di tengah jalan. Mengembalikan jumlah q yang belum ditutup dan posisi Q yang berlebih.
 */
function checkGraphicsStack(bytes) {
  const extra = [];
  let open = 0;
  let i = 0;
  const n = bytes.length;
  while (i < n) {
    const c = bytes[i];
    if (isSpace(c)) i++;
    else if (c === 0x25) while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
    else if (c === 0x28) {
      let depth = 0;
      do {
        if (bytes[i] === 0x5c) i++;
        else if (bytes[i] === 0x28) depth++;
        else if (bytes[i] === 0x29) depth--;
        i++;
      } while (i < n && depth > 0);
    } else if (c === 0x3c && bytes[i + 1] !== 0x3c) {
      while (i < n && bytes[i] !== 0x3e) i++;
      i++;
    } else if (c === 0x2f) {
      i++;
      while (i < n && !isSpace(bytes[i]) && !isDelimiter(bytes[i])) i++;
    } else if (isDelimiter(c)) i++;
    else {
      const start = i;
      while (i < n && !isSpace(bytes[i]) && !isDelimiter(bytes[i])) i++;
      const length = i - start;
      if (length === 1 && bytes[start] === 0x71) open++;
      else if (length === 1 && bytes[start] === 0x51) {
        if (open > 0) open--;
        else extra.push(start);
      } else if (length === 2 && bytes[start] === 0x49 && bytes[start + 1] === 0x44) {
        // Data gambar sisipan (ID … EI) adalah biner dan bisa kebetulan berisi huruf q atau Q.
        i++;
        while (i < n && !(isSpace(bytes[i]) && bytes[i + 1] === 0x45 && bytes[i + 2] === 0x49 && (i + 3 >= n || isSpace(bytes[i + 3]) || isDelimiter(bytes[i + 3])))) i++;
        i += 3;
      }
    }
  }
  return { open, extra };
}

/** Isi halaman sebagai daftar aliran yang aman dibungkus, beserta jumlah Q penutupnya. */
function balancedContents(doc, pageObj) {
  const contents = pageObj.get('Contents');
  const streams = (isArr(contents) ? itemsOf(contents) : [contents]).filter((v) => !nil(v) && v.isStream());
  const bytes = Buffer.concat(streams.flatMap((ref) => [readStreamBytes(ref), Buffer.from('\n')]));
  const { open, extra } = checkGraphicsStack(bytes);
  for (const at of extra) bytes[at] = 0x20;
  return { bytes, streams: extra.length ? [doc.addStream(bytes, {})] : streams, closing: '\nQ'.repeat(open + 1) };
}

const scaled = (doc, list, factor) => arrayOf(doc, list.map((v) => v * factor));

function movePoints(doc, list, m) {
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 2) out.push(...applyTo(m, list[i], list[i + 1]));
  return arrayOf(doc, out);
}

const scaleFontSize = (da, factor) => da.replace(/([-+.\d]+)(\s+Tf)/g, (whole, size, rest) => `${core.num(Number(size) * factor)}${rest}`);
const scalePointUnits = (css, factor) => css.replace(/([\d.]+)(\s*pt\b)/g, (whole, size, rest) => `${core.num(Number(size) * factor)}${rest}`);

function scaleMeasure(doc, measure, m) {
  for (const [key, factor] of [['X', m[0]], ['Y', m[3]]]) {
    const first = isDict(measure) ? measure.get(key) : null;
    if (!isArr(first) || !isDict(first.get(0))) continue;
    const c = first.get(0).get('C');
    if (isNum(c)) first.get(0).put('C', c.asNumber() / factor);
  }
}

/** Pindahkan dan skalakan anotasi mengikuti isi halaman. Aliran tampilannya tidak perlu diubah: ia selalu mengisi /Rect. */
function moveAnnotation(doc, annot, m) {
  const factor = Math.sqrt(Math.abs(m[0] * m[3]));
  const rect = rectOf(annot.get('Rect'));
  if (rect) annot.put('Rect', arrayOf(doc, transformRect(m, rect)));
  for (const key of ['QuadPoints', 'Vertices', 'L', 'CL']) if (isArr(annot.get(key))) annot.put(key, movePoints(doc, numbersOf(annot.get(key)), m));
  if (isArr(annot.get('InkList'))) annot.put('InkList', arrayOf(doc, itemsOf(annot.get('InkList')).map((stroke) => movePoints(doc, numbersOf(stroke), m))));
  if (isArr(annot.get('RD'))) annot.put('RD', arrayOf(doc, numbersOf(annot.get('RD')).map((v, i) => v * (i % 2 ? m[3] : m[0]))));
  const border = itemsOf(annot.get('Border'));
  if (border.length >= 3) annot.put('Border', arrayOf(doc, border.map((v) => (isNum(v) ? v.asNumber() * factor : scaled(doc, numbersOf(v), factor)))));
  if (isDict(annot.get('BS'))) {
    const style = cloneDict(doc, annot.get('BS'));
    style.put('W', numOf(style.get('W'), 1) * factor);
    if (isArr(style.get('D'))) style.put('D', scaled(doc, numbersOf(style.get('D')), factor));
    annot.put('BS', style);
  }
  const form = core.getCatalog(doc).get('AcroForm');
  const isWidget = nameOf(annot.get('Subtype')) === 'Widget';
  const da = textOf(annot.get('DA')) || (isWidget ? textOf(annot.getInheritable('DA')) || (isDict(form) ? textOf(form.get('DA')) : '') : '');
  if (da) annot.put('DA', doc.newString(scaleFontSize(da, factor)));
  for (const key of ['DS', 'RC']) if (textOf(annot.get(key))) annot.put(key, doc.newString(scalePointUnits(textOf(annot.get(key)), factor)));
  if (nameOf(annot.get('Subtype')) === 'Line') {
    for (const key of ['LL', 'LLE', 'LLO']) if (isNum(annot.get(key))) annot.put(key, annot.get(key).asNumber() * factor);
    if (isArr(annot.get('CO'))) annot.put('CO', scaled(doc, numbersOf(annot.get('CO')), factor));
  }
  if (isDict(annot.get('Measure'))) {
    const measure = cloneDict(doc, annot.get('Measure'));
    for (const key of ['X', 'Y']) if (isArr(measure.get(key))) measure.put(key, arrayOf(doc, itemsOf(measure.get(key)).map((v) => (isDict(v) ? cloneDict(doc, v) : v))));
    scaleMeasure(doc, measure, m);
    annot.put('Measure', measure);
  }
}

/** Posisi tujuan (baca dari sini) ikut bergeser bersama isi halamannya. */
function moveDestination(doc, dest, m) {
  const kind = nameOf(dest.get(1));
  const x = (i) => isNum(dest.get(i)) && dest.put(i, dest.get(i).asNumber() * m[0] + m[4]);
  const y = (i) => isNum(dest.get(i)) && dest.put(i, dest.get(i).asNumber() * m[3] + m[5]);
  if (kind === 'XYZ') [x(2), y(3)];
  else if (kind === 'FitH' || kind === 'FitBH') y(2);
  else if (kind === 'FitV' || kind === 'FitBV') x(2);
  else if (kind === 'FitR') [x(2), y(3), x(4), y(5)];
}

/** Matriks pola dihitung dari ruang halaman, bukan dari `cm` yang membungkus isi, jadi harus digeser sendiri. */
function movePatterns(doc, pageObj, m) {
  const patterns = pageObj.get('Resources', 'Pattern');
  if (!entriesOf(patterns).length) return;
  const resources = doc.addObject(cloneDict(doc, pageObj.get('Resources')));
  const own = doc.newDictionary();
  for (const [key, pattern] of entriesOf(patterns)) {
    const copy = pattern.isStream() ? cloneStream(doc, pattern) : doc.addObject(cloneDict(doc, pattern));
    copy.put('Matrix', arrayOf(doc, concat(matrixOf(pattern.get('Matrix')), m)));
    own.put(key, copy);
  }
  resources.put('Pattern', own);
  pageObj.put('Resources', resources);
}

/** Kotak gambar di atribut tag (dipakai pembaca layar dan konversi) mengikuti halaman yang berubah. */
function moveTagBoxes(doc, pageObj, m, parents) {
  const seen = new Set();
  for (const leaf of itemsOf(parents.get(numOf(pageObj.get('StructParents'), -1)))) {
    for (let elem = leaf, depth = 0; isDict(elem) && depth < 500 && !seen.has(idOf(elem)); elem = elem.get('P'), depth++) {
      seen.add(idOf(elem));
      if (idOf(elem.get('Pg')) !== idOf(pageObj)) continue;
      const attributes = isArr(elem.get('A')) ? itemsOf(elem.get('A')) : [elem.get('A')];
      for (const attribute of attributes.filter(isDict)) {
        const box = rectOf(attribute.get('BBox'));
        if (box) attribute.put('BBox', arrayOf(doc, transformRect(m, box)));
      }
    }
  }
}

/**
 * Ubah ukuran satu halaman. Isi dibungkus dengan matriks, bukan dijadikan XObject, supaya teks tetap bisa
 * disunting dan tag tetap berlaku. Mengembalikan matriks perubahannya dan apakah ada isi yang terpotong.
 */
function resizePage(mupdf, doc, index, { width, height, orientation, mode }) {
  const page = doc.loadPage(index);
  const frame = core.getPageFrame(mupdf, page);
  core.destroyQuietly(page);
  const pageObj = doc.findPage(index);
  const [long, short] = [Math.max(width, height), Math.min(width, height)];
  const wide = orientation === 'landscape' || (orientation === 'auto' && frame.width > frame.height);
  const [w, h] = orientation === 'asis' ? [width, height] : wide ? [long, short] : [short, long];
  let sx = w / frame.width;
  let sy = h / frame.height;
  if (mode === 'fit') sx = sy = Math.min(sx, sy);
  if (mode === 'canvas') sx = sy = 1;
  const rotate = rotationOf(pageObj);
  const media = rotate % 180 ? [h, w] : [w, h];
  const onPaper = [sx, 0, 0, sy, (w - frame.width * sx) / 2, (h - frame.height * sy) / 2];
  const m = concat(concat(invert(frame.toUser), onPaper), upright(rotate, ...media)).map((v) => (Math.abs(v) < 1e-9 ? 0 : v));

  pushDownInherited(doc, [pageObj]);
  const visible = transformRect(frame.toUser, [0, 0, frame.width, frame.height]);
  const { streams, closing } = balancedContents(doc, pageObj);
  const clip = [visible[0], visible[1], visible[2] - visible[0], visible[3] - visible[1]].map(core.num).join(' ');
  pageObj.put('Contents', arrayOf(doc, [doc.addStream(`q ${matrixOps(m)} ${clip} re W n\n`, {}), ...streams, doc.addStream(`${closing}\n`, {})]));
  movePatterns(doc, pageObj, m);
  for (const annot of annotsOf(pageObj)) moveAnnotation(doc, annot, m);
  for (const bead of itemsOf(pageObj.get('B')).filter(isDict)) {
    const box = rectOf(bead.get('R'));
    if (box) bead.put('R', arrayOf(doc, transformRect(m, box)));
  }
  for (const viewport of itemsOf(pageObj.get('VP')).filter(isDict)) {
    const box = rectOf(viewport.get('BBox'));
    if (box) viewport.put('BBox', arrayOf(doc, transformRect(m, box)));
    scaleMeasure(doc, viewport.get('Measure'), m);
  }
  pageObj.put('MediaBox', arrayOf(doc, [0, 0, ...media]));
  for (const key of ['CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'UserUnit', 'Thumb']) pageObj.delete(key);
  return { matrix: m, cut: frame.width * sx > w + 0.5 || frame.height * sy > h + 0.5 };
}

const RESIZE_MODES = ['fit', 'stretch', 'canvas'];
const ORIENTATIONS = ['auto', 'portrait', 'landscape', 'asis'];

const cutWarning = (pages) => `Isi halaman ${listSome(pages)} lebih besar dari kertas baru, jadi bagian tepinya tidak terlihat. Pilih "sesuaikan" supaya semua isinya muat.`;

/** `previewOnly`: tidak ada file yang ditulis; hanya halaman `previewPageIndex` yang diolah dan digambar. */
async function resizePages(
  {
    filePath,
    password = '',
    size = 'A4',
    mode = 'fit',
    orientation = null,
    pageRange = '',
    outputPath = null,
    previewOnly = false,
    previewPageIndex = 0,
    previewMaxEdge = 900,
  } = {},
  onProgress
) {
  let doc = null;
  try {
    const [width, height] = paperSize(size);
    // Ukuran yang diketik sendiri dipakai apa adanya; ukuran baku mengikuti arah halaman.
    const direction = orientation ?? (typeof size === 'string' ? 'auto' : 'asis');
    if (!RESIZE_MODES.includes(mode)) throw new PagesError('Cara mengubah ukuran tidak dikenali. Pilih sesuaikan, regangkan, atau kanvas saja.');
    if (!ORIENTATIONS.includes(direction)) throw new PagesError('Arah kertas tidak dikenali. Pilih otomatis, tegak, atau mendatar.');
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    refuseDynamicForm(doc, quoted(filePath));
    const pageCount = doc.countPages();
    const wanted = pagesFromRange(pageRange, pageCount);
    const target = { width, height, orientation: direction, mode };
    if (previewOnly) {
      const shown = previewIndex(previewPageIndex, pageCount);
      const changed = wanted.includes(shown) ? resizePage(mupdf, doc, shown, target) : null;
      const note = changed ? changed.cut && cutWarning([shown + 1]) : `Halaman ${shown + 1} tidak termasuk yang dipilih, jadi ukurannya tetap.`;
      const image = previewDataUrl(mupdf, doc, shown, previewMaxEdge);
      return { ok: true, pageCount, resizedPages: new Set(wanted).size, previewPageIndex: shown, previewDataUrl: image, ...(note ? { warnings: [note] } : {}) };
    }
    const warnings = doc.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    const notes = newNotes();
    dropXfa(doc, notes);
    const pages = pageRefs(doc);
    makeDestinationsExplicit(doc, pages);
    const tree = structTree(doc);
    const parents = new Map(readTree(tree?.get('ParentTree'), 'Nums').map(([k, v]) => [k.asNumber(), v]));
    const moved = new Map();
    const cut = [];
    for (const [done, index] of wanted.entries()) {
      const id = idOf(pages[index]);
      if (!moved.has(id)) {
        const result = resizePage(mupdf, doc, index, target);
        moved.set(id, result.matrix);
        moveTagBoxes(doc, pages[index], result.matrix, parents);
        if (result.cut) cut.push(index + 1);
      }
      onProgress?.({ current: done + 1, total: wanted.length + 1, stage: 'resize', message: `Mengubah ukuran halaman ${index + 1}` });
      await breathe();
    }

    const dests = createDestinations(doc, pages);
    const done = new Set();
    const move = (dest) => {
      const m = moved.get(dests.pageId(dest));
      if (!m || (idOf(dest) && done.has(idOf(dest)))) return;
      if (idOf(dest)) done.add(idOf(dest));
      moveDestination(doc, dest, m);
    };
    eachNamedDestination(doc, move);
    eachDestination(doc, pages, (holder, key) => isArr(holder.get(key)) && move(holder.get(key)));

    if (cut.length) warnings.push(cutWarning(cut));
    warnings.push(...notesToWarnings(notes));
    const saved = saveDocument(mupdf, doc, { password, outputPath, fallbackPath: core.siblingPath(filePath, '_ukuran', '.pdf'), warnings });
    onProgress?.({ current: wanted.length + 1, total: wanted.length + 1, stage: 'save', message: 'Selesai' });
    return { ok: true, ...saved, pageCount, resizedPages: moved.size };
  } catch (err) {
    return toFailure(err, previewOnly ? 'Pratinjau gagal dibuat' : 'Ukuran halaman gagal diubah');
  } finally {
    core.destroyQuietly(doc);
  }
}

const MAX_BLANK_PAGES = 1000;
/** PDF baru berisi halaman kosong. Ukuran yang diketik sendiri ({ width, height }) dipakai apa adanya. */
async function createBlankPdf({ pageCount = 1, size = 'A4', orientation = 'portrait', outputPath = null } = {}) {
  let doc = null;
  try {
    if (!outputPath) throw new PagesError('Pilih lokasi simpannya dulu.');
    const count = Math.trunc(Number(pageCount));
    if (!(count >= 1 && count <= MAX_BLANK_PAGES)) throw new PagesError(`Jumlah halaman harus antara 1 dan ${MAX_BLANK_PAGES}.`);
    let [width, height] = paperSize(size);
    if (typeof size === 'string' && orientation === 'landscape') [width, height] = [height, width];
    const mupdf = await core.getMuPDF();
    doc = new mupdf.PDFDocument();
    for (let i = 0; i < count; i++) doc.insertPage(-1, doc.addPage([0, 0, width, height], 0, {}, ''));
    const saved = core.savePdfDocument(doc, { outputPath });
    return { ok: true, ...saved, pageCount: count };
  } catch (err) {
    return toFailure(err, 'PDF kosong gagal dibuat');
  } finally {
    core.destroyQuietly(doc);
  }
}

// ============================================================================
// 16. SUSUN LEMBAR CETAK (N-UP & BUKLET)
// ============================================================================
const GRIDS = { 2: [1, 2], 4: [2, 2], 6: [2, 3], 8: [2, 4], 9: [3, 3], 16: [4, 4] }; // [kolom, baris] pada kertas tegak
const ORDERS = ['horizontal', 'horizontal-reversed', 'vertical', 'vertical-reversed'];

/** Anotasi tanpa aliran tampilan digambar sendiri oleh pembaca PDF; buatkan alirannya supaya ikut tergambar di lembar. */
function ensureAppearances(doc, index) {
  const page = doc.loadPage(index);
  try {
    for (const annot of [...page.getAnnotations(), ...page.getWidgets()]) {
      const object = annot.getObject();
      if (hasLook(object)) continue;
      if (isSignatureField(object)) {
        drawSignatureBox(doc, object); // update() akan membuatkan cap "SIGN", lihat hideSignMarks()
        continue;
      }
      try {
        annot.setFlags(annot.getFlags()); // menandai anotasi berubah; tanpa ini update() tidak membuat apa pun
        annot.update();
      } catch {
        // jenis yang memang tidak punya tampilan
      }
    }
  } finally {
    core.destroyQuietly(page);
  }
}

/** Tombol formulir yang oleh pembuatnya ditandai hanya untuk layar, mis. "Kirim" atau "Cetak". */
const isScreenButton = (annot) =>
  nameOf(annot.get('Subtype')) === 'Widget' && !(numOf(annot.get('F')) & 4) && nameOf(annot.getInheritable('FT')) === 'Btn' && (numOf(annot.getInheritable('Ff')) & 65536) !== 0;

const FLAT_KINDS = ['isian formulir', 'komentar', 'kolom tanda tangan'];

/** Yang di lembar tinggal gambarnya, untuk diberitahukan. Tanda tangan digital yang sudah terisi punya peringatan sendiri. */
function flattenedKinds(annot) {
  const subtype = nameOf(annot.get('Subtype'));
  if (['Screen', 'Movie', 'Sound', 'RichMedia', '3D'].includes(subtype)) return ['media'];
  if (subtype === 'Redact') return ['sensor'];
  if (['Watermark', 'PrinterMark', 'TrapNet'].includes(subtype)) return [];
  if (subtype === 'Widget') return !isSignatureField(annot) ? ['isian formulir'] : isSignedField(annot) ? [] : ['kolom tanda tangan'];
  return subtype !== 'FreeText' && textOf(annot.get('Contents')).trim() ? ['komentar', 'catatan'] : ['komentar'];
}

/** Halaman beserta komentar dan isian formulirnya sebagai satu Form XObject yang tegak dan berpangkal di (0, 0). */
function pageAsForm(mupdf, doc, index, pageObj) {
  ensureAppearances(doc, index);
  const page = doc.loadPage(index);
  const frame = core.getPageFrame(mupdf, page);
  core.destroyQuietly(page);
  const drawn = annotsOf(pageObj).filter((annot) => !['Link', 'Popup'].includes(nameOf(annot.get('Subtype'))) && !(numOf(annot.get('F')) & 2) && !isScreenButton(annot));
  const looks = drawn.map((annot) => appearanceOps(doc, pageObj, annot)).filter(Boolean);
  const { bytes, closing } = balancedContents(doc, pageObj);
  const dict = doc.newDictionary();
  dict.put('Type', doc.newName('XObject'));
  dict.put('Subtype', doc.newName('Form'));
  dict.put('BBox', arrayOf(doc, transformRect(frame.toUser, [0, 0, frame.width, frame.height])));
  const toDisplay = invert(frame.toUser);
  dict.put('Matrix', arrayOf(doc, toDisplay));
  core.ensurePageResources(doc, pageObj);
  dict.put('Resources', pageObj.get('Resources'));
  if (isDict(pageObj.get('Group'))) dict.put('Group', pageObj.get('Group'));
  const body = Buffer.concat([Buffer.from('q\n'), bytes, Buffer.from(`${closing}\n${looks.join('\n')}\n`)]);
  return { ref: doc.addStream(body, dict), width: frame.width, height: frame.height, toDisplay, kinds: drawn.flatMap(flattenedKinds) };
}

/** Kotak-kotak di selembar kertas, dalam urutan pengisian. */
function sheetCells([w, h], [columns, rows], { order, gap, margin }) {
  const cw = (w - 2 * margin - (columns - 1) * gap) / columns;
  const ch = (h - 2 * margin - (rows - 1) * gap) / rows;
  const at = (column, row) => ({ x: margin + column * (cw + gap), y: h - margin - (row + 1) * ch - row * gap, w: cw, h: ch });
  const across = range(0, columns);
  const down = range(0, rows);
  const side = order.endsWith('-reversed') ? [...across].reverse() : across;
  return order.startsWith('vertical') ? side.flatMap((c) => down.map((r) => at(c, r))) : down.flatMap((r) => side.map((c) => at(c, r)));
}

/** Pilih arah kertas dan susunan kotak yang membuat halaman tampil paling besar. */
function chooseLayout(paper, perSheet, orientation, page, options) {
  const [short, long] = [Math.min(...paper), Math.max(...paper)];
  const sheets = { portrait: [[short, long]], landscape: [[long, short]], asis: [paper], auto: [[short, long], [long, short]] }[orientation];
  const [a, b] = GRIDS[perSheet];
  let best = null;
  for (const sheet of sheets) {
    const tall = sheet[1] >= sheet[0];
    for (const grid of tall ? [[a, b], [b, a]] : [[b, a], [a, b]]) {
      const [cell] = sheetCells(sheet, grid, options);
      const scale = Math.min(cell.w / page.width, cell.h / page.height);
      if (!best || scale > best.scale * 1.001) best = { sheet, grid, scale };
    }
  }
  return best;
}

/** Urutan halaman buklet: setiap lembar berisi [kiri, kanan] sisi depan lalu sisi belakang; null = kosong. */
function bookletOrder(count, binding) {
  const total = Math.ceil(count / 4) * 4;
  const page = (i) => (i < count ? i : null);
  const sides = [];
  for (let s = 0; s < total / 4; s++) {
    sides.push([page(total - 1 - 2 * s), page(2 * s)], [page(2 * s + 1), page(total - 2 - 2 * s)]);
  }
  return binding === 'right' ? sides.map(([left, right]) => [right, left]) : sides;
}

/** Salin tautan halaman asal ke lembar, pada posisi dan skala barunya. */
function copyLinks(doc, pageObj, sheet, m) {
  return annotsOf(pageObj)
    .filter((annot) => nameOf(annot.get('Subtype')) === 'Link' && (!nil(annot.get('Dest')) || !nil(annot.get('A'))))
    .map((annot) => {
      const copy = doc.addObject(cloneDict(doc, annot, new Set(['P', 'StructParent', 'AP'])));
      const rect = rectOf(annot.get('Rect'));
      if (!rect) return null;
      const factor = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      copy.put('P', sheet);
      copy.put('Rect', arrayOf(doc, transformRect(m, rect)));
      if (isArr(annot.get('QuadPoints'))) copy.put('QuadPoints', movePoints(doc, numbersOf(annot.get('QuadPoints')), m));
      const border = itemsOf(annot.get('Border'));
      if (border.length >= 3) copy.put('Border', arrayOf(doc, border.map((v) => (isNum(v) ? v.asNumber() * factor : v))));
      if (isDict(annot.get('BS'))) {
        const style = cloneDict(doc, annot.get('BS'));
        style.put('W', numOf(style.get('W'), 1) * factor);
        copy.put('BS', style);
      }
      return copy;
    })
    .filter(Boolean);
}

/** `previewOnly`: tidak ada file yang ditulis; hanya lembar `previewPageIndex` yang disusun dan digambar. */
async function imposePages(
  {
    filePath,
    password = '',
    mode = 'nup',
    perSheet = 2,
    paper = 'A4',
    orientation = 'auto',
    order = 'horizontal',
    border = false,
    gapPt = null,
    marginPt = null,
    binding = 'left',
    pageRange = '',
    outputPath = null,
    previewOnly = false,
    previewPageIndex = 0,
    previewMaxEdge = 900,
  } = {},
  onProgress
) {
  let doc = null;
  try {
    const booklet = mode === 'booklet';
    if (!booklet && mode !== 'nup') throw new PagesError('Jenis susunan tidak dikenali. Pilih beberapa halaman per lembar atau buklet.');
    const count = booklet ? 2 : core.finiteOr(perSheet, 2);
    if (!GRIDS[count]) throw new PagesError('Jumlah halaman per lembar harus 2, 4, 6, 8, 9, atau 16.');
    if (!ORIENTATIONS.includes(orientation)) throw new PagesError('Arah kertas tidak dikenali. Pilih otomatis, tegak, atau mendatar.');
    if (!ORDERS.includes(order)) throw new PagesError('Urutan halaman di lembar tidak dikenali.');
    if (binding !== 'left' && binding !== 'right') throw new PagesError('Sisi jilid harus kiri atau kanan.');
    const size = paperSize(paper);
    const gap = core.finiteOr(gapPt, booklet ? 0 : 8);
    const margin = core.finiteOr(marginPt, booklet ? 0 : 18);
    if (gap < 0 || margin < 0) throw new PagesError('Jarak dan margin tidak boleh negatif.');

    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    refuseDynamicForm(doc, quoted(filePath));
    const root = core.getCatalog(doc);
    const originals = flattenPages(doc);
    const wanted = pagesFromRange(pageRange, originals.length);
    const frames = wanted.map((index) => {
      const page = doc.loadPage(index);
      const { width, height } = core.getPageFrame(mupdf, page);
      core.destroyQuietly(page);
      return { width, height };
    });
    const typical = { width: Math.max(...frames.map((f) => f.width)), height: Math.max(...frames.map((f) => f.height)) };
    const options = { order, gap, margin };
    const layout = booklet
      ? { sheet: [Math.max(...size), Math.min(...size)], grid: [2, 1] }
      : chooseLayout(size, count, orientation, typical, options);
    const cells = sheetCells(layout.sheet, layout.grid, booklet ? { order: 'horizontal', gap, margin } : options);
    if (!(cells[0].w >= 10 && cells[0].h >= 10)) throw new PagesError('Margin dan jarak terlalu besar, jadi tidak ada ruang untuk halaman.');
    const sides = booklet
      ? bookletOrder(wanted.length, binding)
      : range(0, Math.ceil(wanted.length / count)).map((i) => range(i * count, (i + 1) * count).map((k) => (k < wanted.length ? k : null)));

    const summary = {
      pageCount: sides.length,
      sourcePageCount: wanted.length,
      sheetCount: booklet ? sides.length / 2 : sides.length,
      blankPages: sides.flat().filter((k) => k === null).length,
      columns: layout.grid[0],
      rows: layout.grid[1],
      sheetWidth: layout.sheet[0],
      sheetHeight: layout.sheet[1],
    };

    const forms = new Map();
    const buildSheet = (side) => {
      const objects = doc.newDictionary();
      const ops = [];
      const placed = [];
      side.forEach((k, slot) => {
        if (k === null) return;
        const index = wanted[k];
        if (!forms.has(index)) forms.set(index, pageAsForm(mupdf, doc, index, originals[index]));
        const form = forms.get(index);
        const cell = cells[slot];
        const scale = Math.min(cell.w / form.width, cell.h / form.height);
        const [x, y] = [cell.x + (cell.w - form.width * scale) / 2, cell.y + (cell.h - form.height * scale) / 2];
        const place = [scale, 0, 0, scale, x, y];
        objects.put(`Hal${index + 1}`, form.ref);
        ops.push(`q ${matrixOps(place)} /Hal${index + 1} Do Q`);
        if (border) ops.push(`q 0.5 w 0 G ${[x, y, form.width * scale, form.height * scale].map(core.num).join(' ')} re S Q`);
        placed.push({ page: originals[index], matrix: concat(form.toDisplay, place) });
      });
      const resources = doc.newDictionary();
      resources.put('XObject', objects);
      return { sheet: doc.addPage([0, 0, ...layout.sheet], 0, resources, ops.join('\n')), placed };
    };
    if (previewOnly) {
      const shown = previewIndex(previewPageIndex, sides.length);
      doc.insertPage(-1, buildSheet(sides[shown]).sheet);
      return { ok: true, ...summary, previewPageIndex: shown, previewDataUrl: previewDataUrl(mupdf, doc, doc.countPages() - 1, previewMaxEdge) };
    }

    const warnings = doc.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    if (core.hasDigitalSignatures(doc)) warnings.push('Tanda tangan digital tidak berlaku di lembar cetak; hanya gambarnya yang tersisa.');
    makeDestinationsExplicit(doc, originals);
    const sheets = [];
    const sheetOf = new Map(); // nomor objek halaman asal → lembarnya
    const placements = [];
    for (const [number, side] of sides.entries()) {
      const { sheet, placed } = buildSheet(side);
      sheets.push(sheet);
      placed.forEach(({ page }) => sheetOf.set(idOf(page), sheet));
      placements.push({ sheet, placed });
      onProgress?.({ current: number + 1, total: sides.length + 1, stage: 'impose', message: `Menyusun lembar ${number + 1}` });
      await breathe();
    }

    // Tautan dan daftar isi tetap bekerja, tetapi sekarang membuka lembar yang memuat halaman tujuannya.
    const dests = createDestinations(doc, originals);
    const toSheet = (dest) => {
      const sheet = sheetOf.get(dests.pageId(dest));
      return sheet ? arrayOf(doc, [sheet, doc.newName('Fit')]) : null;
    };
    eachDestination(doc, originals, (holder, key) => {
      const dest = toSheet(holder.get(key));
      if (dest) holder.put(key, dest);
    });
    writeNamesEntry(doc, 'Dests', readTree(root.get('Names', 'Dests'), 'Names').map(([k, v]) => [k, toSheet(v) || v]));
    for (const [key, value] of entriesOf(root.get('Dests'))) root.get('Dests').put(key, toSheet(value) || value);
    for (const { sheet, placed } of placements) setAnnots(doc, sheet, placed.flatMap(({ page, matrix }) => copyLinks(doc, page, sheet, matrix)));

    const tagged = structTree(doc) !== null;
    dropTags(doc, originals);
    root.delete('AcroForm');
    root.delete('PageLabels');
    root.delete('Threads');
    root.delete('DSS');
    dropUsageRights(doc);
    writeNamesEntry(doc, 'JavaScript', []); // skrip formulir tidak punya kolom lagi
    const claims = dropConformanceClaims(doc);
    const rescued = keepPinnedFiles(doc, forms);
    restructurePages(doc, sheets);

    const kinds = new Set([...forms.values()].flatMap((form) => form.kinds));
    const flat = FLAT_KINDS.filter((kind) => kinds.has(kind));
    if (flat.length) warnings.push(`${capital(joinAnd(flat))} menjadi bagian gambar lembar dan tidak bisa diubah lagi.${kinds.has('catatan') ? ' Teks catatan komentar tidak ikut.' : ''}`);
    if (kinds.has('sensor')) warnings.push('Area sensor yang belum diterapkan hanya menjadi gambar; isi di bawahnya masih ada di file.');
    if (kinds.has('media')) warnings.push('Video, suara, dan objek 3D tidak bisa diputar di lembar cetak; hanya gambarnya yang tersisa.');
    if (rescued) warnings.push(`${rescued} file yang menempel di halaman dipindah ke daftar lampiran dokumen.`);
    if (tagged) warnings.push('Tag aksesibilitas tidak ikut karena beberapa halaman berbagi satu lembar.');
    if (claims.length) warnings.push(`Keterangan ${claims.join(' dan ')} dihapus karena lembar cetak belum tentu memenuhi standar itu.`);
    const saved = saveDocument(mupdf, doc, {
      password,
      outputPath,
      fallbackPath: core.siblingPath(filePath, booklet ? '_buklet' : `_${count}-per-lembar`, '.pdf'),
      allowIncremental: false,
      warnings,
    });
    onProgress?.({ current: sides.length + 1, total: sides.length + 1, stage: 'save', message: 'Selesai' });
    return { ok: true, ...saved, ...summary };
  } catch (err) {
    return toFailure(err, previewOnly ? 'Pratinjau gagal dibuat' : 'Lembar cetak gagal disusun');
  } finally {
    core.destroyQuietly(doc);
  }
}

// ============================================================================
// 17. LAMPIRAN
// ============================================================================
/**
 * Semua lampiran: milik dokumen dan yang menempel di halaman (ikon penjepit). `info.name` dijamin unik dan
 * menjadi kunci untuk perintah lain; untuk lampiran dokumen isinya kunci pohon nama, sama seperti di sesi pembaca.
 */
function collectAttachments(doc) {
  const taken = new Set();
  const out = [];
  const add = (spec, key, place, origin) => {
    const files = isDict(spec) ? spec.get('EF') : null;
    if (!entriesOf(files).length) return; // hanya rujukan ke file di luar PDF; tidak ada isi yang bisa diambil
    const { read, ...info } = core.readFileSpec(spec);
    const name = uniqueFileName(key || info.fileName, taken);
    out.push({ spec, read, ...origin, info: { name, ...info, mimeType: info.mimeType || core.mimeTypeOf(info.fileName), ...place } });
  };
  embeddedFiles(doc).forEach(([key, spec], entry) => add(spec, textOf(key), { source: 'document', pageIndex: null }, { entry }));
  pageRefs(doc).forEach((page, pageIndex) => {
    for (const annot of annotsOf(page)) {
      if (nameOf(annot.get('Subtype')) === 'FileAttachment') add(annot.get('FS'), '', { source: 'page', pageIndex }, { annot });
    }
  });
  return out;
}

const embeddedFiles = (doc) => readTree(core.getCatalog(doc).get('Names', 'EmbeddedFiles'), 'Names');
const listInfo = (doc) => collectAttachments(doc).map((a) => a.info);

/** File yang menempel di halaman hilang bersama halamannya. Pindahkan ke daftar lampiran dokumen; hasilnya jumlah yang dipindah. */
function keepPinnedFiles(doc, pageIndexes) {
  const pairs = embeddedFiles(doc);
  const taken = new Set(pairs.map(([key]) => textOf(key)));
  const known = new Set(pairs.map(([, spec]) => idOf(spec)).filter(Boolean)); // satu file bisa menempel di beberapa halaman
  let moved = 0;
  for (const { annot, spec, info } of collectAttachments(doc)) {
    if (!annot || !pageIndexes.has(info.pageIndex) || known.has(idOf(spec))) continue;
    if (idOf(spec)) known.add(idOf(spec));
    pairs.push([doc.newString(uniqueFileName(info.fileName, taken)), spec]);
    moved++;
  }
  if (moved) writeNamesEntry(doc, 'EmbeddedFiles', pairs);
  return moved;
}

function findAttachments(all, names) {
  const missing = names.filter((name) => !all.some((a) => a.info.name === name));
  if (missing.length) throw new PagesError(`Lampiran tidak ditemukan di dokumen ini: ${listSome(missing)}.`, { code: 'ATTACHMENT_NOT_FOUND' });
  return all.filter((a) => names.includes(a.info.name));
}

async function listAttachments({ filePath, password = '' } = {}) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const attachments = listInfo(doc);
    return { ok: true, filePath, count: attachments.length, attachments };
  } catch (err) {
    return toFailure(err, 'Lampiran gagal dibaca');
  } finally {
    core.destroyQuietly(doc);
  }
}

/** Baca file yang akan dilampirkan; kesalahannya menyebut nama file karena bisa ada banyak file sekaligus. */
function readInput(filePath) {
  const name = path.basename(String(filePath || ''));
  try {
    const stat = fs.statSync(String(filePath || ''));
    if (!stat.isFile()) throw Object.assign(new Error('bukan file'), { code: 'EISDIR' });
    return { bytes: fs.readFileSync(filePath), createdAt: stat.birthtime, modifiedAt: stat.mtime };
  } catch (err) {
    const reason = err?.code === 'ENOENT' ? 'tidak ditemukan.' : `tidak bisa dibaca. ${FILE_ERRORS[err?.code] || ''}`.trim();
    throw new PagesError(`File "${name}" ${reason} Tidak ada yang dilampirkan.`, { code: err?.code === 'ENOENT' ? 'NOT_FOUND' : 'UNREADABLE', filePath });
  }
}

/** Bagian PDF/A yang diakui metadata, mis. { part: 3, conformance: 'B' }; null bila tidak ada. */
function pdfaClaim(doc) {
  const meta = core.getCatalog(doc).get('Metadata');
  if (nil(meta) || !meta.isStream()) return null;
  const xmp = readStreamBytes(meta).toString('utf8');
  const read = (key) => new RegExp(`pdfaid:${key}\\s*(?:=\\s*["']|>)\\s*([^"'<\\s]+)`).exec(xmp)?.[1] || '';
  return read('part') ? { part: Number(read('part')), conformance: read('conformance').toUpperCase() } : null;
}

/** files: [path] atau [{ filePath, name?, description? }]. */
async function addAttachments({ filePath, password = '', files = [], outputPath = null } = {}, onProgress) {
  let doc = null;
  try {
    const wanted = (Array.isArray(files) ? files : []).map((file) => (typeof file === 'string' ? { filePath: file } : file || {}));
    if (!wanted.length) throw new PagesError('Pilih minimal satu file untuk dilampirkan.');
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const root = core.getCatalog(doc);
    const warnings = doc.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    const pairs = embeddedFiles(doc);
    const taken = new Set(pairs.map(([key]) => textOf(key)));
    const claim = pdfaClaim(doc);
    const anyFileAllowed = claim && (claim.part === 3 || (claim.part === 4 && /[EF]/.test(claim.conformance)));
    const added = [];
    for (const [i, file] of wanted.entries()) {
      const asked = path.win32.basename(String(file.name || file.filePath || ''));
      const content = readInput(file.filePath);
      const name = uniqueFileName(asked, taken);
      if (name !== asked) warnings.push(`Lampiran "${asked}" sudah ada, jadi yang baru dinamai "${name}".`);
      const spec = core.createFileSpec(doc, { ...content, name, description: String(file.description || '') });
      if (anyFileAllowed) {
        // PDF/A-3 mewajibkan setiap lampiran dikaitkan ke dokumen beserta jenis hubungannya.
        spec.put('AFRelationship', doc.newName('Unspecified'));
        root.put('AF', arrayOf(doc, [...itemsOf(root.get('AF')), spec]));
      }
      pairs.push([doc.newString(name), spec]);
      added.push(name);
      onProgress?.({ current: i + 1, total: wanted.length + 1, stage: 'attach', message: `Melampirkan ${name}` });
      await breathe();
    }
    writeNamesEntry(doc, 'EmbeddedFiles', pairs);
    if (claim && !anyFileAllowed) {
      dropConformanceClaims(doc, ['PDF/A']);
      warnings.push(`Keterangan PDF/A dihapus karena PDF/A-${claim.part} tidak membolehkan lampiran bebas.`);
    }
    const attachments = listInfo(doc);
    const saved = saveDocument(mupdf, doc, { password, outputPath, fallbackPath: core.siblingPath(filePath, '_lampiran', '.pdf'), warnings });
    onProgress?.({ current: wanted.length + 1, total: wanted.length + 1, stage: 'save', message: 'Selesai' });
    return { ok: true, ...saved, added, attachments };
  } catch (err) {
    return toFailure(err, 'Lampiran gagal ditambahkan');
  } finally {
    core.destroyQuietly(doc);
  }
}

/** names: nama dari listAttachments(); `all: true` menghapus semuanya. File ditulis ulang supaya datanya benar-benar hilang. */
async function removeAttachments({ filePath, password = '', names = [], all = false, outputPath = null } = {}) {
  let doc = null;
  try {
    if (!all && !(Array.isArray(names) && names.length)) throw new PagesError('Pilih lampiran yang akan dihapus.');
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const found = collectAttachments(doc);
    const removed = all ? found : findAttachments(found, names.map(String));
    if (!removed.length) throw new PagesError('Dokumen ini tidak punya lampiran.', { code: 'ATTACHMENT_NOT_FOUND' });
    const warnings = doc.wasRepaired() ? [repairedWarning(quoted(filePath))] : [];
    if (flattenSignatures(doc)) warnings.push('Tanda tangan digital tidak berlaku lagi karena isi file berubah; hanya gambarnya yang tersisa.');
    dropUsageRights(doc);

    const entries = new Set(removed.map((a) => a.entry));
    writeNamesEntry(doc, 'EmbeddedFiles', all ? [] : embeddedFiles(doc).filter((_, i) => !entries.has(i)));
    const pins = removed.map((a) => a.annot).filter(Boolean);
    const pinIds = new Set(pins.flatMap((annot) => [idOf(annot), idOf(annot.get('Popup'))]).filter(Boolean));
    detachFromTags(doc, pins);
    for (const pageIndex of new Set(removed.filter((a) => a.annot).map((a) => a.info.pageIndex))) {
      const page = doc.findPage(pageIndex);
      const pointers = new Set(pins.map((annot) => annot.pointer));
      setAnnots(doc, page, annotsOf(page).filter((annot) => !(idOf(annot) ? pinIds.has(idOf(annot)) : pointers.has(annot.pointer))));
    }
    pinIds.forEach((id) => doc.deleteObject(id));

    // Satu isi bisa dipakai bersama oleh beberapa lampiran; yang dihapus hanya yang sudah tidak dipakai siapa pun.
    const root = core.getCatalog(doc);
    const kept = new Set(collectAttachments(doc).map((a) => idOf(a.spec)));
    const gone = new Set(removed.map((a) => idOf(a.spec)).filter((id) => id && !kept.has(id)));
    const linked = itemsOf(root.get('AF'));
    const left = linked.filter((spec) => !gone.has(idOf(spec)));
    if (!left.length) root.delete('AF');
    else if (left.length !== linked.length) root.put('AF', arrayOf(doc, left));
    gone.forEach((id) => doc.deleteObject(id));

    const attachments = listInfo(doc);
    const saved = saveDocument(mupdf, doc, { password, outputPath, fallbackPath: core.siblingPath(filePath, '_tanpa-lampiran', '.pdf'), allowIncremental: false, warnings });
    return { ok: true, ...saved, removed: removed.map((a) => a.info.name), attachments };
  } catch (err) {
    return toFailure(err, 'Lampiran gagal dihapus');
  } finally {
    core.destroyQuietly(doc);
  }
}

/** Nama file dari dalam PDF tidak bisa dipercaya: bisa berisi folder, karakter terlarang, atau sangat panjang. */
function safeAttachmentName(name) {
  const ext = path.extname(name);
  const base = core.safeFileName(name.slice(0, name.length - ext.length), 'lampiran').slice(0, 100);
  return core.safeFileName(base + ext.slice(0, 20), 'lampiran');
}

/** Isi lampiran; null bila alirannya rusak. `intact` false bila ukuran atau sidik MD5 yang tercatat di PDF tidak cocok. */
function readAttachment({ spec, read, info }) {
  try {
    const bytes = read();
    const stream = [spec.get('EF').get('UF'), spec.get('EF').get('F')].find((v) => !nil(v) && v.isStream());
    if (!bytes || !stream || isUndecodable(stream, bytes.length)) return null;
    const params = isDict(stream.get('Params')) ? stream.get('Params') : null;
    const size = params?.get('Size');
    const checksum = params?.get('CheckSum');
    const sameSize = !isNum(size) || size.asNumber() === bytes.length;
    const sameContent = nil(checksum) || !checksum.isString() || crypto.createHash('md5').update(bytes).digest().equals(Buffer.from(checksum.asByteString()));
    return { bytes, intact: sameSize && sameContent };
  } catch (err) {
    core.reportError('pdf-pages-engine, lampiran', err, info);
    return null;
  }
}

/**
 * Simpan lampiran ke disk. Dengan `name`: satu lampiran ke `outputPath` (atau ke `outputDir`).
 * Tanpa `name`: semua lampiran (atau yang ada di `names`) ke `outputDir`.
 * Bila ada yang bisa menjalankan program, tidak satu pun ditulis (RISKY_FILE) sampai dipanggil lagi dengan `confirmed`.
 */
async function extractAttachment({ filePath, password = '', name = null, names = null, outputPath = null, outputDir = null, confirmed = false } = {}, onProgress) {
  let doc = null;
  const written = [];
  try {
    const mupdf = await core.getMuPDF();
    doc = openPdf(mupdf, filePath, password);
    const found = collectAttachments(doc);
    if (!found.length) throw new PagesError('Dokumen ini tidak punya lampiran.', { code: 'ATTACHMENT_NOT_FOUND' });
    const single = name !== null && name !== undefined && name !== '';
    const wanted = single ? findAttachments(found, [String(name)]) : Array.isArray(names) && names.length ? findAttachments(found, names.map(String)) : found;
    // Nama yang dirapikan bisa berakhir lain dari nama aslinya: "laporan.exe/" ditulis sebagai "laporan.exe".
    const risky = wanted.map(({ info }) => (programType(info.fileName) ? info.fileName : safeAttachmentName(info.fileName)));
    const warning = confirmed ? null : programWarning(risky) || programWarning([path.basename(outputPath || '')]);
    if (warning) throw new PagesError(warning, { code: 'RISKY_FILE' });
    const zoneMark = readMark(filePath);
    const targetDir = outputDir || (single ? path.dirname(filePath) : path.join(path.dirname(filePath), `${core.safeFileName(path.basename(filePath, path.extname(filePath)))}_lampiran`));
    const warnings = [];
    const files = [];
    for (const [i, attachment] of wanted.entries()) {
      const { info } = attachment;
      const content = readAttachment(attachment);
      if (content) {
        if (!content.intact) warnings.push(`Isi "${info.fileName}" tidak cocok dengan catatan di dalam PDF; file itu mungkin rusak.`);
        const target = writeOutput(single ? outputPath : null, path.join(targetDir, safeAttachmentName(info.fileName)), content.bytes);
        writeMark(target, zoneMark);
        if (!(single && outputPath)) written.push(target);
        files.push({ name: info.name, fileName: path.basename(target), outputPath: target, size: content.bytes.length });
      } else warnings.push(`Lampiran "${info.fileName}" rusak, jadi tidak bisa disimpan.`);
      onProgress?.({ current: i + 1, total: wanted.length, stage: 'extract', message: `Menyimpan ${info.fileName}` });
      await breathe();
    }
    if (!files.length) throw new PagesError(warnings.join(' '), { code: 'ATTACHMENT_BROKEN' });
    const extra = warnings.length ? { warnings } : {};
    if (single) return { ok: true, outputPath: files[0].outputPath, outputFileName: files[0].fileName, outputSize: files[0].size, ...extra };
    return { ok: true, outputDir: targetDir, fileCount: files.length, files, ...extra };
  } catch (err) {
    written.forEach(deleteQuietly);
    return toFailure(err, 'Lampiran gagal disimpan');
  } finally {
    core.destroyQuietly(doc);
  }
}

// ============================================================================
// 18. DOKUMEN YANG SEDANG DIBUKA
// ============================================================================
/** Sesi pembaca menampilkan kalimat kesalahan apa adanya ke pengguna, jadi pesan teknis diterjemahkan di sini. */
const translated = (action, fn) => (doc, ...args) => {
  try {
    return fn(doc, ...args);
  } catch (err) {
    // abandonOperation() memulihkan pohon halaman tetapi tidak indeksnya, jadi findPage() akan menunjuk halaman yang
    // sudah tidak ada. Indeks dimatikan di sini dan menyala lagi pada perubahan halaman berikutnya.
    doc.setPageTreeCache(false);
    const { error, code } = toFailure(err, action);
    throw new PagesError(error, { code });
  }
};

/** Bab yang baru disisipkan (`count` butir teratas terakhir) dipindah ke depan bab pertama yang halamannya sesudahnya. */
function placeNewBookmarks(doc, count, nextPage) {
  const root = core.getCatalog(doc).get('Outlines');
  if (!count || !isDict(root)) return;
  const items = outlineSiblings(root, new Set());
  const [own, added] = [items.slice(0, -count), items.slice(-count)];
  const pages = pageRefs(doc);
  const position = new Map(pages.map((page, i) => [idOf(page), i]));
  const dests = createDestinations(doc, pages);
  const next = own.findIndex((item) => position.get(dests.pageId(firstTarget(dests, [item]))) >= nextPage);
  if (next >= 0) setOutlineItems(doc, [...own.slice(0, next), ...added, ...own.slice(next)]);
}

/**
 * Perubahan halaman untuk dokumen yang terbuka di pembaca (pdf-session-engine). Dipanggil di antara beginOperation()
 * dan endOperation() pada dokumen berjurnal, jadi tidak boleh memakai deleteObject(), saveToBuffer(), atau nilai
 * acak: setiap langkah harus bisa diurungkan dan diputar ulang dengan hasil yang sama.
 *
 * Hasilnya { gone, warnings }. `gone` tidak kosong bila ada isi lama yang tidak boleh tersisa: dokumen bertanda tangan
 * harus ditulis ulang utuh, bukan ditambah revisi. Isinya penanda 0, bukan nomor objek, karena MuPDF menomori ulang
 * objek setiap kali dokumen diserialkan di tengah sesi (mis. ekstrak halaman); menghapus memakai nomor yang dicatat
 * sebelumnya akan menghapus objek lain. Data lamanya sudah dilepas di sini dan tidak ikut tertulis saat disimpan.
 */
const OLD_DATA = [0];
const inPlace = {
  /** Susunan baru: indeks yang berulang menjadi salinan, yang tidak disebut dibuang. Rujukan halaman baru juga diterima. */
  arrange: translated('Halaman gagal disusun', (doc, sequence) => {
    refuseDynamicForm(doc, 'dokumen ini');
    const signatures = signedFields(doc).size;
    const { notes, gone } = arrangePages(doc, sequence);
    const warnings = notesToWarnings(notes);
    if (signedFields(doc).size < signatures) warnings.push('Tanda tangan digital di halaman yang dihapus ikut terhapus.');
    // Dikosongkan supaya rujukan yang terlewat tidak bisa menghidupkan isi halaman lama.
    for (const id of gone) {
      const object = doc.newIndirect(id);
      entriesOf(object).forEach(([key]) => object.delete(key));
    }
    return { gone: gone.length ? OLD_DATA : [], warnings };
  }),

  /** Sisipkan halaman `pages` milik `src` sebelum halaman `at`. `src` berubah; pemanggil yang menutupnya. */
  insert: translated('Halaman gagal disisipkan', (doc, src, at, { pages, bookmarkTitle = null, fileName = 'file lain' }) => {
    refuseDynamicForm(doc, 'dokumen ini');
    const total = doc.countPages();
    const countFiles = () => readTree(core.getCatalog(doc).get('Names', 'EmbeddedFiles'), 'Names').length;
    const filesBefore = countFiles();
    const { pageCount, bookmarkCount, warnings, notes } = adoptPages(doc, src, pages, { label: quoted(fileName), bookmarkTitle });
    if (at < total) {
      mergeNotes(notes, arrangePages(doc, [...range(0, at), ...range(total, total + pageCount), ...range(at, total)]).notes);
      placeNewBookmarks(doc, bookmarkCount, at + pageCount);
    }
    return { gone: [], warnings: [...warnings, ...notesToWarnings(notes)], attachments: countFiles() > filesBefore };
  }),

  /** Ganti isi halaman `targets[k]` dengan halaman `start + k` milik `src`. `src` berubah; pemanggil yang menutupnya. */
  replace: translated('Isi halaman gagal diganti', (doc, src, targets, start, { fileName = null } = {}) => {
    const label = fileName ? quoted(fileName) : 'file pengganti';
    refuseDynamicForm(doc, 'dokumen ini');
    if (new Set(targets).size < targets.length) throw new PagesError('Halaman yang diganti tidak boleh disebut dua kali.');
    const wasTagged = isTagged(doc);
    const warnings = admitSource(doc, src, label);
    const notes = restructurePages(src, range(start, start + targets.length)).notes;
    let pages = pageRefs(doc);
    // Satu objek halaman yang dipakai di dua tempat akan ikut terganti di tempat lain, jadi pisahkan dulu.
    if (new Set(pages.map(idOf)).size < pages.length) pages = arrangePages(doc, range(0, pages.length)).pages;
    const result = replacePages(doc, src, targets.map((i) => pages[i]));
    mergeNotes(notes, result.notes);

    const { Link, Widget } = result.leftOut;
    if (Link.length) warnings.push(`Tautan dari ${label} tidak diambil di halaman ${listSome(Link)} karena halaman itu sudah punya tautan sendiri.`);
    if (Widget.length) warnings.push(`Kolom formulir dari ${label} tidak diambil di halaman ${listSome(Widget)} karena halaman itu sudah punya kolom sendiri.`);
    if (result.reshaped.length) warnings.push(`Ukuran atau arah halaman ${listSome(result.reshaped)} berubah. Periksa letak komentar, tautan, dan kolom formulirnya.`);
    if (wasTagged && result.notes.tagsMixed) warnings.push(`Halaman dari ${label} tidak punya tag aksesibilitas, jadi hasilnya tidak lagi ditandai sebagai PDF bertag.`);
    warnings.push(...claimsAfterMixing(doc), ...notesToWarnings(notes));
    return { gone: result.gone ? OLD_DATA : [], warnings };
  }),

  /** Nomor baru untuk halaman `from` sampai `to` (indeks, keduanya termasuk); label halaman lain tidak berubah. */
  relabel: translated('Nomor halaman gagal diubah', (doc, { from, to, style = 'D', prefix = '', first = 1 }) => {
    const rules = core.readPageLabelRules(doc);
    const labels = range(0, doc.countPages()).map((i) => (i >= from && i <= to ? { style, prefix, number: first + i - from } : labelAt(rules, i)));
    const next = rulesFromLabels(labels);
    core.writePageLabelRules(doc, isPlainNumbering(next) ? [] : next);
  }),

  /** Jadikan tanda tangan digital gambar biasa sebelum seluruh file ditulis ulang. True bila ada yang dilepas. */
  flattenSignatures: translated('Tanda tangan digital gagal dilepas', flattenSignatures),
};

module.exports = {
  inPlace,
  mergePdfs,
  splitPdf,
  organizePages,
  getPageThumbnails,
  getPageLabels,
  setPageLabels,
  resizePages,
  createBlankPdf,
  imposePages,
  listAttachments,
  addAttachments,
  removeAttachments,
  extractAttachment,
};
