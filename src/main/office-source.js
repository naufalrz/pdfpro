// ============================================================================
// SUMBER OFFICE — memeriksa dokumen dari orang lain sebelum dibuka.
//
//   serverOf      : server yang akan dihubungi Windows bila sebuah alamat dibuka
//   openPackage   : isi ZIP (docx, xlsx, pptx, odt, …) dengan batas ukuran, supaya file kecil tidak mengembang menghabiskan memori
//   inspectSource : dokumen berpassword atau tidak, dan salinan tanpa tautan yang dimuat sendiri oleh Office saat dibuka
//
// openPackage dan inspectSource dipanggil di proses pekerja: file yang rusak paling jauh mematikan proses itu, bukan aplikasinya.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const { reportError } = require('./error-report');

/** Kegagalan yang pesannya sudah layak dibaca pengguna. */
class ConvertError extends Error {
  constructor(message, code = null) {
    super(message);
    if (code) this.code = code;
  }
}

const extensionOf = (filePath) => path.extname(filePath || '').slice(1).toLowerCase();

// ============================================================================
// 1. ALAMAT
// ============================================================================
/** Skema yang isinya ada di dokumen itu sendiri atau di komputer ini. */
const LOCAL_SCHEME = /^(?:file|data|cid|about|macro|slot|vnd\.sun\.star\.(?:script|package))$/;

/**
 * Server yang dihubungi Windows bila alamat ini dibuka, atau '' bila di komputer ini. Mengenali "\\server\x", "file://server/x",
 * "file:///%5Cserver%5Cx", garis miring campuran, dan "\\?\UNC\…"; selain file: hasilnya nama skemanya, mis. "https:".
 * Hanya membaca tulisannya, tidak menyentuh disk atau jaringan. Yang meragukan dianggap server lain.
 */
function serverOf(address) {
  const text = String(address)
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/[\t\r\n]/g, '')
    .replace(/^[\0- ]+/, '')
    .replace(/\\/g, '/');
  const scheme = /^([a-z][a-z0-9+.-]+):/i.exec(text)?.[1].toLowerCase(); // satu huruf berarti drive
  if (scheme && !LOCAL_SCHEME.test(scheme)) return `${scheme}:`;
  if (scheme && scheme !== 'file') return '';
  const [, slashes, first, rest] = /^(\/*)([^/]*)(.*)/s.exec(scheme ? text.slice(5) : text);
  if (first === '??') return first; // "\??\UNC\server\x": cara Windows sendiri menulis jalur
  if (slashes.length < 2 || /^[a-z][:|]$/i.test(first)) return '';
  if (/^localhost$/i.test(first)) return serverOf(rest); // "file://localhost//server/x"
  return first.toLowerCase() || '?';
}

/**
 * Server tempat file ini sendiri berada; '' bila di komputer ini. Drive jaringan ("Z:") dan pintasan ke server diikuti: dokumen kantor
 * di sana biasa mengambil logonya lewat "\\server\…", dan server itu toh sudah dihubungi untuk membuka dokumennya.
 */
function homeOf(filePath) {
  const file = path.resolve(filePath);
  let server = serverOf(file);
  try {
    server ||= serverOf(fs.realpathSync.native(file));
  } catch {
    // jalurnya tidak bisa diurai, mis. di sebagian drive awan
  }
  return /^(?:\?{1,2}|\.)$/.test(server) ? '' : server; // "\\?\C:\…" hanya cara lain menulis jalur panjang
}

/** Alamat ini di server selain `home`? */
const isAway = (address, home) => !['', home].includes(serverOf(address));

// ============================================================================
// 2. PAKET ZIP
// ============================================================================
const MB = 1048576;
/**
 * Batas isi paket sesudah dibongkar; ZIP beberapa ratus KB bisa mengembang menjadi gigabita.
 *   xml   : mesin bawaan memakai memori 10–19 kali ukuran XML-nya (diukur pada docx, xlsx, dan pptx buatan), sedangkan satu
 *           proses mendapat 4,3 GB. 200 MB kira-kira 10.000 halaman Word atau 5 juta sel Excel.
 *   total : semua bagian termasuk foto dan video, yang hampir tidak mengecil di dalam ZIP. Node tidak membaca file di atas 2 GB,
 *           jadi paket yang isinya melebihi itu mengembang jauh dari ukuran filenya.
 *   list  : daftar tautan dan manifes, sekitar 200 byte per baris: cukup untuk ratusan ribu gambar dan tautan.
 *   scan  : isi dokumen yang hanya dilihat sepotong-sepotong tanpa pohon XML, sebelum dibuka LibreOffice atau Office.
 */
const LIMITS = { xml: 200 * MB, total: 2048 * MB, list: 64 * MB, scan: 1024 * MB };

const sizeText = (bytes) => (bytes >= 1024 * MB ? `${(bytes / (1024 * MB)).toFixed(1).replace('.', ',')} GB` : `${Math.ceil(bytes / MB)} MB`);
const tooLarge = (size, limit) =>
  new ConvertError(`Isi file ini mengembang menjadi ${sizeText(size)} setelah dibongkar, melebihi batas ${sizeText(limit)}. Bagi dokumennya menjadi beberapa file, atau simpan sebagai PDF langsung dari aplikasi aslinya.`, 'TOO_LARGE');

const ZIP_END = 'PK\x05\x06'; // awal catatan penutup sebuah ZIP
const STORED = '\x00\x00'; // tanda ZIP untuk bagian yang tidak dimampatkan
/** Ukuran yang tertulis di daftar isi ZIP. Bagian kosong disimpan JSZip dalam bentuk lain, dan ukuran di atas 2 GB dibacanya negatif. */
const declaredSize = (entry) => (entry._data?.uncompressedSize || 0) >>> 0;

/** Bongkar satu bagian. Ukuran di daftar isi ZIP bisa dipalsukan, jadi pembongkarannya berhenti begitu hasilnya melewati ukuran itu. */
function unpack(entry) {
  const size = declaredSize(entry);
  if (!size) return Buffer.alloc(0);
  const { compressedContent, compression } = entry._data;
  let bytes;
  try {
    bytes = compression.magic === STORED ? Buffer.from(compressedContent) : zlib.inflateRawSync(compressedContent, { maxOutputLength: size, chunkSize: Math.min(size + 64, 4 * MB) });
  } catch (err) {
    if (err.code !== 'ERR_BUFFER_TOO_LARGE') throw new ConvertError(`File ini rusak: bagian "${path.posix.basename(entry.name)}" tidak terbaca.`);
  }
  if (bytes?.length === size) return bytes;
  throw new ConvertError('Isi file ini tidak sama besar dengan yang tertulis di dalamnya. File seperti ini rusak atau sengaja dibuat untuk menghabiskan memori, jadi tidak dibuka. Mintalah file yang baru kepada pengirimnya.', 'TOO_LARGE');
}

const damagedPackage = (kind) => new ConvertError(`File ini rusak atau bukan file ${kind} yang sebenarnya. Bila masih bisa dibuka di aplikasi aslinya, simpan ulang dari sana lalu coba lagi.`);

/** Buka paket ZIP tanpa membongkar apa pun. `kind` disebut di pesan bila ternyata bukan ZIP. */
async function openPackage(bytes, kind) {
  let zip;
  try {
    zip = await require('jszip').loadAsync(bytes);
  } catch {
    throw damagedPackage(kind);
  }
  const entries = () => Object.values(zip.files).filter((entry) => !entry.dir);
  return {
    zip,
    names: () => entries().map((entry) => entry.name),
    /** Tolak paket yang menurut daftar isinya akan mengembang melewati batas, sebelum ada yang dibongkar. */
    ensureWithin(limits = LIMITS) {
      const sum = (list) => list.reduce((n, entry) => n + declaredSize(entry), 0);
      const xml = sum(entries().filter((entry) => /\.(?:xml|rels|vml)$/i.test(entry.name)));
      if (xml > limits.xml) throw tooLarge(xml, limits.xml);
      const total = sum(entries());
      if (total > limits.total) throw tooLarge(total, limits.total);
    },
    /** Isi satu bagian, atau null bila tidak ada. */
    read(name, limit = LIMITS.total) {
      const entry = zip.files[name];
      if (!entry || entry.dir) return null;
      if (declaredSize(entry) > limit) throw tooLarge(declaredSize(entry), limit);
      return unpack(entry);
    },
    /** Bongkar semuanya sekali untuk memastikan ukurannya benar, sebelum paketnya diserahkan ke pustaka yang tidak punya batas. */
    verify() {
      for (const entry of entries()) unpack(entry);
    },
  };
}

// ============================================================================
// 3. TAUTAN YANG DIMUAT SAAT DIBUKA
// ============================================================================
// Spasinya ditulis satu per satu: \s juga mengenali byte A0, yang di sini adalah potongan huruf seperti "à".
const TAG = /<([^ \t\r\n<>"'=/!?]+)(?=[ \t\r\n/>])((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/g;
const ATTRIBUTE = /([^ \t\r\n=<>"'/]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')/g;
const SLICE = 32 * MB;
const localName = (name) => name.slice(name.indexOf(':') + 1);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** Nilai atribut sesudah &amp; dan sejenisnya diurai. Entitas yang tidak dikenal tidak bisa dipastikan isinya, jadi dianggap alamat asing. */
function attributeValue(raw) {
  let known = true;
  const text = Buffer.from(raw, 'latin1').toString('utf8').replace(/&(?:#x([0-9a-f]+)|#(\d+)|([^;&\s]+));/gi, (_, hex, decimal, name) => {
    const code = name ? ENTITIES[name]?.codePointAt(0) : Number.parseInt(hex || decimal, hex ? 16 : 10);
    known &&= code <= 0x10ffff;
    return known ? String.fromCodePoint(code) : '';
  });
  return known ? text : '//?/';
}

/** 'utf-16le' atau 'utf-16be' bila tulisannya dua byte per huruf, selain itu null. */
function wideEncoding([a, b]) {
  if ((a === 0xff && b === 0xfe) || (a === 0x3c && b === 0)) return 'utf-16le';
  return (a === 0xfe && b === 0xff) || (a === 0 && b === 0x3c) ? 'utf-16be' : null;
}

const oddContent = () => new ConvertError('Isi file ini ditulis dengan cara yang tidak wajar sehingga tautannya tidak bisa diperiksa, jadi file ini tidak dibuka. Buka dan simpan ulang di aplikasi aslinya, lalu coba lagi.');

/** Tautan bisa disembunyikan di balik entitas buatan sendiri atau pengodean huruf yang langka. Office dan LibreOffice tidak pernah menulis file seperti itu. */
function ensurePlainXml(xml) {
  const head = xml.toString('latin1', 0, 400);
  const encoding = /<\?xml[^>]*\sencoding\s*=\s*["']([^"']*)/.exec(head)?.[1] ?? 'utf-8';
  if (!xml.length || (/^(?:\xef\xbb\xbf)?\s*</.test(head) && /^(?:utf-?(?:8|16(?:[lb]e)?)|us-ascii|iso-8859-\d+|windows-125\d)$/i.test(encoding) && !xml.includes(0) && !xml.includes('<!ENTITY'))) return;
  throw oddContent();
}

/**
 * Ubah atribut tag XML tanpa menyentuh yang lain. `visit(nama tag, atribut)` mengembalikan { atribut: nilai baru } atau null; hanya
 * tag yang cocok dengan `hint` yang ditanyakan. → Buffer baru, atau null bila tidak ada yang berubah.
 * Dibaca sebagai latin1 supaya setiap byte kembali persis sama, dan sepotong-sepotong karena isinya bisa lebih panjang dari satu string.
 */
function editTags(bytes, hint, visit) {
  const wide = wideEncoding(bytes);
  const xml = wide ? Buffer.from(new TextDecoder(wide).decode(bytes)) : bytes;
  ensurePlainXml(xml);
  const written = (key, value) => `${key}="${value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')}"`;
  const pieces = [];
  let changed = false;
  for (let from = 0, to; from < xml.length; from = to) {
    to = from + SLICE;
    if (to < xml.length) {
      // Potong tepat di awal sebuah tag.
      const cut = xml.lastIndexOf(0x3c, to);
      to = cut > from ? cut : xml.indexOf(0x3c, to);
      if (to < 0) to = xml.length;
    } else to = xml.length;
    const text = xml.toString('latin1', from, to);
    const edited = text.replace(TAG, (tag, name, inner) => {
      if (!hint.test(inner)) return tag;
      const attributes = {};
      for (const [, key, double, single] of inner.matchAll(ATTRIBUTE)) attributes[key] = attributeValue(double ?? single);
      const wanted = visit(name, attributes);
      if (!wanted) return tag;
      const next = inner.replace(ATTRIBUTE, (whole, key) => (Object.hasOwn(wanted, key) ? written(key, wanted[key]) : whole));
      const extra = Object.keys(wanted).filter((key) => !(key in attributes)).map((key) => ` ${written(key, wanted[key])}`);
      return `<${name}${extra.join('')}${next}>`;
    });
    if (edited !== text) changed = true;
    pieces.push(edited === text ? xml.subarray(from, to) : Buffer.from(edited, 'latin1'));
  }
  if (!changed) return null;
  const edited = Buffer.concat(pieces);
  return wide ? Buffer.from(`\ufeff${edited}`, 'utf16le') : edited;
}

const decodePath = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Rujukan ke workbook lain: Excel dibuka dengan UpdateLinks = 0, jadi nilainya diambil dari simpanan di file ini, bukan dari alamatnya. */
const WORKBOOK_RELATION = /\/externalLink(?:Long)?Path$|\/xlExternalLinkPath\//i;
const WORKBOOK_FOLDER = /(?:^|\/)xl\/externalLinks\/_rels\//i;

/**
 * Id relasi yang dipakai tag selain tautan klik. Jenis relasi hanya tulisan: templat atau gambar yang jenisnya ditulis "hyperlink"
 * bisa tetap dimuat Office, jadi yang menentukan adalah tag yang memakainya. Bagian pemakainya tidak ada: semua id dianggap dimuat.
 */
function loadedIds(pkg, relsName) {
  const plain = (name) => decodePath(name).replace(/\\/g, '/').toLowerCase();
  const owner = pkg.names().find((name) => plain(name) === plain(relsName).replace(/_rels\/([^/]+)\.rels$/, '$1'));
  if (!owner) return { has: () => true };
  const ids = new Set();
  editTags(pkg.read(owner, LIMITS.scan), /:(?:id|embed|link|href|pict|relid)\s*=/i, (tag, attributes) => {
    if (!/^(?:hyperlink|hlink\w*)$/i.test(localName(tag))) for (const [name, value] of Object.entries(attributes)) if (name.includes(':')) ids.add(value);
    return null;
  });
  return ids;
}

/**
 * Bagian paket yang bisa memuat tautan: [nama, cara membacanya].
 *   links(tag, atribut) → [{ name: nama atributnya, address: alamatnya, clicked: baru dibuka bila diklik,
 *                            full: alamat lengkapnya bila ditulis relatif terhadap dokumennya }]
 *   fixed : atribut lain yang ikut dipasang saat alamatnya diganti
 */
function linkedParts(pkg, filePath, home) {
  /** "foto.png" atau "data.xlsx#Rekap" → alamat lengkap di komputer ini. */
  const full = (folder, address) => {
    const [, place, anchor] = /^([^#]*)(.*)$/s.exec(address);
    return place ? pathToFileURL(path.resolve(folder, decodePath(place))).href + anchor : null;
  };
  // Alamat relatif dihitung dari sini bila diisi (File > Info > Hyperlink Base).
  const app = pkg.read('docProps/app.xml', LIMITS.list) || Buffer.alloc(0);
  const bases = [...new TextDecoder(wideEncoding(app) || 'latin1').decode(app).matchAll(/<(?:[\w.-]+:)?HyperlinkBase[^>]*>(?:<!\[CDATA\[)?([^<\]]+)/g)].map((m) => attributeValue(m[1]));
  const base = bases.find((b) => isAway(b, home)) ?? bases[0] ?? '';
  const relationships = (part) => {
    let loaded = null; // baru dibaca bila ada tautan klik ke server lain
    return {
      hint: /Target/,
      limit: LIMITS.list,
      fixed: { TargetMode: 'External' },
      links(tag, { Id, Type = '', Target, TargetMode }) {
        if (localName(tag) !== 'Relationship' || Target === undefined || (WORKBOOK_RELATION.test(Type) && WORKBOOK_FOLDER.test(decodePath(part)))) return [];
        const relative = TargetMode === 'External' && !/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(Target);
        const address = relative && base ? `${base}/${Target}` : Target;
        const clicked = /\/hyperlink$/i.test(Type) && !(isAway(address, home) && (loaded ??= loadedIds(pkg, part)).has(Id));
        return [{ name: 'Target', address, clicked, full: relative && !base ? full(path.dirname(filePath), Target) : null }];
      },
    };
  };
  const openDocument = {
    hint: /:(?:href|image-data)\s*=/,
    limit: LIMITS.scan,
    links: (tag, attributes) =>
      Object.entries(attributes)
        .filter(([name]) => /:(?:href|image-data)$/.test(name))
        // Bagi OpenDocument, dokumennya sendiri adalah folder: "../foto.png" berarti di sebelah filenya.
        .map(([name, address]) => ({ name, address, clicked: /^(?:a|event-listener)$/.test(localName(tag)), full: /^\.\.[\\/]/.test(address) ? full(filePath, address) : null })),
  };
  const names = pkg.names();
  const pick = (pattern, readerOf) => names.filter((name) => pattern.test(decodePath(name))).map((name) => [name, readerOf(name)]);
  return [...pick(/\.rels$/i, relationships), ...(names.includes('content.xml') ? pick(/(?:^|\/)(?:content|styles|meta|settings)\.xml$/i, () => openDocument) : [])];
}

/**
 * Isi ZIP ini bisa dibaca lain oleh Office: dua bagian bernama sama, bagian yang ditandai sebagai folder, atau yang ukurannya
 * tertulis nol. Office lalu bisa memuat tautan yang tidak terlihat di sini, jadi yang dibuka salinan yang ditulis ulang.
 */
function isAmbiguous(bytes, pkg) {
  const end = bytes.lastIndexOf(ZIP_END, undefined, 'latin1');
  const all = Object.values(pkg.zip.files);
  return bytes.readUInt16LE(end + 10) !== all.length || all.some((entry) => /\.(?:rels|xml)\/?$/i.test(entry.name) && !declaredSize(entry));
}

const LINKS_REMOVED =
  'Tautan ke server lain di dokumen ini dihapus sebelum dibuka, yaitu templat, gambar, atau objek yang tidak tersimpan di dalam filenya. Bagian itu mungkin tidak ada di PDF; tautan biasa yang bisa diklik tetap ada. Bila bagian itu penting dan pengirimnya Anda percaya, buka dokumennya di aplikasi aslinya lalu simpan sebagai PDF dari sana.';
const LINKS_KEPT =
  'Dokumen ini mengambil gambar atau isi dari server lain, dan tautan seperti itu tidak bisa dihapus dari jenis file ini. Server itu mungkin ikut dihubungi saat dokumennya diubah. Untuk dokumen dari orang yang tidak dikenal, putuskan sambungan internet dulu.';

/** → { encrypted, bytes, warnings }; `bytes` null bila file aslinya boleh dibuka apa adanya. */
async function cleanPackage(bytes, filePath, gone) {
  const pkg = await openPackage(bytes, `.${extensionOf(filePath)}`);
  const encrypted = Boolean(pkg.read('META-INF/manifest.xml', LIMITS.list)?.includes('encryption-data'));
  const home = homeOf(filePath);
  // Bagian yang terenkripsi bukan XML lagi. Manifesnya bisa berbohong, jadi yang masih terbaca tetap diperiksa.
  const parts = linkedParts(pkg, filePath, home).filter(([name, { limit }]) => !encrypted || /^(?:\xef\xbb\xbf)?\s*<(?:\?xml|[\w:-]+)[\s>]/.test(pkg.read(name, limit).toString('latin1', 0, 200)));
  /** `decide(tautan)` → alamat penggantinya, atau null. */
  const edit = ([name, { hint, limit, links, fixed }], decide) =>
    editTags(pkg.read(name, limit), hint, (tag, attributes) => {
      const changes = links(tag, attributes).flatMap((link) => {
        const to = decide(link);
        return to ? [[link.name, to]] : [];
      });
      return changes.length ? { ...Object.fromEntries(changes), ...fixed } : null;
    });
  /** Dimuat sendiri dari server lain begitu dokumennya dibuka? */
  const fetched = ({ address, clicked }) => !clicked && isAway(address, home);
  let away = 0;
  for (const part of parts) {
    edit(part, (link) => {
      if (fetched(link)) away++;
      return null;
    });
  }
  if (!away && !isAmbiguous(bytes, pkg)) return { encrypted, bytes: null, warnings: [] };
  for (const part of parts) {
    // Salinannya ada di folder lain, jadi gambar dan lampiran di samping dokumennya ditunjuk dengan alamat lengkap.
    const edited = edit(part, (link) => (fetched(link) ? gone : link.full));
    if (edited) pkg.zip.file(part[0], edited);
  }
  // Bagian yang tidak berubah disalin tanpa dibongkar; "mimetype" OpenDocument memang harus tetap tidak dimampatkan.
  for (const entry of Object.values(pkg.zip.files)) if (entry._data?.compression?.magic === STORED) entry.options.compression = 'STORE';
  return { encrypted, bytes: await pkg.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), warnings: away ? [LINKS_REMOVED] : [] };
}

// --- RTF ---
const RTF_TOKEN = /\\'([0-9a-f]{2})|\\u(-?\d+) ?(?:\\'[0-9a-f]{2}|[^\\{}])?|\\([^a-z])|\\[a-z]+-?\d* ?|([{}])|[\r\n]+|[^\\{}\r\n]+/gi;

/** Teks di dalam kelompok RTF yang sedang terbuka mulai `from`, dan letak kurung penutupnya. `open`: belum ditutup sampai `to`. */
function rtfGroup(bytes, from, to = Math.min(from + 65536, bytes.length)) {
  let text = '';
  let depth = 0;
  for (const token of bytes.toString('latin1', from, to).matchAll(RTF_TOKEN)) {
    const [whole, hex, code, symbol, brace] = token;
    if (brace === '{') depth++;
    else if (brace && !depth--) return { text, end: from + token.index };
    else if (hex) text += String.fromCharCode(Number.parseInt(hex, 16));
    else if (code) text += String.fromCharCode(Number(code) & 0xffff);
    else if (symbol && /[\\{}]/.test(symbol)) text += symbol;
    else if (!brace && !/^[\\\r\n]/.test(whole)) text += whole;
  }
  return { text, end: to, open: to < bytes.length };
}
/** Letak isi setiap kelompok `{\*\kata …}`. "\\kata" adalah tulisan biasa, bukan perintah. */
function* rtfWords(bytes, word) {
  for (let at = bytes.indexOf(`\\${word}`); at >= 0; at = bytes.indexOf(`\\${word}`, at + 1)) {
    let slashes = 0;
    while (bytes[at - 1 - slashes] === 0x5c) slashes++;
    const from = at + word.length + 1;
    if (slashes % 2 === 0 && !/[a-z]/i.test(String.fromCharCode(bytes[from]))) yield from;
  }
}

/** Templat di server lain ({\*\template http://…}) dikosongkan; gambar dan isi yang diambil lewat kode bidang hanya bisa diberitahukan. */
function cleanRtf(bytes, filePath) {
  const home = homeOf(filePath);
  const pieces = [];
  const warnings = [];
  let copied = 0;
  let long = 0;
  for (const from of rtfWords(bytes, 'template')) {
    if (from < copied) continue;
    let group = rtfGroup(bytes, from);
    if (group.open) {
      // Dokumen biasa hanya punya satu templat dengan jalur pendek. Ribuan yang tidak ditutup membuat file ini dibaca sampai akhir ribuan kali.
      if (++long > 5) throw oddContent();
      group = rtfGroup(bytes, from, bytes.length);
    }
    if (!isAway(group.text, home)) continue;
    pieces.push(bytes.subarray(copied, from));
    copied = group.end;
  }
  if (pieces.length) warnings.push(LINKS_REMOVED);
  for (const from of rtfWords(bytes, 'fldinst')) {
    const { text, open } = rtfGroup(bytes, from);
    const field = /^\s*(?:INCLUDEPICTURE|INCLUDETEXT|IMPORT|LINK)\b(.*)/is.exec(text);
    const hidden = open && !(field ? field[1] : text).trim(); // alamatnya didorong jauh ke belakang oleh ribuan spasi
    // Alamatnya bisa didahului nama program ("LINK Excel.Sheet.12 …"), jadi setiap kata diperiksa.
    if (!hidden && !(field?.[1].match(/"[^"]*"|\S+/g) || []).some((word) => isAway(word.replace(/"/g, ''), home))) continue;
    warnings.push(LINKS_KEPT);
    break;
  }
  return { bytes: pieces.length ? Buffer.concat([...pieces, bytes.subarray(copied)]) : null, warnings };
}

/** Halaman web atau XML yang dinamai .doc atau .xls, seperti ekspor banyak aplikasi web. Isinya tidak diubah, hanya diberitahukan. */
const MARKUP_LINK = /(?:<(?!(?:\w+:)?(?:a|area|hlink|cell)\s)[a-z][^<>]*?\s(?:\w+:)?(?:src|href|background|data|target|val)\s*=|\burl\(|@import)\s*["']?([^"'<>()\s]+)/gi;
function inspectMarkup(bytes, filePath) {
  const start = bytes.subarray(0, LIMITS.list);
  const text = new TextDecoder(wideEncoding(bytes) || 'latin1').decode(start);
  const home = homeOf(filePath);
  const away = ([, address]) => isAway(address, home) && /^(?:https?:|ftp:|[^:]+)$/.test(serverOf(address));
  return { bytes: null, warnings: text.matchAll(MARKUP_LINK).some(away) ? [LINKS_KEPT] : [] };
}

// ============================================================================
// 4. PEMERIKSAAN SEBELUM DISERAHKAN KE OFFICE ATAU LIBREOFFICE
// ============================================================================
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const isBinaryOffice = (bytes) => bytes.subarray(0, 8).equals(CFB_MAGIC);
const utf16 = (s) => Buffer.from(s, 'utf16le');

/** Dokumen Office yang isinya terenkripsi password buka. File .doc/.xls lama hanya dikenali oleh Office sendiri. */
const isEncryptedOffice = (bytes, ext) =>
  isBinaryOffice(bytes) && (bytes.includes(utf16('EncryptedPackage')) || (ext === 'ppt' && bytes.includes(utf16('EncryptedSummary'))));

function readSource(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    reportError('office-source', err);
    if (err.code === 'ERR_FS_FILE_TOO_LARGE') throw new ConvertError('File ini lebih besar dari 2 GB, jadi tidak bisa diubah. Bagi dokumennya menjadi beberapa file.', 'TOO_LARGE');
    throw new ConvertError('File ini tidak bisa dibaca karena dikunci aplikasi lain atau Anda tidak punya izin.');
  }
}

/**
 * Dokumen yang akan dibuka Office atau LibreOffice. Jenisnya dilihat dari isinya, karena Office juga tidak percaya pada namanya.
 * → { filePath, encrypted, warnings }; `filePath` menunjuk salinan di `copyDir` bila ada tautan ke server lain yang dihapus.
 * Yang tidak diperiksa: tautan di dokumen .docx/.xlsx/.pptx berpassword, di file .doc/.xls/.ppt lama, dan di kode bidang Word.
 */
async function inspectSource({ filePath, copyDir }) {
  const bytes = readSource(filePath);
  const ext = extensionOf(filePath);
  const head = bytes.toString('latin1', 0, 64);
  const isRtf = /^\s*\{\\rt/.test(head);
  let found = { encrypted: isEncryptedOffice(bytes, ext), bytes: null, warnings: [] };
  // File pengganti ini tidak pernah ada: Office memperlakukannya seperti gambar atau templat yang sudah dipindahkan.
  if (/^PK[\x03\x05\x07]/.test(head)) found = await cleanPackage(bytes, filePath, pathToFileURL(path.join(copyDir, 'tautan-dihapus.png')).href);
  // ZIP bisa disembunyikan di belakang isi lain, dan LibreOffice tetap membukanya. RTF boleh memuat dokumen lain sebagai lampiran.
  else if (!isBinaryOffice(bytes) && !(isRtf && ['rtf', 'doc'].includes(ext)) && bytes.subarray(-65557).includes(ZIP_END, 0, 'latin1')) throw damagedPackage(`.${ext}`);
  else if (isRtf) found = cleanRtf(bytes, filePath);
  else if (/^(?:\xef\xbb\xbf|\xff\xfe|\xfe\xff)?[\s\0]*</.test(head)) found = inspectMarkup(bytes, filePath);
  const result = { filePath, encrypted: Boolean(found.encrypted), warnings: found.warnings };
  if (!found.bytes) return result;
  // Nama aslinya dipertahankan karena bisa tercetak di dokumennya, kecuali bila jalurnya menjadi terlalu panjang bagi Office.
  const name = path.basename(filePath);
  const copy = path.join(copyDir, copyDir.length + name.length < 240 ? name : `dokumen.${ext}`);
  fs.mkdirSync(copyDir, { recursive: true });
  fs.writeFileSync(copy, found.bytes);
  return { ...result, filePath: copy };
}

module.exports = { ConvertError, extensionOf, serverOf, homeOf, isAway, openPackage, isEncryptedOffice, readSource, inspectSource, LIMITS };
