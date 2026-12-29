// ============================================================================
// CATATAN GALAT — mengubah galat asli menjadi teks yang aman ditulis ke log.
//
// Pengguna hanya melihat kalimat umum; sebab sebenarnya ditulis lewat sini. Isi log itu nanti
// diteruskan orang ke pembuat aplikasi, jadi nama file, folder di bawah folder pengguna, password,
// isi dokumen, dan isi formulir tidak boleh ikut. Aturannya: yang meragukan dibuang.
//
// Di proses mesin tulisannya keluar lewat stderr dan diteruskan engine-client.js ke log;
// di proses utama app-log.js memasang penerimanya sendiri lewat setReportSink().
// ============================================================================
const os = require('node:os');
const path = require('node:path');

const MAX_MESSAGE = 1000; // pesan yang lebih panjang dipotong sebelum diolah; waktu membersihkannya naik jauh lebih cepat daripada panjangnya
const MAX_OUTPUT = 600; // sama, untuk satu baris keluaran proses mesin: yang ini dibersihkan di proses utama
const MAX_LINE = 300;
const MAX_FRAMES = 12;
const HIDDEN = '…';

// ==================== JALUR ====================
/** Jenis file ikut dicatat karena sering menjelaskan masalahnya. Ekstensi lain bisa saja bagian dari namanya. */
const DOCUMENTS = 'pdf|png|jpe?g|bmp|gif|tiff?|webp|hei[cf]|avif|do[ct][xm]?|xl[st][xmb]?|p[po][ts][xm]?|od[tsp]|rtf|csv|tsv|txt|md|html?|xml|x?fdf|p12|pfx|p7b|cer|crt|pem|zip';
const KNOWN_EXTENSION = new RegExp(`^\\.(?:${DOCUMENTS}|ttf|otf|ttc|icc|exe|dll|json|log|tmp|dat|sig|yml|lock|traineddata)$`);

/** Berkas milik aplikasi sendiri; hanya ini yang boleh disebut namanya. */
const APP_FILE = /(?:^|\/)((?:src\/(?:main|renderer)|node_modules)\/(?:[\w.@+-]+\/)*[\w.@+-]+\.(?:[cm]?js|json|wasm|node|html|css))$/;

const roots = () =>
  [
    [os.tmpdir(), 'Temp'],
    [process.env.LOCALAPPDATA, 'AppData'],
    [process.env.APPDATA, 'AppData'],
    [os.homedir(), 'folder pengguna'],
    [process.env.ProgramFiles, 'Program Files'],
    [process.env['ProgramFiles(x86)'], 'Program Files'],
    [process.env.SystemRoot, 'Windows'],
  ].filter(([dir]) => dir);

/** Jalur menjadi keterangan tempatnya saja, misalnya `<folder pengguna, .pdf>`. */
function describePath(value) {
  let file = String(value).trim().replace(/^\\\\[?.]\\(UNC\\)?/i, (_all, network) => (network ? '\\\\' : ''));
  if (/^file:/i.test(file)) {
    try {
      file = decodeURIComponent(file.replace(/^file:\/{2,3}/i, ''));
    } catch {
      return '<file>';
    }
  }
  file = path.win32.normalize(file);
  const own = file.replace(/\\/g, '/').match(APP_FILE);
  if (own) return own[1];
  const lower = file.toLowerCase();
  const root = roots().find(([dir]) => lower === dir.toLowerCase() || lower.startsWith(`${dir.toLowerCase()}\\`));
  const drive = /^[a-z]:/i.test(file) ? `drive ${file[0].toUpperCase()}` : 'file';
  const extension = path.win32.extname(file).toLowerCase();
  const about = [root?.[1] || (file.startsWith('\\\\') ? 'jaringan' : drive)];
  if (KNOWN_EXTENSION.test(extension)) about.push(extension);
  if (file.length >= 240) about.push('jalur sangat panjang'); // batas lama Windows 260 huruf sering menjadi sebabnya
  return `<${about.join(', ')}>`;
}

// ==================== PESAN ====================
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Nama akun dan nama komputer; dibuang dari mana pun asalnya. */
let accountNames = null;
function ownNames() {
  if (accountNames) return accountNames;
  accountNames = [];
  for (const read of [() => os.userInfo().username, () => path.basename(os.homedir()), () => os.hostname()]) {
    try {
      accountNames.push(read());
    } catch {
      // tidak semua akun punya nama
    }
  }
  return accountNames;
}

/** Satu baris dengan spasi tunggal dan huruf beraksen dalam satu bentuk, supaya kata dari permintaan dikenali di pesannya. */
const plain = (text) => text.normalize('NFC').replace(/[\s\p{Cc}]+/gu, ' ').trim();

const MAX_WORD = 400;
const START = 40; // awal teks panjang yang cukup untuk mengenalinya; pesan galat sering hanya memuat potongannya

function dropWords(text, words) {
  const list = [...new Set(words)].filter((word) => word?.length >= 3).sort((a, b) => b.length - a.length);
  if (!list.length) return text;
  const whole = list.filter((word) => word.length <= MAX_WORD).map(escaped);
  const starts = list.filter((word) => word.length > START).map((word) => `${escaped(word.slice(0, START))}.*`);
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...whole, ...starts].join('|')})(?![\\p{L}\\p{N}])`, 'giu'), HIDDEN);
}

/** Semua teks di sebuah permintaan: nama file, password, isian. Yang mana pun muncul di pesan galatnya akan dibuang. */
function wordsOf(request) {
  const words = new Set();
  let left = 2000;
  const add = (value) => words.add(plain(value).slice(0, MAX_WORD + 1));
  const visit = (value, depth) => {
    if (left-- <= 0 || depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const text = value.slice(0, 20000); // gambar dalam bentuk teks bisa berukuran puluhan MB
      add(text);
      if (/[\\/]/.test(text)) [path.win32.basename(text), path.win32.parse(text).name].forEach(add);
      for (const line of text.includes('\n') ? text.split('\n') : []) if (left-- > 0) add(line);
    } else if (typeof value === 'number') {
      if (Math.abs(value) >= 1000) words.add(String(value));
    } else if (typeof value === 'object' && !ArrayBuffer.isView(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (/[^\w$]/.test(key)) add(key); // bukan nama dari kode program, jadi nama kolom formulir
        visit(item, depth + 1);
      }
    }
  };
  try {
    visit(request, 0);
  } catch {
    // permintaan yang tidak bisa dibaca tidak menambah kata apa pun
  }
  return [...words];
}

// Nama file Windows tidak bisa memuat : " < > | * ?, jadi jalurnya pasti berakhir di sana. Tanda kutip tunggal bisa,
// jadi yang diapit kutip tunggal dicari lebih dulu sampai kutip yang memang penutup.
const QUOTED_PATH = /'((?:[a-z]:[\\/]|\\\\)[^:"<>|*\n]*?)'(?=\s*(?:->|[,).;]|$))/gi;
const DRIVE_PATH = /(?:\\\\[?.]\\)?(?<![a-z0-9])[a-z]:[\\/][^:"<>|*?\n]*/gi;
const NETWORK_PATH = /\\\\[^\\/\s:"<>|*?][^:"<>|*?\n]*/g;
const FILE_URL = /file:\/\/[^\s"'<>)]*/gi;
// Nama file bisa memuat spasi, jadi tanpa folder dan tanda kutip tidak jelas di mana ia dimulai. Karena itu dibuang sejak
// tanda baca terakhir yang tidak mungkin ada di dalamnya, walau kata biasa di depannya ikut hilang.
const NOT_IN_NAME = ':"<>|*?…';
const FOLDER_PART = new RegExp(`(?<![^${NOT_IN_NAME}])(\\s*)[^${NOT_IN_NAME}]*\\\\.*$`);
const BARE_FILE = new RegExp(`<[^<>]*>|(?<![^${NOT_IN_NAME}])(\\s*)[^${NOT_IN_NAME}]*[^\\s${NOT_IN_NAME}]\\.(${DOCUMENTS})(?![\\p{L}\\p{N}])`, 'giu');

// Koma atas di tengah kata (don't) bukan tanda kutip.
const QUOTE = /["“”„«»`‘’]|(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu;

/**
 * Isi tanda kutip hampir selalu nama file atau potongan dokumen. Dibuang dari kutip pertama sampai terakhir,
 * karena isinya sendiri bisa memuat tanda kutip.
 */
function dropQuoted(text) {
  const marks = [...text.matchAll(QUOTE)].map((m) => m.index);
  if (!marks.length) return text;
  if (marks.length > 1) return `${text.slice(0, marks[0])}${HIDDEN}${text.slice(marks.at(-1) + 1)}`;
  // Pasangannya terpotong, jadi tidak jelas sisi mana yang isinya.
  return `${text.slice(0, marks[0]).match(/^[^:]*:/)?.[0] || ''} ${HIDDEN}`.trim();
}

/** Satu pesan galat (boleh berbaris-baris) menjadi satu baris tanpa isi milik pengguna. */
function scrubMessage(value, words = []) {
  let text = String(value ?? '').slice(0, MAX_MESSAGE);
  // Berkas aplikasi yang hilang dari pemasangan. Daftar pemanggil di bawahnya tidak perlu, jejaknya sudah menunjukkan.
  const missing = text.match(/^Cannot find (?:module|package) '([^'\n]+)'/)?.[1];
  if (missing) return `Cannot find module ${/^(?:[a-z]:|\\|\/)/i.test(missing) ? describePath(missing) : missing.replace(/[^\w./@-]+/g, HIDDEN)}`;
  text = plain(text);
  // Nama properti dan argumen di pesan ini berasal dari kode program, dan paling berguna untuk mencari sebabnya.
  text = text.replace(/\((reading|setting) '([A-Za-z_$][\w$]{0,40})'\)/g, '($1 .$2)').replace(/The "([\w.]{1,40})" (argument|property)/, 'The .$1 $2');
  text = text.replace(/\bhttps?:\/\/([^\s/"'<>]+)[^\s"'<>]*/gi, (_all, host) => (/(^|\.)github(usercontent)?\.com$/i.test(host) ? `<${host.toLowerCase()}>` : '<alamat web>'));
  text = text.replace(QUOTED_PATH, (_all, file) => describePath(file)).replace(FILE_URL, describePath).replace(DRIVE_PATH, describePath).replace(NETWORK_PATH, describePath);
  text = dropWords(text, [...words, ...ownNames()]);
  text = text.replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '<email>');
  text = text.replace(/(regular expression: )\/.*\/[a-z]*/i, `$1${HIDDEN}`).replace(/(Cannot convert ).*( to a BigInt)/, `$1${HIDDEN}$2`);
  // Pesan pustaka yang menempelkan isi dokumen tanpa tanda kutip.
  text = text.replace(/((?:worksheet name|text was|cannot find entry|css syntax error|input|already exists):?\s).*$/i, `$1${HIDDEN}`).replace(/(\bFT_\w+\()[^,)]*/, `$1${HIDDEN}`);
  text = text.replace(/^(Command failed: ).*$/, `$1${HIDDEN}`); // seluruh baris perintah, termasuk nama filenya
  text = text.replace(/["'`](<[^<>]*>)["'`]/g, '$1');
  text = dropQuoted(text);
  text = text.replace(FOLDER_PART, `$1${HIDDEN}`); // sisa jalur yang tidak dikenali
  text = text.replace(BARE_FILE, (all, space, extension) => (extension ? `${space}<file .${extension.toLowerCase()}>` : all));
  // Kode galat Windows (0x80070005) sering hanya berisi angka, dan justru itu yang menjelaskan sebabnya.
  text = text.replace(/(?<![\p{L}\p{N}])0x[\da-f]{8}(?![\p{L}\p{N}])|\d[\d .\-/]{6,}\d/giu, (all) => (/^0x/i.test(all) ? all : '#')).replace(/(?<![\p{L}\p{N}])\d{5,}/gu, '#');
  text = text.replace(/[\p{L}\p{N}]*[^\p{ASCII}…\s]\S*/gu, HIDDEN);
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}${HIDDEN}` : text;
}

// ==================== JEJAK ====================
const FRAME = /^\s*at (async )?(?:([\w$.<>#[\] ]{1,120}) \()?((?:file:\/\/\/|[a-z]:[\\/]|\\\\|(?:src|node_modules)\/|wasm:|node:|native$|<anonymous>|index \d).*?)(\)?)$/i;

/** Satu baris jejak: nama fungsinya dari kode program, alamatnya dipendekkan. null bila bukan baris jejak yang dikenal. */
function scrubFrame(line) {
  const found = line.match(FRAME);
  if (!found || Boolean(found[2]) !== Boolean(found[4])) return null;
  const [, isAsync = '', rawName = '', where] = found;
  const name = rawName.replace(/ \[as [^\]]*\]/, '');
  const position = where.match(/(?::\d+){1,2}$/)?.[0] || '';
  const file = where.slice(0, where.length - position.length);
  let place;
  if (/^wasm:/i.test(file)) place = where.replace(/^wasm:\/\/wasm\/[^:]*:/, 'wasm:');
  else if (/^(?:file:|[a-z]:|\\\\)/i.test(file)) {
    place = describePath(file);
    // Di luar berkas aplikasi (misalnya skrip uji) cukup nama berkas programnya.
    if (place.startsWith('<')) place = /[\\/]([\w.-]+\.[cm]?js)$/.exec(file)?.[1] || place;
    place += position;
  } else place = where;
  if (!/^[\w./@+<>:,[\]() -]*$/.test(place)) return null;
  return `    at ${isAsync}${name ? `${name} (${place})` : place}`;
}

/** Baris jejak ada di ujung `stack`; pesan yang berbaris-baris di atasnya tidak boleh ikut terbawa. */
function framesOf(stack) {
  const lines = String(stack || '').slice(-20000).split(/\r?\n/);
  let from = lines.length;
  while (from > 0 && (/^\s*at /.test(lines[from - 1]) || !lines[from - 1].trim())) from--;
  return lines.slice(from).map(scrubFrame).filter(Boolean).slice(0, MAX_FRAMES);
}

// ==================== GALAT ====================
const read = (get) => {
  try {
    return get() ?? '';
  } catch {
    return '';
  }
};

/** Nama kelas, kode, dan panggilan sistem hanya berupa satu kata; selain itu bukan dari program. */
const word = (value) => (/^[\w.$-]{1,60}$/.test(String(value)) ? String(value) : '');

/**
 * Galat menjadi teks untuk log: satu baris pesan, lalu jejaknya.
 * @param request permintaan yang sedang dikerjakan; semua teks di dalamnya dibuang dari pesannya
 */
function describeError(err, request = null, depth = 0) {
  if (err === null || typeof err !== 'object') return scrubMessage(err, wordsOf(request)) || 'galat tanpa keterangan';
  const name = word(read(() => err.name)) || 'Error';
  const detail = [read(() => err.code), read(() => err.syscall)].map(word).filter(Boolean);
  let message = String(read(() => err.message));
  // Galat file menyebut jalurnya sendiri, jadi bisa diganti dengan tepat walau namanya memuat tanda kutip.
  for (const file of [read(() => err.path), read(() => err.dest)]) if (typeof file === 'string' && file.length > 2) message = message.split(file).join(describePath(file));
  const lines = [`${name}${detail.length ? ` (${detail.join(', ')})` : ''}: ${scrubMessage(message, wordsOf(request)) || 'tanpa pesan'}`, ...framesOf(read(() => err.stack))];
  const cause = read(() => err.cause || err.errors?.[0]);
  if (cause && cause !== err && depth < 2) lines.push(`  Sebab: ${describeError(cause, request, depth + 1)}`);
  return lines.join('\n');
}

/**
 * Baris yang keluar dari proses mesin: dari describeError(), atau dari pustaka yang menulis sendiri.
 * Aman dipakai lagi pada baris yang sudah bersih.
 */
function scrubLine(output) {
  const line = output.slice(0, MAX_OUTPUT);
  if (/^\s*at /.test(line)) return scrubFrame(line) || '';
  // Pembaca XML menempelkan isi dokumennya setelah tanda ini.
  const kind = line.match(/^\s*(\[xmldom [\w ]+\])/);
  return kind ? kind[1] : `${line.match(/^ {0,4}/)[0]}${scrubMessage(line)}`.trimEnd();
}

// ==================== PEMBATAS ====================
/**
 * Galat yang berulang di setiap halaman tidak boleh memperlambat pekerjaan atau memenuhi log.
 * `allow(key)` mengembalikan false bila jatahnya habis; `skipped()` memberi jumlah yang dilewati sejak terakhir ditanya.
 */
function createLimiter({ perKey = 3, total = 60, windowMs = 60000, now = Date.now } = {}) {
  let startedAt = -Infinity;
  let used = 0;
  let missed = 0;
  const seen = new Map();
  return {
    allow(key) {
      if (now() - startedAt >= windowMs) {
        startedAt = now();
        used = 0;
        seen.clear();
      }
      const count = (seen.get(key) || 0) + 1;
      if (count > perKey || used >= total) {
        missed++;
        return false;
      }
      seen.set(key, count);
      used++;
      return true;
    },
    skipped() {
      const count = missed;
      missed = 0;
      return count;
    },
  };
}

// ==================== PENERIMA ====================
const limiter = createLimiter();
function toStderr(source, text) {
  if (!limiter.allow(`${source}|${text.split('\n', 1)[0]}`)) return;
  const missed = limiter.skipped();
  process.stderr.write(`[${source}] ${text}\n${missed ? `  (${missed} galat berulang sebelumnya tidak dicatat)\n` : ''}`);
}

let sink = toStderr;
/** @param next (source, text) => void; null = kembali ke stderr */
const setReportSink = (next) => {
  sink = next || toStderr;
};

let running = null;
/** @param requests Map berisi permintaan yang sedang dikerjakan proses mesin ini; baru dibaca bila ada galat */
const watchRequests = (requests) => {
  running = requests;
};

const flood = createLimiter({ perKey: 200, total: 1000 }); // membersihkan pesannya pun butuh waktu bila galatnya tidak ada habisnya
/** Catat galat asli yang disembunyikan di balik kalimat umum. Tidak pernah melempar. */
function reportError(source, err, request = null) {
  if (!flood.allow(source)) return;
  try {
    sink(source, describeError(err, [request, running && [...running.values()]]));
  } catch {
    // mencatat galat tidak boleh menambah galat
  }
}

module.exports = { reportError, setReportSink, watchRequests, describeError, describePath, scrubMessage, scrubLine, createLimiter };
