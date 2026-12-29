// ============================================================================
// COLLECT VALUES — aturan "Kumpulkan Data ke Excel": menemukan sebuah nilai di halaman, dan mengubahnya menjadi
// angka atau tanggal. Tidak membuka PDF; masukannya kata-kata halaman beserta letaknya.
//
// Nilai yang salah lebih buruk daripada sel kosong. Karena itu tidak ada yang ditebak: teksnya disalin apa adanya,
// dan setiap keraguan (beberapa calon, bentuk angka yang bisa berarti dua hal, kotak yang bergeser) menjadi alasan
// di hasilnya.
// ============================================================================
const { foldAccents } = require('./pdf-text-layer');

// ============================================================================
// 1. ANGKA & TANGGAL
// ============================================================================
const MONTHS = new Map(
  Object.entries({
    1: 'januari jan january',
    2: 'februari pebruari feb peb february',
    3: 'maret mar march',
    4: 'april apr',
    5: 'mei may',
    6: 'juni jun june',
    7: 'juli jul july',
    8: 'agustus agust agu ags agt august aug',
    9: 'september sept sep',
    10: 'oktober okt october oct',
    11: 'november nopember nov nop',
    12: 'desember des december dec',
  }).flatMap(([month, names]) => names.split(' ').map((name) => [name, Number(month)]))
);

const CURRENCY = /^(?:(rp|idr)\.?|(us\$|usd|\$|sgd|s\$|eur|€|gbp|£|jpy|¥|myr|rm|aud|cny|sar))\s*/i;
const CURRENCY_END = /\s*(?:(rp|idr|rupiah)|(usd|sgd|eur|€|gbp|jpy|myr|aud|cny|sar))\.?$/i;
/** Kata mata uang saja, tanpa angkanya; di formulir letaknya sering di kolom sendiri. */
const isCurrencyOnly = (text) => Boolean(text.trim()) && (!text.trim().replace(CURRENCY, '') || !text.trim().replace(CURRENCY_END, ''));

const SIGNS = /[-\u2212\u2013\u2014+()\s]/g;
/** Tanda minus atau kurung yang berdiri sendiri. */
const isSign = (text) => /^[-\u2212\u2013\u2014+()]{1,2}$/.test(text.trim()) && !/^[-\u2013\u2014]{2}$/.test(text.trim());
/** Yang boleh berdiri di antara label dan angkanya: "Rp", "-", "-Rp", "(Rp". */
const isLead = (text) => isSign(text) || isCurrencyOnly(text.replace(SIGNS, ''));
/** "-Rp" dan "(Rp" mengubah arti angkanya; "(Rp)" hanya satuan. */
const hasSign = (text) => isLead(text) && /[-\u2212\u2013\u2014+(]/.test(text) && !/^\(.*\)$/.test(text);

const AMERICAN = 'Bentuk angkanya memakai cara Amerika atau bisa berarti dua hal';
const no = (reason) => ({ certain: false, close: false, reason });
const doubt = (reason) => ({ certain: false, close: true, reason });

/** "(satu juta rupiah)" hanya mengulang angkanya; "(dalam ribuan)" dan "(minus)" mengubah artinya. */
const SPELLED = /\s*\(\s*(?:(?:terbilang|nol|satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|sebelas|seratus|seribu|sejuta|belas|puluh|ratus|ribu|juta|miliar|milyar|triliun|koma|rupiah|sen)[\s,.:-]*)+\)$/i;
const SCALED = /\b(?:dalam\s+(?:ribuan|jutaan|miliaran|ribu|juta)|ribuan|jutaan|miliaran)\b/i;

/**
 * Angka dengan cara tulis Indonesia: titik memisahkan ribuan, koma memisahkan desimal.
 * @param american  dokumennya jelas memakai cara Amerika, jadi "1.250" pun tidak pasti
 * @returns {{ certain:true, number, numFmt } | { certain:false, close:boolean, reason }}  close = mirip angka
 */
function parseNumber(source, { american = false } = {}) {
  let text = source.replace(/[\s\u00a0\u202f]+/g, ' ').trim();
  if (SCALED.test(text)) return doubt('Nilainya ditulis dalam ribuan atau jutaan');
  text = text.replace(SPELLED, '');

  let sign = '';
  let currency = '';
  const takeSign = () => {
    const m = /^([-\u2212\u2013+])\s*(?=[\d\p{L}$€£¥])/u.exec(text);
    if (m && !sign) {
      sign = m[1] === '+' ? '+' : '-';
      text = text.slice(m[0].length);
    }
  };
  takeSign();
  const head = CURRENCY.exec(text);
  if (head && /^[-\u2212\u2013+\d(]/.test(text.slice(head[0].length))) {
    currency = head[1] ? 'Rp' : head[2].toUpperCase();
    text = text.slice(head[0].length);
    takeSign();
  }
  const tail = CURRENCY_END.exec(text);
  if (tail && /\d/.test(text.slice(0, tail.index))) {
    const found = tail[1] ? 'Rp' : tail[2].toUpperCase();
    if (currency && currency !== found) return doubt('Ada dua mata uang di nilai ini');
    currency = found;
    text = text.slice(0, tail.index);
  }
  text = text.replace(/[,.]\s?[-\u2013\u2014]{1,2}$/, '').trim(); // "Rp 1.250.000,-"
  let percent = false;
  if (/\d\s*%$/.test(text)) {
    percent = true;
    text = text.replace(/\s*%$/, '');
  }

  if (!/\d/.test(text)) return no('Bukan angka');
  if (/^\(.*\)$/.test(text)) return doubt('Angka dalam kurung bisa berarti minus');
  if (!/^[\d.,\s'’]+$/.test(text)) return /\p{L}/u.test(text) || (text.match(/\d+/g) || []).length > 3 ? no('Bukan angka saja') : doubt('Bukan angka yang dikenali');
  if (/\s/.test(text)) return doubt('Ada spasi di tengah angkanya');

  const m = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/.exec(text);
  if (!m) return doubt(AMERICAN);
  const [, whole, decimals = ''] = m;
  const grouped = whole.includes('.');
  const digits = whole.replace(/\./g, '');
  if (digits.length > 1 && digits.startsWith('0')) return doubt('Angkanya diawali nol, jadi disimpan sebagai teks');
  if (digits.length + decimals.length > 15) return doubt('Angkanya lebih panjang daripada yang bisa dihitung Excel dengan tepat, jadi disimpan sebagai teks');
  // "1,250" bisa berarti seribu dua ratus lima puluh; "0,750" dan "1.250,500" tidak.
  if (decimals.length === 3 && !grouped && digits !== '0') return doubt(AMERICAN);
  if (american && (grouped || decimals)) return doubt('Dokumen ini memakai cara tulis angka Amerika');

  const number = Number(`${sign === '-' ? '-' : ''}${digits}${decimals ? `.${decimals}` : ''}${percent ? 'e-2' : ''}`);
  const places = decimals ? `.${'0'.repeat(decimals.length)}` : '';
  const shape = percent ? `0${places}%` : `${grouped || digits.length < 4 ? '#,##0' : '0'}${places}`;
  return { certain: true, number, numFmt: currency ? `"${currency} "${shape}` : shape };
}

const realDate = (y, m, d) => {
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
};

const MONTH_NAME = [...MONTHS.keys()].sort((a, b) => b.length - a.length).join('|');
const DATE_FORMS = [
  [new RegExp(`(?<!\\d[.,/-]?|\\p{L}[/-])(\\d{1,2})[\\s.\\-/]*(${MONTH_NAME})(?![\\p{L}])\\.?[\\s,.\\-/]*(\\d{4}|\\d{2}|'\\d{2})(?!\\d)`, 'giu'), (m) => [m[3], MONTHS.get(m[2].toLowerCase()), m[1]]],
  [new RegExp(`(?<![\\p{L}])(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,\\s*(\\d{4})(?!\\d)`, 'giu'), (m) => [m[3], MONTHS.get(m[1].toLowerCase()), m[2]]],
  [/(?<!\d[.,/-]?|\p{L}[/-]?)(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?![\d/-]|[.,]\d)/gu, (m) => [m[1], m[3], m[4]]],
  [/(?<!\d[.,/-]?|\p{L}[/-]?)(\d{1,2})\s?([-/.])\s?(\d{1,2})\s?\2\s?(\d{4}|\d{2})(?![\d/-]|[.,]\d)/gu, (m) => [m[4], m[3], m[1], true]],
];

/**
 * Tanggal dengan cara tulis Indonesia: hari sebelum bulan. Tulisan lain di sekitarnya boleh ada ("Jakarta, 22 Desember 2026"),
 * asal tidak ada angka lain selain jam.
 * @returns {{ certain:true, date:'YYYY-MM-DD', numFmt } | { certain:false, close:boolean, reason }}
 */
function parseDate(source, { americanDates = false } = {}) {
  let text = foldAccents(source).replace(/[\s\u00a0\u202f]+/g, ' ').trim();
  const found = [];
  for (const [form, read] of DATE_FORMS) {
    text = text.replace(form, (...args) => {
      found.push(read(args));
      return ' ';
    });
  }
  if (!found.length) return no('Bukan tanggal yang dikenali');
  if (found.length > 1) return doubt('Ada lebih dari satu tanggal');
  if (/\d/.test(text.replace(/\b\d{1,2}[:.]\d{2}([:.]\d{2})?\b/, ''))) return doubt('Ada angka lain di samping tanggalnya');
  const [year, month, day, numeric = false] = found[0];
  if (String(year).length < 4) return doubt('Tahunnya hanya ditulis dua angka');
  const [y, m, d] = [Number(year), Number(month), Number(day)];
  if (numeric && m > 12 && d <= 12) return doubt('Bulannya ditulis di depan, seperti cara Amerika');
  if (!realDate(y, m, d)) return doubt('Tanggal seperti itu tidak ada');
  // Excel mengira 1900 tahun kabisat, jadi tanggal sebelum 1 Maret 1900 tampil sehari lebih lambat atau tidak bisa ditulis.
  if (y < 1900 || (y === 1900 && m < 3)) return doubt('Tanggalnya terlalu lama untuk Excel, jadi disimpan sebagai teks');
  if (numeric && americanDates && d <= 12) return doubt('Dokumen ini menulis bulan di depan, seperti cara Amerika');
  return { certain: true, date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, numFmt: 'dd/mm/yyyy' };
}

/** Tanda bahwa sebuah dokumen memakai cara tulis Amerika; dilihat dari teks semua halamannya, bukan dari nilainya sendiri. */
function notationOf(texts) {
  const count = (pattern) => texts.reduce((sum, text) => sum + (text.match(pattern) || []).length, 0);
  const american = count(/(?<![\d.,])\d{1,3}(?:,\d{3})+\.\d{1,2}(?![\d.,]*\d)|(?<![\d.,])\d{1,3}(?:,\d{3}){2,}(?![\d.,]*\d)/g);
  const indonesian = count(/(?<![\d.,])\d{1,3}(?:\.\d{3})+,\d{1,2}(?![\d.,]*\d)|(?<![\d.,])\d{1,3}(?:\.\d{3}){2,}(?![\d.,]*\d)/g);
  const monthFirst = count(/(?<![\d/])(?:0?[1-9]|1[0-2])\/(?:1[3-9]|2\d|3[01])\/\d{4}(?!\d)/g) + count(DATE_FORMS[1][0]); // "April 3, 2026"
  const dayFirst = count(/(?<![\d/])(?:1[3-9]|2\d|3[01])\/(?:0?[1-9]|1[0-2])\/\d{4}(?!\d)/g);
  return { american: american > 0 && american >= indonesian, americanDates: monthFirst > 0 && monthFirst >= dayFirst };
}

/** Ubah teks sebuah nilai sesuai jenis kolomnya. Kolom teks tidak pernah diubah. */
function convert(text, kind, notation = {}) {
  if (kind === 'number') return parseNumber(text, notation);
  if (kind === 'date') return parseDate(text, notation);
  return { certain: true };
}

/** Jenis kolom yang paling masuk akal untuk contoh ini. Nomor surat, NIK, dan rekening tetap teks. */
function kindOf(text) {
  if (parseDate(text).certain) return 'date';
  const n = parseNumber(text);
  return n.certain && (/^"/.test(n.numFmt) || /%$/.test(n.numFmt) || /[.,]/.test(text)) ? 'number' : 'text';
}

// ============================================================================
// 2. HALAMAN: KATA → BARIS → SEL
// ============================================================================
const keyOf = (text) => foldAccents(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const overlap = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

/** Bagian `from`..`to` (0..1 sepanjang arah baca) dari kotak sebuah kata di halaman yang tampil. */
function sliceRect({ x, y, w, h }, turn, from, to) {
  if (turn === 90) return { x, y: y + h * from, w, h: h * (to - from) };
  if (turn === -90) return { x, y: y + h * (1 - to), w, h: h * (to - from) };
  if (turn === 180) return { x: x + w * (1 - to), y, w: w * (to - from), h };
  return { x: x + w * from, y, w: w * (to - from), h };
}

/** Kotak 0..1 di halaman yang tampil → [x0, y0, x1, y1] dalam pt pada halaman yang tulisannya sudah tegak. */
function uprightBox({ x, y, w, h }, turn, W, H) {
  const [x0, y0, x1, y1] = [x * W, y * H, (x + w) * W, (y + h) * H];
  if (turn === 90) return [y0, W - x1, y1, W - x0];
  if (turn === -90) return [H - y1, x0, H - y0, x1];
  if (turn === 180) return [W - x1, H - y1, W - x0, H - y0];
  return [x0, y0, x1, y1];
}

/** Kebalikan uprightBox(). */
function displayBox([x0, y0, x1, y1], turn, W, H) {
  let r = [x0, y0, x1, y1];
  if (turn === 90) r = [W - y1, x0, W - y0, x1];
  else if (turn === -90) r = [y0, H - x1, y1, H - x0];
  else if (turn === 180) r = [W - x1, H - y1, W - x0, H - y0];
  return { x: r[0] / W, y: r[1] / H, w: (r[2] - r[0]) / W, h: (r[3] - r[1]) / H };
}

const TURNS = [0, 90, 180, -90];
const turnOf = (angle) => {
  const a = ((((angle + 180) % 360) + 360) % 360) - 180;
  return TURNS.find((t) => Math.abs(a - t) <= 8 || Math.abs(Math.abs(a - t) - 360) <= 8) ?? null;
};

/** "Nomor:INV-01" ditulis tanpa spasi; labelnya dipisah dari nilainya. Jam "10:30" dan alamat web dibiarkan. */
const GLUED = /^(\p{L}[\p{L}\p{N}.,()/&-]*:)(?!\/\/)(.+)$/u;

/**
 * @param lines  baris dari linesOf(); kata hasil OCR membawa `confidence`, kata lapisan teks di atas gambar `pictured`
 * @param width, height  ukuran halaman yang tampil, dalam pt
 * @returns {{ pageIndex, turn, width, height, shown:[w,h], rows, cells, text }}  ukuran dan letak setelah halamannya ditegakkan
 */
function readPage({ lines, width, height, pageIndex = 0 }) {
  const weight = new Map();
  for (const line of lines) {
    const turn = turnOf(line.a);
    if (turn !== null) weight.set(turn, (weight.get(turn) || 0) + line.words.reduce((sum, w) => sum + w.t.length, 0));
  }
  const turn = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;

  const words = [];
  for (const line of lines.filter((l) => turnOf(l.a) === turn)) {
    const made = [];
    for (const w of line.words) {
      const glued = GLUED.exec(w.t);
      const at = glued ? (w.c?.[glued[1].length] ?? glued[1].length / w.t.length) : 1;
      const parts = glued ? [[glued[1], 0, at, false], [glued[2], at, 1, true]] : [[w.t, 0, 1, false]];
      for (const [t, from, to, stuck] of parts) {
        const rect = sliceRect(w, turn, from, to);
        const [x0, y0, x1, y1] = uprightBox(rect, turn, width, height);
        made.push({ t, key: keyOf(t), rect, stuck, x0, y0, x1, y1, size: w.s || y1 - y0, confidence: w.confidence ?? null, pictured: Boolean(w.pictured) });
      }
    }
    // Kotak kata hasil OCR setinggi tintanya: "-" jauh lebih pendek daripada "Hg". Tinggi barisnya yang dipakai.
    const tall = made.filter((w) => w.confidence !== null && w.key.length > 1);
    if (tall.length) {
      const height2 = middle(tall.map((w) => w.y1 - w.y0));
      for (const w of made) {
        if (w.y1 - w.y0 >= height2 * 0.8) continue;
        const near = tall.reduce((a, b) => (Math.abs(b.x0 - w.x0) < Math.abs(a.x0 - w.x0) ? b : a));
        [w.y0, w.y1] = [near.y0, near.y1];
      }
      for (const w of made) w.size = height2 * 1.25;
    }
    words.push(...made);
  }
  straighten(words);

  const rows = rowsOf(withoutDoubles(words));
  const cells = rows.flatMap((row) => row.cells);
  const [W, H] = turn === 90 || turn === -90 ? [height, width] : [width, height];
  return { pageIndex, turn, width: W, height: H, shown: [width, height], rows, cells, text: rows.map((r) => r.cells.map((c) => textOf(c.words)).join(' ')).join('\n') };
}

/** Halaman yang dipindai miring sedikit: naik-turun barisnya dihitung dari kata bertetangga, lalu diluruskan. */
function straighten(words) {
  const slopes = [];
  for (let i = 1; i < words.length; i++) {
    const [a, b] = [words[i - 1], words[i]];
    const run = b.x0 - a.x0;
    if (run > a.size * 1.5 && Math.abs(b.y1 - a.y1) < a.size * 0.5) slopes.push(((b.y0 + b.y1 - a.y0 - a.y1) / 2) / run);
  }
  if (slopes.length < 4) return;
  const slope = middle(slopes);
  if (Math.abs(slope) < 0.002 || Math.abs(slope) > 0.15) return;
  for (const w of words) {
    const shift = slope * ((w.x0 + w.x1) / 2);
    w.y0 -= shift;
    w.y1 -= shift;
  }
}

/** Huruf tebal tiruan digambar dua kali dengan geseran kecil. */
function withoutDoubles(words) {
  const seen = new Map();
  return words.filter((w) => {
    const same = seen.get(w.t) || [];
    if (same.some((o) => Math.abs(o.x0 - w.x0) < w.size * 0.25 && Math.abs(o.y0 - w.y0) < w.size * 0.25)) return false;
    seen.set(w.t, [...same, w]);
    return true;
  });
}

function rowsOf(words) {
  const rows = [];
  for (const w of [...words].sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1 || a.x0 - b.x0)) {
    const tall = w.y1 - w.y0;
    let best = null;
    for (const row of rows.slice(-4)) {
      const h = row.y1 - row.y0;
      // Judul besar tidak menarik dua baris kecil di sebelahnya menjadi satu baris.
      if (Math.min(h, tall) < Math.max(h, tall) * 0.45) continue;
      const share = overlap(row.y0, row.y1, w.y0, w.y1) / Math.min(h, tall);
      if (share > 0.5 && share > (best?.share ?? 0)) best = { row, share };
    }
    if (best) {
      const { row } = best;
      const n = row.words.push(w);
      row.y0 += (w.y0 - row.y0) / n;
      row.y1 += (w.y1 - row.y1) / n;
    } else rows.push({ y0: w.y0, y1: w.y1, words: [w] });
  }
  rows.sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1);
  for (const row of rows) {
    row.words.sort((a, b) => a.x0 - b.x0);
    row.cells = [];
    for (const w of row.words) {
      const cell = row.cells.at(-1);
      const last = cell?.words.at(-1);
      if (last && w.x0 - last.x1 <= Math.max(last.size, w.size) * 1.1) {
        cell.words.push(w);
        cell.x1 = Math.max(cell.x1, w.x1);
      } else row.cells.push({ row, words: [w], x0: w.x0, x1: w.x1, y0: row.y0, y1: row.y1, size: w.size });
      w.row = row;
    }
  }
  return rows;
}

function textOf(words) {
  return words.reduce((text, w, i) => text + (i && !w.stuck ? ' ' : '') + w.t, '');
}

// ============================================================================
// 3. CALON NILAI
// ============================================================================
const isSeparator = (t) => /^[:=]$/.test(t);
/** Titik-titik dan garis bawah pengisi formulir kosong bukan nilai. */
const isFiller = (t) => /^[._\-\u2013\u2014\u2026\u00b7]{2,}$|^[._\u2026\u00b7]$/.test(t);
const hasDigit = (t) => /\d/.test(t);
const endsLabel = (w) => isSeparator(w.t) || (/:$/.test(w.t) && w.t.length > 1);
const quote = (source) => {
  const text = source.replace(/\s+/g, ' ');
  return `"${text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text}"`;
};

const union = (words) => {
  const [x0, y0] = [Math.min(...words.map((w) => w.rect.x)), Math.min(...words.map((w) => w.rect.y))];
  const [x1, y1] = [Math.max(...words.map((w) => w.rect.x + w.rect.w)), Math.max(...words.map((w) => w.rect.y + w.rect.h))];
  return { xNorm: x0, yNorm: y0, wNorm: x1 - x0, hNorm: y1 - y0 };
};

/**
 * Kata-kata nilai tanpa pengisi, dan tanpa label berikutnya yang tertulis di baris yang sama ("INV-1 Tanggal: 3 Mei").
 * `note` terisi bila batasnya tidak pasti; `onlyText` = keraguannya hanya berarti untuk kolom teks.
 */
function trimValue(words) {
  const list = words.filter((w) => !isFiller(w.t));
  const next = list.findIndex((w, i) => i > 0 && endsLabel(w) && !hasDigit(w.t));
  if (next < 0) return { words: list, note: '', onlyText: false };
  const nearest = isSeparator(list[next].t) ? next - 1 : next;
  let from = nearest;
  while (from > 0 && !hasDigit(list[from - 1].t)) from--;
  // Label berikutnya bisa satu kata atau lebih, jadi batasnya dengan kata-kata tanpa angka tidak bisa dipastikan.
  const note = from === nearest && from > 0 ? '' : 'Di baris yang sama ada label lain, jadi akhir nilainya tidak pasti';
  return { words: list.slice(0, from || nearest), note, onlyText: from > 0 };
}

/** Sel di kanan sebuah tulisan, pada baris yang paling sejajar dengannya. */
function cellsRightOf(page, box) {
  const beside = page.cells.filter((c) => c.x0 >= box.x1 - box.size * 0.2 && overlap(c.y0, c.y1, box.y0, box.y1) > 0.5 * Math.min(c.y1 - c.y0, box.y1 - box.y0));
  const center = (o) => (o.y0 + o.y1) / 2;
  const row = [...new Set(beside.map((c) => c.row))].sort((a, b) => Math.abs(center(a) - center(box)) - Math.abs(center(b) - center(box)))[0];
  return beside.filter((c) => c.row === row).sort((a, b) => a.x0 - b.x0);
}

const startsWithSeparator = (cell) => /^[:=]/.test(cell?.words[0].t ?? '') && (isSeparator(cell.words[0].t) || cell.words[0].t.startsWith(':'));
/** Sel yang memuat label lain ("Tanggal: 3 Mei"), bukan nilai yang didahului titik dua (": 3 Mei"). */
const isLabelCell = (cell) => cell.words.some((w, i) => endsLabel(w) && !hasDigit(w.t) && !(i === 0 && isSeparator(w.t)));
/** Apakah tulisan ini benar-benar dipakai sebagai label: diikuti titik dua, menempel atau di kolom sebelahnya. */
const hasSeparator = (page, place) => place.closed || startsWithSeparator(place.after.length ? { words: place.after } : cellsRightOf(page, place)[0]);

/** Buang titik dua di depan nilai. */
function afterSeparator(words) {
  const [first, ...rest] = words;
  if (!first) return { words, separator: false };
  if (isSeparator(first.t)) return { words: rest, separator: true };
  if (first.t.length > 1 && first.t.startsWith(':')) return { words: [{ ...first, t: first.t.slice(1), key: first.key }, ...rest], separator: true };
  return { words, separator: false };
}

/** Kata-kata yang membawa alasan mengapa belum tentu nilai labelnya. */
const doubted = (words, doubt) => (doubt ? words.map((w) => ({ ...w, doubt })) : words);

/**
 * Tanda minus dan kurung sering berdiri jauh dari angkanya ("-Rp        250.000" dari Excel). Yang menempel pada mata uangnya
 * disertakan. Yang berdiri sendiri bisa juga isi kolom lain, jadi angkanya hanya ditandai.
 */
function signed(words) {
  const [first, last] = [words[0], words.at(-1)];
  const list = first.row.words;
  const lead = [];
  for (let i = list.findIndex((w) => w.x0 === first.x0 && w.t === first.t) - 1; i >= 0 && isLead(list[i].t); i--) lead.unshift(list[i]);
  const next = list.find((w) => w.x0 >= last.x1 - last.size * 0.1 && w.x0 !== last.x0);
  const closed = next && isSign(next.t) && next.x0 - last.x1 < last.size * 2.2;
  if (!closed && !lead.some((w) => hasSign(w.t))) return { words, note: '' };
  if (closed || lead.some((w) => isSign(w.t))) return { words, note: 'Di dekat angkanya ada tanda minus atau kurung yang terpisah' };
  return { words: [...lead, ...words], note: '' };
}

/** Angka yang terpotong di tengah oleh lebar kolomnya: "12.500" lalu ".000,00" di baris bawahnya. */
function cutOff(page, words) {
  const [first, last] = [words[0], words.at(-1)];
  const tall = last.y1 - last.y0;
  return page.cells.some((c) => /^[.,]\d/.test(c.words[0].t) && c.y0 > last.y0 + tall * 0.5 && c.y0 - last.y1 < tall * 0.8 && overlap(c.x0, c.x1, first.x0 - first.size, last.x1 + last.size) > 0);
}
const CUT_OFF = 'Angkanya tampak berlanjut di baris bawahnya';

/**
 * Sel di bawah label, dari atas ke bawah. Setiap sel dimiliki kepala kolom yang terdekat, karena angka rata kanan
 * sering tidak tepat di bawah kepala kolomnya.
 * Bila baris tepat di bawah labelnya kosong di kolom ini, yang ditemukan sesudahnya mungkin tulisan lain di bawah tabelnya.
 * @param tableOnly  berhenti di baris jumlah ("PPN  19.250"), yang selnya jauh lebih sedikit daripada baris isi tabelnya
 */
function cellsBelow(page, label, tableOnly = false) {
  const heads = [{ x0: label.x0, x1: label.x1, own: true }, ...label.cell.row.cells.filter((c) => c !== label.cell)];
  const gap = (c, head) => Math.max(0, -overlap(c.x0, c.x1, head.x0, head.x1));
  const found = [];
  let from = label;
  let full = 0;
  let blank = false;
  for (const row of page.rows.slice(page.rows.indexOf(label.cell.row) + 1)) {
    const height = Math.max(label.y1 - label.y0, from.y1 - from.y0);
    if (row.y0 < from.y1 - height * 0.35) continue;
    if (row.y0 - from.y1 > height * 1.9) break;
    const mine = row.cells.filter((c) => {
      const nearest = heads.map((head) => ({ head, away: gap(c, head), shared: overlap(c.x0, c.x1, head.x0, head.x1) })).sort((a, b) => a.away - b.away || b.shared - a.shared)[0];
      return nearest.head.own && nearest.away <= label.size * (heads.length > 1 ? 5 : 1.5);
    });
    if (!mine.length) {
      blank ||= !found.length;
      continue;
    }
    if (mine.some(isLabelCell) || mine.some(startsWithSeparator)) break;
    full ||= row.cells.length;
    if (tableOnly && full > 2 && row.cells.length <= full / 2) break;
    const solid = mine.filter((c) => !isLead(textOf(c.words))); // "-Rp" di tepi kiri kolom ikut angkanya, lihat signed()
    found.push((solid.length ? solid : mine).sort((a, b) => gap(a, label) - gap(b, label))[0]);
    from = row;
  }
  return found.map((c) => (blank ? doubted(c.words, 'Tepat di bawah labelnya kosong, jadi ini mungkin bukan nilainya') : c.words));
}

/**
 * Baris-baris sesudah sebuah nilai yang tampak sebagai lanjutannya: rata dengan awal nilainya sementara kolom labelnya
 * kosong, atau kembali ke tepi kiri dengan huruf kecil atau karena baris di atasnya sudah penuh.
 * @param start  kata pertama nilainya; left = tepi kiri labelnya
 */
function linesBelow(page, row, start, left, most) {
  const found = [];
  const margin = Math.max(...page.cells.map((c) => c.x1));
  for (const next of page.rows.slice(page.rows.indexOf(row) + 1)) {
    if (found.length === most || next.y0 - row.y1 > (row.y1 - row.y0) * 0.8) break;
    const [first, second] = next.cells.filter((c) => c.x1 > left - start.size * 0.5);
    if (!first) continue; // baris milik kolom lain di sebelah kirinya
    const hanging = Math.abs(first.x0 - start.x0) < start.size * 1.2;
    const [word] = first.words;
    // Kata ini tidak muat lagi di baris atasnya. Baris yang punya kolom kedua adalah baris daftar berikutnya, bukan lanjutan.
    const full = !second && margin > page.width * 0.6 && row.words.at(-1).x1 + word.x1 - word.x0 + start.size * 0.25 > margin;
    const wrapped = Math.abs(first.x0 - left) < start.size * 0.6 && (full || /^\p{Ll}/u.test(word.t));
    if ((!hanging && !wrapped) || isLabelCell(first) || startsWithSeparator(first) || startsWithSeparator(second)) break;
    found.push(first.words);
    row = next;
  }
  return found;
}

/** Tempat-tempat sebuah label tertulis utuh di halaman. */
function findLabel(page, label) {
  const wanted = keyOf(label);
  const found = [];
  if (!wanted) return found;
  for (const cell of page.cells) {
    const { words } = cell;
    for (let i = 0; i < words.length; i++) {
      if (!words[i].key) continue;
      let key = '';
      let end = i;
      while (end < words.length && key.length < wanted.length) key += words[end++].key;
      if (key !== wanted) continue;
      const own = words.slice(i, end);
      const box = { x0: own[0].x0, x1: own.at(-1).x1, y0: cell.y0, y1: cell.y1, size: cell.size };
      found.push({ ...box, page, cell, words: own, before: words.slice(0, i), after: words.slice(end), closed: endsLabel(own.at(-1)) });
    }
  }
  return found;
}

/** Tulisan yang terputus jarak agak lebar mungkin masih lanjutan nilainya. */
const continued = (cell, next) => (next && next.x0 - cell.x1 < cell.size * 2.2 && !isLabelCell(next) && !startsWithSeparator(next) ? 'Di kanannya masih ada tulisan lain' : '');

const MORE_LINES = 'Di bawahnya mungkin masih ada lanjutannya; tentukan panjang nilainya di aturan kolom ini';
const TWO_PLACES = 'Ada tulisan di kanan dan di bawah labelnya; tentukan letak nilainya di aturan kolom ini';

/** Nomor urut di depan label ("1.", "a)") bukan bagian dari namanya. */
const isNumbering = (t) => /^\(?(?:\d{1,2}|\p{L})[.)]$/u.test(t);

/**
 * Apakah tulisan ini sebuah label yang berdiri sendiri, dan apa yang mengikutinya.
 * @returns {{ longer:string }} bila ternyata bagian dari tulisan yang lebih panjang ("Sub Total", "Nomor Telepon:"), atau
 *   {{ midline, separator, after, right }}: midline = keraguan karena ada di tengah tulisan; after = kata sesudahnya di sel yang
 *   sama; right = sel-sel di kanannya, sampai sebelum label berikutnya
 */
function surroundings(page, label) {
  const before = label.before.filter((w) => w.key || endsLabel(w));
  const last = before.at(-1);
  const ended = last && (hasDigit(last.t) || endsLabel(last) || /[,;|]$/.test(last.t));
  const afterOther = before.some(endsLabel); // "Nama: Budi Nomor: 12"
  const { cells } = label.cell.row;
  const apart = last ? null : cells[cells.indexOf(label.cell) - 1];
  if (apart && /^(?:grand|sub)$/.test(keyOf(textOf(apart.words)))) return { longer: textOf([...apart.words, ...label.words]) };
  const alone = !last || (before.length === 1 && isNumbering(last.t)) || (afterOther && ended);
  if (!alone && !afterOther && !ended) return { longer: textOf([last, ...label.words]) };

  let { after } = label;
  let separator = label.closed;
  if (!separator && /^\(/.test(after[0]?.t ?? '')) {
    // "Total (Rp) :" — satuan dalam kurung milik labelnya
    const close = after.findIndex((w) => /\):?$/.test(w.t));
    if (close >= 0 && !after.slice(0, close + 1).some((w) => hasDigit(w.t)) && (close === after.length - 1 || endsLabel(after[close]) || /^[:=]/.test(after[close + 1].t))) {
      separator = endsLabel(after[close]);
      after = after.slice(close + 1);
    }
  }
  if (!separator) ({ words: after, separator } = afterSeparator(after));
  separator ||= isFiller(after[0]?.t ?? ''); // "Sudah terima dari ........ Budi"

  const beside = cellsRightOf(page, { ...label, x1: Math.max(label.x1, label.cell.x1) });
  if (!separator && after.length) {
    const next = after.findIndex(endsLabel);
    const between = next < 0 ? after : after.slice(0, next + 1);
    if (between.length <= 5 && !between.some((w) => hasDigit(w.t)) && (next >= 0 || startsWithSeparator(beside[0]))) return { longer: textOf([...label.words, ...between]) };
  }
  const stop = beside.findIndex((cell, i) => isLabelCell(cell) || (!isSeparator(textOf(cell.words)) && startsWithSeparator(beside[i + 1])));
  const right = stop < 0 ? beside : beside.slice(0, stop);
  return { midline: alone ? '' : 'Labelnya ada di tengah tulisan lain', separator: separator || (!after.length && startsWithSeparator(right[0])), after, right };
}

/** Isi sel-sel di kanan label; "Rp" yang berdiri di kolom sendiri digabung dengan angkanya. */
function rightValues(cells, lead = []) {
  const list = [];
  let held = lead;
  for (const [i, cell] of cells.entries()) {
    const words = [...held, ...(i ? cell.words : afterSeparator(cell.words).words)];
    held = [];
    if (words.length && isCurrencyOnly(textOf(words)) && cells[i + 1]) held = words;
    else if (words.length) list.push(words);
  }
  return list;
}

/**
 * Baca apa yang ada sesudah sebuah label.
 * @returns {{ values:[{ lines:[kata-kata per baris], note, weak }], longer?:string }}  weak 0 = berdiri sendiri, 1 = di tengah baris tetapi bertitik dua, 2 = di tengah kalimat;
 *   yang lebih besar hanya dipakai bila tidak ada yang lebih kecil
 */
function readBeside(page, label, { where, take, lines = 'auto', kind }) {
  const { longer, midline, separator, after, right } = surroundings(page, label);
  if (longer) return { values: [], longer };
  const isText = kind === 'text';
  const fits = (words) => isText || convert(textOf(trimValue(words).words), kind).close !== false;
  /** Untuk angka dan tanggal, tulisan yang jelas bukan jenisnya hanya dipakai bila tidak ada yang lain. */
  const values = (list, note = '', weak = 0, rest = []) => {
    const made = list.map(trimValue).filter((v) => v.words.length).map((v) => {
      const own = kind === 'number' ? signed(v.words) : v;
      const doubts = [midline, v.onlyText && !isText ? '' : v.note, note, own.note, v.words.find((w) => w.doubt)?.doubt, kind === 'number' && cutOff(page, v.words) ? CUT_OFF : ''];
      return { lines: [own.words, ...rest], note: doubts.find(Boolean) || '', weak: midline ? (separator ? 1 : 2) : weak };
    });
    const fitting = made.filter((v) => fits(v.lines[0]));
    return { values: fitting.length ? fitting : made.slice(0, 1) };
  };
  /** Angka yang baru ada sesudah tulisan lain mungkin milik tulisan itu: "Diskon :      Jumlah Barang   5". */
  const behind = (list) => {
    const first = isText ? 0 : list.findIndex(fits);
    return list.slice(0, Math.max(0, first)).some((words) => words.some((w) => w.key && !hasDigit(w.t) && !isLead(w.t))) ? 'Di antara label dan nilainya ada tulisan lain' : '';
  };
  /** Teks di kanan labelnya. Alamat dan perihal sering berlanjut di baris bawahnya. */
  const besideText = (words, row, note = '') => {
    const [start] = trimValue(words).words;
    const rest = start && lines !== 'one' ? linesBelow(page, row, start, label.x0, lines === 'more' ? 12 : 1) : [];
    return lines === 'more' ? values([words], note, 0, rest) : values([words], note || (rest.length ? MORE_LINES : ''));
  };
  const below = () => cellsBelow(page, label, take === 'first' || take === 'last');
  const underText = (list, note = '') => (isText && lines === 'more' && list.length ? values(list.slice(0, 1), note, 0, list.slice(1)) : values(list, note));
  if (where === 'below') return underText(below());

  const same = after.filter((w) => !isFiller(w.t));
  if (after.length && !same.length && !right.length) return { values: [] }; // "Diterima oleh: ............"
  const lead = same.length && (kind === 'number' ? isLead : isCurrencyOnly)(textOf(same)) && right.length ? same : [];
  if (same.length && !lead.length) {
    if (!isText) {
      if (!separator && !same.some((w) => hasDigit(w.t))) return { values: [], longer: textOf([...label.words, ...same]) };
      // "PPN 11%   467.500": angka lain di baris yang sama ikut menjadi calon
      const list = [after, ...rightValues(right).filter(fits)];
      return values(list, behind(list));
    }
    if (separator) return besideText(after, label.cell.row, continued(label.cell, right[0]));
    const single = same.length === 1 && hasDigit(same[0].t);
    return single ? besideText(after, label.cell.row) : values([after], 'Sesudah labelnya tidak ada titik dua, jadi awal nilainya tidak pasti', 2);
  }

  const beside = rightValues(right, lead);
  // Isian yang kosong tidak boleh meminjam tulisan kolom sebelahnya. Angka memang sering rata kanan, jauh dari labelnya.
  const edge = Math.max(label.cell.x1, ...right.filter((c) => isSeparator(textOf(c.words))).map((c) => c.x1));
  const far = kind !== 'number' && beside.length && beside[0][0].x0 - edge > label.size * 12 ? 'Letaknya jauh dari labelnya, jadi mungkin milik kolom lain' : '';
  if (beside.length && (separator || where === 'right')) return isText ? besideText(beside[0], right[0].row, far || continued(right[lead.length ? 1 : 0] ?? right[0], right[1])) : values(beside, far || behind(beside));
  if (where === 'right') return { values: [] };
  const under = below();
  if (separator) return underText(under, 'Di kanan labelnya kosong, jadi diambil dari bawahnya');

  // Tanpa titik dua: di tabel nilainya di bawah, di daftar dua kolom nilainya di kanan.
  if (!isText) return { values: [...beside, ...under].some(fits) ? values([...beside.map((words) => doubted(words, far || behind(beside))), ...under]).values : [] };
  if (!under.length) {
    if (!beside.length) return { values: [] };
    // Isian kosong di bawah kepala kolom: yang di kanannya kepala kolom berikutnya, dan isinya ada di bawahnya.
    const next = page.rows[page.rows.indexOf(right[0].row) + 1];
    const filled = next && next.y0 - label.y1 < (label.y1 - label.y0) * 1.9 && next.cells.some((c) => overlap(c.x0, c.x1, beside[0][0].x0, beside[0].at(-1).x1) > 0);
    // Semua isinya kosong: sebaris tulisan pendek tanpa angka dan tanpa titik dua, misalnya "Nomor   Pembeli   Kasir".
    const { cells } = right[0].row;
    const heading = filled || (cells.length > 2 && !cells.some((c) => /[\p{N}:]/u.test(textOf(c.words))));
    return besideText(beside[0], right[0].row, far || (heading ? 'Tulisan di kanannya mungkin kepala kolom lain; tentukan letak nilainya di aturan kolom ini' : ''));
  }
  if (!beside.length) return underText(under, 'Diambil dari bawah labelnya; bila memang di situ, pilih letak itu di aturan kolom ini');
  const digits = [beside[0], under[0]].map((words) => words.some((w) => hasDigit(w.t)));
  return values(digits[0] === digits[1] ? [beside[0], under[0]] : [digits[0] ? beside[0] : under[0]], TWO_PLACES);
}

// ============================================================================
// 4. SEL HASIL
// ============================================================================
const SURE_OCR = 85; // di bawah ini Tesseract sering salah satu huruf

/**
 * @returns sel: { text, state, reason, number?, date?, numFmt?, places, choices? }
 *   state: 'ok' | 'ocr' (dibaca dari gambar) | 'unsure' (terisi, perlu diperiksa) | 'empty' (dikosongkan, perlu diperiksa) | 'blank' (memang kosong)
 *   places: letak nilainya, [{ pageIndex, xNorm, yNorm, wNorm, hNorm }]
 *   choices: calon-calon bila tidak ada yang dipilih
 */
function makeCell(candidate, kind, notation) {
  const { text } = candidate;
  const read = convert(text, kind, notation);
  const cell = { text, state: 'ok', reason: '', places: candidate.places };
  const reasons = [];
  if (candidate.note) reasons.push(candidate.note);
  if (read.certain) {
    if (kind === 'number') Object.assign(cell, { number: read.number, numFmt: read.numFmt });
    if (kind === 'date') Object.assign(cell, { date: read.date, numFmt: read.numFmt });
  } else reasons.push(`${read.reason}: ${quote(text)}`);
  const { confidence } = candidate;
  if (/\ufffd/.test(text)) reasons.push('Sebagian hurufnya tidak bisa dibaca dari file ini');
  if (confidence !== null && confidence < SURE_OCR) reasons.push('Tulisannya kurang jelas di hasil scan');
  if (reasons.length) {
    // Angka yang ragu tidak dijumlahkan Excel: selnya tetap teks.
    for (const key of ['number', 'date', 'numFmt']) delete cell[key];
    return { ...cell, state: 'unsure', reason: reasons.join('. ') };
  }
  if (confidence !== null) return { ...cell, state: 'ocr', reason: 'Dibaca dari gambar' };
  return cell;
}

const emptyCell = (reason, extra = {}) => ({ text: '', state: 'empty', reason, places: [], ...extra });

function candidateOf(page, lines, note = '') {
  const words = lines.flat();
  const known = words.map((w) => w.confidence).filter((c) => c !== null);
  return { text: lines.map(textOf).join('\n'), places: [{ pageIndex: page.pageIndex, ...union(words) }], note, confidence: known.length ? Math.min(...known) : words.some((w) => w.pictured) ? 100 : null };
}

/** Dua calon sama bila artinya sama: "Rp 1.000" dan "1.000" adalah nilai yang sama. */
const sameValue = (candidate, kind, notation) => {
  const read = convert(candidate.text, kind, notation);
  return kind !== 'text' && read.certain ? String(read.number ?? read.date) : candidate.text.replace(/\s+/g, ' ').trim();
};

/**
 * Calon nilai sesudah sebuah label di satu halaman. Hanya teks dan letaknya yang dibawa, jadi halamannya boleh dilepas
 * sebelum dokumen yang panjang selesai dibaca.
 * @param rule { text, where:'auto'|'right'|'below', take:'only'|'first'|'last', lines:'auto'|'one'|'more' }
 */
function labelCandidates(page, rule, kind) {
  let places = findLabel(page, rule.text);
  // Titik dua yang ikut diketik berarti: hanya tulisan yang memang diikuti titik dua.
  if (/[:=]\s*$/.test(rule.text) && places.some((p) => hasSeparator(page, p))) places = places.filter((p) => hasSeparator(page, p));
  const found = { seen: places.length, longer: '', candidates: [] };
  for (const [i, place] of places.entries()) {
    const res = readBeside(page, place, { ...rule, where: rule.where || 'auto', kind });
    found.longer ||= res.longer || '';
    found.candidates.push(...res.values.map((v) => ({ ...candidateOf(page, v.lines, v.note), weak: v.weak, owner: `${page.pageIndex}-${i}` })));
  }
  return found;
}

/** Pilih nilai dari temuan labelCandidates() semua halaman. */
function pickByLabel(pages, rule, kind, notation = {}) {
  const seen = pages.reduce((sum, p) => sum + p.seen, 0);
  const longer = pages.find((p) => p.longer)?.longer;
  let candidates = pages.flatMap((p) => p.candidates);
  const label = quote(rule.text.replace(/\s*[:=]\s*$/, ''));
  if (!seen) return emptyCell(`Label ${label} tidak ditemukan`);
  if (!candidates.length) {
    if (longer) return emptyCell(`${label} hanya ditemukan sebagai bagian dari ${quote(longer)}`);
    return emptyCell(rule.where === 'below' ? `Di bawah label ${label} tidak ada tulisan` : rule.where === 'right' ? `Di kanan label ${label} tidak ada tulisan` : `Label ${label} ada, tetapi nilainya kosong`);
  }
  const surest = Math.min(...candidates.map((c) => c.weak));
  candidates = candidates.filter((c) => c.weak === surest);
  if (kind !== 'text') {
    const fitting = candidates.filter((c) => convert(c.text, kind).close !== false);
    if (fitting.length) candidates = fitting;
  }
  const byValue = new Map(); // nilai yang sama di beberapa tempat dihitung satu, memakai bacaan yang paling pasti
  for (const c of candidates) {
    const key = sameValue(c, kind, notation);
    const kept = byValue.get(key);
    if (!kept || (kept.note && !c.note) || (!kept.note === !c.note && (c.confidence ?? 101) > (kept.confidence ?? 101))) byValue.set(key, c);
  }
  if (rule.take === 'first' || rule.take === 'last') {
    // Labelnya dulu yang dipilih, baru nilainya: "Total" terakhir adalah baris jumlahnya, bukan angka terakhir di kolom Total.
    const end = rule.take === 'first' ? 0 : -1;
    const { owner } = candidates.at(end);
    const chosen = candidates.filter((c) => c.owner === owner).at(end);
    return makeCell(byValue.get(sameValue(chosen, kind, notation)), kind, notation);
  }
  const distinct = [...byValue.values()];
  if (distinct.length > 1) {
    const lead = distinct.every((c) => c.note === TWO_PLACES) ? TWO_PLACES : `Ada ${distinct.length} calon nilai`;
    const shown = distinct.slice(0, 3).map((c) => quote(c.text)).join(', ');
    return emptyCell(`${lead}: ${shown}${distinct.length > 3 ? ', …' : ''}`, {
      places: distinct.flatMap((c) => c.places),
      choices: distinct.slice(0, 20).map((c) => c.text),
    });
  }
  return makeCell(distinct[0], kind, notation);
}

// ============================================================================
// 5. KOTAK
// ============================================================================
const inBox = (w, [x0, y0, x1, y1]) => {
  const across = overlap(w.x0, w.x1, x0, x1);
  const down = overlap(w.y0, w.y1, y0, y1);
  // Angka yang lebih panjang daripada kotaknya tetap diambil utuh
  return down >= (w.y1 - w.y0) * 0.5 && (across >= (w.x1 - w.x0) * 0.5 || across >= (x1 - x0) * 0.6);
};

/** Kata yang masih satu tulisan dengan isi kotak tetapi berada di luarnya. left = tepi kiri label di sebelahnya, bila ada. */
function runsOver(page, words, left = null) {
  const inside = new Set(words);
  const over = { left: false, right: false, below: false };
  const last = page.rows.findLast((row) => row.words.some((w) => inside.has(w)));
  if (last) over.below = linesBelow(page, last, words[0], left ?? words[0].x0 - words[0].size * 15, 1).length > 0;
  for (const cell of page.cells) {
    const first = cell.words.findIndex((w) => inside.has(w));
    if (first < 0) continue;
    const end = cell.words.findLastIndex((w) => inside.has(w));
    const matters = (w) => w.key && !isCurrencyOnly(w.t);
    const before = cell.words.slice(0, first);
    const label = before.findLastIndex(endsLabel);
    if (before.slice(label + 1).some(matters)) over.left = true;
    if (cell.words.slice(end + 1).some(matters)) over.right = true;
  }
  return over;
}

const wordsIn = (page, box) => page.rows.flatMap((row) => row.words.filter((w) => inBox(w, box) && !isFiller(w.t)));
const rowCount = (page, words) => page.rows.filter((row) => row.words.some((w) => words.includes(w))).length;

/** Kotak yang digambar lebar ikut menutupi labelnya: label di depan isi kotak dipisahkan. */
function splitLabel(words) {
  const end = words.findIndex(endsLabel);
  const own = words.slice(0, end + 1);
  return end >= 0 && end < words.length - 1 && !own.some((w) => hasDigit(w.t)) ? words.slice(end + 1) : words;
}

/**
 * Label bertitik dua di kiri nilainya. Hanya label seperti ini yang disimpan sebagai patokan; tulisan lain di sekitar kotak
 * bisa jadi isi dokumen contoh, dan aturan yang disimpan tidak boleh memuatnya.
 */
function anchorFor(page, [x0, y0, x1, y1], words) {
  const start = words.length ? words[0].x0 : x1;
  const row = page.rows.find((r) => (words.length ? r.words.includes(words[0]) : overlap(r.y0, r.y1, y0, y1) > (r.y1 - r.y0) * 0.5));
  const left = row?.words.filter((w) => w.x1 <= start + w.size * 0.2 && !words.includes(w)) ?? [];
  const end = left.findLastIndex(endsLabel);
  if (end < 0 || left.slice(end + 1).some((w) => w.key && !isCurrencyOnly(w.t))) return null;
  const joined = (a, b) => !endsLabel(a) && !hasDigit(a.t) && (isSeparator(b.t) || b.x0 - a.x1 <= b.size * 1.1);
  let from = end;
  while (from > 0 && end - from < 5 && joined(left[from - 1], left[from])) from--;
  const label = left.slice(from, end + 1).filter((w) => w.key);
  if (!label.length || label.some((w) => hasDigit(w.t))) return null;
  const text = textOf(label).replace(/\s*:$/, '');
  return { text, ...placeOf(findLabel(page, text).filter((p) => hasSeparator(page, p)), label[0].x0, row.y0), dx: x0 - label[0].x0, dy: y0 - row.y0 };
}

/** Urutan patokan ini di antara tulisan yang sama di halamannya: "Nama" bisa ada di blok penjual dan di blok pembeli. */
const placeOf = (places, x0, y0) => ({ nth: places.findIndex((p) => Math.abs(p.x0 - x0) < 0.5 && Math.abs(p.y0 - y0) < 0.5), of: places.length });

/** Huruf-huruf sebuah tulisan tanpa angka dan mata uangnya, yang berubah di setiap dokumen. */
const lettersOf = (words) => words.filter((w) => !hasDigit(w.t) && !isLead(w.t)).map((w) => w.key).join('');
/** Sidik tulisan: cukup untuk mengenalinya lagi, tetapi isinya tidak bisa dibaca dari aturan yang disimpan. */
function printOf(letters) {
  let hash = 0x811c9dc5;
  for (const ch of letters) hash = Math.imul(hash ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return hash.toString(36);
}

/** Sel-sel yang diawali tulisan bersidik ini. inner = nilainya menyambung di sel yang sama ("Kepada Budi"). */
const findPrint = (page, { print, inner }) =>
  page.cells
    .filter(({ words }) => (inner ? words.some((_, i) => printOf(lettersOf(words.slice(0, i + 1))) === print) : printOf(lettersOf(words)) === print))
    .map(({ x0, row }) => ({ x0, y0: row.y0 }));

const NEAR = 12; // kali ukuran huruf; tulisan yang lebih jauh dari nilainya biasanya milik kolom lain

/** Kata pertama yang lazim di label dan kepala kolom. Hanya untuk memilih patokan bila ada tulisan di kiri dan di atas nilainya. */
const LABEL_WORDS = new Set(
  `no nomor nama tanggal tgl alamat kota npwp nik nip kode jumlah total subtotal sub grand harga satuan qty kuantitas banyaknya ppn pph dpp pajak diskon
  potongan biaya ongkos nilai sisa saldo uang bayar pembayaran jatuh tempo perihal hal lampiran keterangan uraian deskripsi periode bulan tahun faktur invoice
  kwitansi kuitansi pelanggan pembeli penjual kepada kasir telepon telp email bank rekening jabatan status kelas ref order po date number name address amount tax
  due description unit price quantity customer`.split(/\s+/)
);

/**
 * Tulisan di kiri atau di atas nilai yang labelnya tidak bertitik dua ("Total      1.250.000"). Tanpa patokan ini kotak yang isinya
 * bergeser satu baris mengambil nilai baris lain tanpa tanda apa pun. Yang disimpan hanya sidiknya, karena bisa jadi isi dokumen.
 */
function printNear(page, [x0, y0], words) {
  const [first] = words;
  const { row } = first;
  const cell = row.cells.find((c) => c.words.includes(first));
  const isNumber = parseNumber(textOf(words)).close !== false;
  let mark = null;
  for (let i = row.cells.indexOf(cell); i >= 0; i--) {
    const beside = row.cells[i].words.filter((w) => w.x0 < first.x0 && !words.includes(w));
    if (lettersOf(beside).length < 2) continue;
    if (isNumber || first.x0 - beside.at(-1).x1 < first.size * NEAR) mark = { words: beside, row, inner: row.cells[i] === cell };
    break;
  }
  const [left, right] = [Math.min(...words.map((w) => w.x0)), Math.max(...words.map((w) => w.x1))];
  for (const upper of page.rows.slice(0, page.rows.indexOf(row)).reverse()) {
    if (row.y0 - upper.y1 > (row.y1 - row.y0) * 1.2) break;
    const over = upper.cells.find((c) => overlap(c.x0, c.x1, left, right) > 0);
    if (!over) continue;
    const isLabel = (list) => LABEL_WORDS.has(list[0].key);
    if (lettersOf(over.words).length > 1 && (!mark || (isLabel(over.words) && !isLabel(mark.words)))) mark = { words: over.words, row: upper, inner: false };
    break;
  }
  if (!mark) return null;
  const { words: own, row: at, inner } = mark;
  const print = { print: printOf(lettersOf(own)), ...(inner ? { inner } : {}) };
  return { ...print, ...placeOf(findPrint(page, print), own[0].x0, at.y0), dx: x0 - own[0].x0, dy: y0 - at.y0 };
}

/**
 * Jadikan kotak yang digambar pada dokumen contoh sebuah aturan.
 * @param area { xNorm, yNorm, wNorm, hNorm } di halaman yang tampil
 */
function boxRule(page, area, { from = 'front', pageCount = 1 } = {}) {
  const [W, H] = page.shown;
  const box = uprightBox({ x: area.xNorm, y: area.yNorm, w: area.wNorm, h: area.hNorm }, page.turn, W, H);
  const words = splitLabel(wordsIn(page, box));
  const n = from === 'back' ? pageCount - page.pageIndex : page.pageIndex + 1;
  const round = (v) => Math.round(v * 100) / 100;
  const anchor = anchorFor(page, box, words);
  const near = anchor || !words.length ? null : printNear(page, box, words);
  const rounded = (mark) => mark && { ...mark, dx: round(mark.dx), dy: round(mark.dy) };
  return {
    type: 'box',
    page: { n, from },
    box: box.map(round),
    size: [round(page.width), round(page.height)],
    rows: Math.max(1, rowCount(page, words)),
    over: runsOver(page, words, anchor && box[0] - anchor.dx),
    anchor: rounded(anchor),
    near: rounded(near),
  };
}

/** Halaman yang dimaksud sebuah kotak; null bila dokumennya lebih pendek. */
function boxPageIndex(rule, pageCount) {
  const n = Math.trunc(rule.page?.n) || 1;
  const index = rule.page?.from === 'back' ? pageCount - n : n - 1;
  return index >= 0 && index < pageCount ? index : null;
}

/** Letak kotak di halaman ini menurut ukuran kertasnya. `sure` = false bila bentuk kertasnya lain. */
function fitBox(rule, width, height) {
  const [w0, h0] = rule.size;
  const scale = width / w0;
  const sure = Math.abs(width / height / (w0 / h0) - 1) < 0.015;
  return { box: rule.box.map((v) => (sure ? v * scale : v)), scale: sure ? scale : 1, sure };
}

/** Bagian halaman yang perlu dikenali untuk sebuah kotak pada hasil scan: kotaknya, patokannya, dan ruang untuk pergeseran kecil. */
function boxNeighbourhood(rule, [width, height], turn = 0) {
  const [W, H] = turn === 90 || turn === -90 ? [height, width] : [width, height];
  const { box, scale } = fitBox(rule, W, H);
  const line = Math.max(14, (box[3] - box[1]) / rule.rows) * scale;
  const mark = rule.anchor || rule.near;
  const left = mark ? Math.max(24, mark.dx * scale + 24) : 24;
  const r = [Math.max(0, box[0] - left), Math.max(0, box[1] - line * 2), Math.min(W, box[2] + 40), Math.min(H, box[3] + line * 2)];
  const d = displayBox(r, turn, width, height);
  return { xNorm: d.x, yNorm: d.y, wNorm: d.w, hNorm: d.h };
}

const MAX_SHIFT = 60; // pt; lebih jauh dari ini labelnya mungkin milik baris lain

/**
 * Geseran kotak menurut patokannya. null bila patokannya tidak ada di dekatnya, atau ada beberapa dan tidak jelas yang mana.
 * Bila jumlahnya sama dengan di contoh, urutannya yang menentukan, bukan yang kebetulan paling dekat.
 */
function shiftOf(page, mark, box, scale, sure) {
  const places = mark.text ? findLabel(page, mark.text).filter((p) => hasSeparator(page, p)) : findPrint(page, mark);
  const shifts = (places.length === mark.of && places[mark.nth] ? [places[mark.nth]] : places)
    .map((p) => ({ x: p.x0 + mark.dx * scale - box[0], y: p.y0 + mark.dy * scale - box[1] }))
    .map((shift) => ({ ...shift, away: Math.hypot(shift.x, shift.y) }))
    .filter((shift) => !sure || shift.away <= MAX_SHIFT * scale)
    .sort((a, b) => a.away - b.away);
  return shifts.length > 1 && (!sure || shifts[0].away > 3 * scale) ? null : shifts[0] || null;
}

/** Nilai di dalam sebuah kotak. Kotaknya digeser bila label di sebelahnya bergeser. */
function takeByBox(page, rule, kind, notation = {}) {
  let { box, scale, sure } = fitBox(rule, page.width, page.height);
  let note = '';
  const mark = rule.anchor || rule.near;
  if (mark) {
    const shift = shiftOf(page, mark, box, scale, sure);
    if (shift) {
      box = [box[0] + shift.x, box[1] + shift.y, box[2] + shift.x, box[3] + shift.y];
      sure = true;
    } else if (rule.anchor) note = `Letak tulisan ${quote(rule.anchor.text)} di sebelah kotaknya tidak bisa dipastikan, jadi isinya mungkin bergeser`;
    else note = 'Tulisan di samping atau di atas kotaknya berbeda dari di contoh, jadi isinya mungkin milik baris lain';
  }
  if (!sure) note = 'Ukuran kertasnya berbeda dari contoh, jadi letak kotaknya mungkin tidak tepat';
  const [W, H] = page.shown;
  const shown = displayBox(box, page.turn, W, H);
  const area = { pageIndex: page.pageIndex, xNorm: shown.x, yNorm: shown.y, wNorm: shown.w, hNorm: shown.h };
  const inside = wordsIn(page, box);
  const value = splitLabel(inside);
  const words = rule.anchor && keyOf(textOf(inside.slice(0, inside.length - value.length))) === keyOf(rule.anchor.text) ? value : inside;
  if (!words.some((w) => w.key || isCurrencyOnly(w.t))) return emptyCell(note || 'Di dalam kotaknya tidak ada tulisan', { area });

  const rows = page.rows.map((row) => row.words.filter((w) => words.includes(w))).filter((list) => list.length);
  const over = runsOver(page, words, rule.anchor && box[0] - rule.anchor.dx * scale);
  if (!note && rows.length > rule.rows) note = 'Isi kotaknya lebih banyak baris daripada di contoh';
  if (!note && ((over.right && !rule.over?.right) || (over.left && !rule.over?.left))) note = 'Tulisannya lebih panjang daripada kotaknya';
  if (!note && kind === 'text' && over.below && !rule.over?.below) note = 'Di bawah kotaknya mungkin masih ada lanjutannya';
  if (!note && kind === 'number') {
    const own = signed(words);
    note = own.note || own.words !== words ? 'Di luar kotaknya ada tanda minus atau kurung' : cutOff(page, words) ? CUT_OFF : '';
  }
  return { ...makeCell(candidateOf(page, rows, note), kind, notation), area };
}

module.exports = {
  parseNumber,
  parseDate,
  notationOf,
  kindOf,
  readPage,
  textOf,
  labelCandidates,
  pickByLabel,
  boxRule,
  boxPageIndex,
  boxNeighbourhood,
  takeByBox,
  makeCell,
  emptyCell,
};
