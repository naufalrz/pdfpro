const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Popular document/office/design font families shown at the top of the dropdown
const POPULAR_FAMILIES = [
  'Calibri',
  'Arial',
  'Times New Roman',
  'Cambria',
  'Segoe UI',
  'Aptos',
  'Tahoma',
  'Verdana',
  'Georgia',
  'Trebuchet MS',
  'Garamond',
  'Palatino Linotype',
  'Book Antiqua',
  'Bookman Old Style',
  'Century Gothic',
  'Century',
  'Arial Narrow',
  'Arial Black',
  'Franklin Gothic Medium',
  'Candara',
  'Corbel',
  'Constantia',
  'Bahnschrift',
  'Gill Sans MT',
  'Consolas',
  'Courier New',
  'Lucida Console',
  'Lucida Sans Unicode',
  'Impact',
  'Comic Sans MS',
  'Roboto',
  'Open Sans',
  'Montserrat',
  'Poppins',
  'Lato',
  'Inter',
  'Noto Sans',
  'Source Sans Pro',
  'Plus Jakarta Sans',
  'Nunito',
  'Merriweather',
  'Playfair Display',
];

// Exclude symbol/dingbat/emoji/non-Latin-only fonts from the normal text dropdown
const EXCLUDED_FAMILY_RE = /^(webdings|wingdings|symbol|marlett|holomdl2|segoe mdl2|segoe fluent|segoe ui emoji|segoe ui symbol|mt extra|ms outlook|ms reference specialty|bookshelf symbol|cambria math|twemoji)/i;

// Metric-compatible & common PDF PostScript -> Windows Font Family aliases
const PDF_FONT_ALIASES = [
  { re: /^(calibri|carlito)/i, targets: ['Calibri', 'Carlito', 'Segoe UI', 'Arial'] },
  { re: /^(aptos)/i, targets: ['Aptos', 'Calibri', 'Segoe UI', 'Arial'] },
  { re: /^(arialnarrow|arial-narrow)/i, targets: ['Arial Narrow', 'Bahnschrift', 'Arial'] },
  { re: /^(arialblack|arial-black)/i, targets: ['Arial Black', 'Impact', 'Arial'] },
  { re: /^helvetica$/i, targets: ['Helvetica', 'Arial'] },
  { re: /^(arial|helveticaneue|liberationsans|arimo|nimbussans|swiss|swis721)/i, targets: ['Arial', 'Helvetica'] },
  { re: /^times$/i, targets: ['Times Roman', 'Times New Roman'] },
  { re: /^(timesnewroman|liberationserif|tinos|nimbusroman)/i, targets: ['Times New Roman', 'Times Roman'] },
  { re: /^(cambria|caladea)/i, targets: ['Cambria', 'Caladea', 'Georgia', 'Times New Roman'] },
  { re: /^(segoeui|segoe)/i, targets: ['Segoe UI', 'Calibri', 'Arial'] },
  { re: /^(tahoma)/i, targets: ['Tahoma', 'Verdana', 'Segoe UI', 'Arial'] },
  { re: /^(verdana)/i, targets: ['Verdana', 'Tahoma', 'Segoe UI', 'Arial'] },
  { re: /^(georgia)/i, targets: ['Georgia', 'Cambria', 'Times New Roman'] },
  { re: /^(trebuchet)/i, targets: ['Trebuchet MS', 'Segoe UI', 'Arial'] },
  { re: /^(garamond|ebgaramond|minionpro|minion)/i, targets: ['Garamond', 'Palatino Linotype', 'Georgia', 'Times New Roman'] },
  { re: /^(palatino|bookantiqua|urwpalladio)/i, targets: ['Palatino Linotype', 'Book Antiqua', 'Georgia', 'Times New Roman'] },
  { re: /^(bookman)/i, targets: ['Bookman Old Style', 'Georgia', 'Times New Roman'] },
  { re: /^(centurygothic|futura|avantgarde|itcavantgarde)/i, targets: ['Century Gothic', 'Corbel', 'Segoe UI', 'Arial'] },
  { re: /^(centuryschoolbook|century)/i, targets: ['Century Schoolbook', 'Century', 'Georgia', 'Times New Roman'] },
  { re: /^(franklingothic)/i, targets: ['Franklin Gothic Medium', 'Arial', 'Segoe UI'] },
  { re: /^(candara)/i, targets: ['Candara', 'Segoe UI', 'Calibri'] },
  { re: /^(corbel)/i, targets: ['Corbel', 'Segoe UI', 'Calibri'] },
  { re: /^(constantia)/i, targets: ['Constantia', 'Cambria', 'Georgia'] },
  { re: /^(bahnschrift|din|roboto)/i, targets: ['Roboto', 'Bahnschrift', 'Segoe UI', 'Arial'] },
  { re: /^(opensans|sourcesans|notosans|lato|inter|myriadpro|myriad|frutiger)/i, targets: ['Open Sans', 'Inter', 'Lato', 'Segoe UI', 'Calibri', 'Arial'] },
  { re: /^(montserrat|poppins|avenir|proximanova|gotham)/i, targets: ['Montserrat', 'Poppins', 'Century Gothic', 'Segoe UI', 'Arial'] },
  { re: /^(gillsans)/i, targets: ['Gill Sans MT', 'Segoe UI', 'Arial'] },
  { re: /^courier$/i, targets: ['Courier', 'Courier New'] },
  { re: /^(consolas|inconsolata|jetbrainsmono|firacode)/i, targets: ['Consolas', 'Courier New', 'Courier'] },
  { re: /^(couriernew|liberationmono|cousine|nimbusmono)/i, targets: ['Courier New', 'Consolas', 'Courier'] },
  { re: /^(lucidaconsole)/i, targets: ['Lucida Console', 'Consolas', 'Courier New'] },
  { re: /^(lucidasans)/i, targets: ['Lucida Sans Unicode', 'Segoe UI', 'Arial'] },
  { re: /^(comicsans)/i, targets: ['Comic Sans MS', 'Segoe Print', 'Arial'] },
  { re: /^(impact)/i, targets: ['Impact', 'Arial Black', 'Arial'] },
];

function normalizeKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/^[a-z]{6}\+/, '')
    .replace(/[^a-z0-9]/g, '');
}

function stripPdfSubsetPrefix(name) {
  return String(name || '').replace(/^[A-Z]{6}\+/, '').trim();
}

function decodeNameString(buf, offset, length, platformId, encodingId) {
  if (offset < 0 || length <= 0 || offset + length > buf.length) return '';
  if (platformId === 3 || platformId === 0) {
    // UTF-16BE
    let out = '';
    for (let i = 0; i + 1 < length; i += 2) {
      const code = buf.readUInt16BE(offset + i);
      if (code > 0) out += String.fromCharCode(code);
    }
    return out.trim();
  }
  if (platformId === 1 && encodingId === 0) {
    return buf.subarray(offset, offset + length).toString('latin1').replace(/\0/g, '').trim();
  }
  return '';
}

function readSlice(fd, offset, length) {
  if (offset < 0 || length <= 0 || length > 2 * 1024 * 1024) return null;
  const buf = Buffer.allocUnsafe(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function parseSingleSfntFaceFromFd(fd, sfntOffset, filePath, subfontIndex) {
  const hdr = readSlice(fd, sfntOffset, 12);
  if (!hdr || hdr.length < 12) return null;
  const tag = hdr.readUInt32BE(0);
  if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null;

  const numTables = hdr.readUInt16BE(4);
  if (numTables === 0 || numTables > 128) return null;

  const dirBuf = readSlice(fd, sfntOffset + 12, numTables * 16);
  if (!dirBuf || dirBuf.length < numTables * 16) return null;

  let nameOff = 0;
  let nameLen = 0;
  let os2Off = 0;
  let os2Len = 0;
  let headOff = 0;
  let headLen = 0;

  for (let i = 0; i < numTables; i++) {
    const rec = i * 16;
    const tblTag = dirBuf.toString('ascii', rec, rec + 4);
    const tblOffset = dirBuf.readUInt32BE(rec + 8);
    const tblLength = dirBuf.readUInt32BE(rec + 12);
    if (tblTag === 'name') {
      nameOff = tblOffset;
      nameLen = tblLength;
    } else if (tblTag === 'OS/2') {
      os2Off = tblOffset;
      os2Len = tblLength;
    } else if (tblTag === 'head') {
      headOff = tblOffset;
      headLen = tblLength;
    }
  }

  if (!nameOff || nameLen < 6) return null;
  const nameBuf = readSlice(fd, nameOff, Math.min(nameLen, 262144));
  if (!nameBuf || nameBuf.length < 6) return null;

  const count = nameBuf.readUInt16BE(2);
  const strStorage = nameBuf.readUInt16BE(4);
  const names = {
    family: '',
    subfamily: '',
    fullName: '',
    postScript: '',
    typoFamily: '',
    typoSubfamily: '',
  };
  const priority = { family: 0, subfamily: 0, fullName: 0, postScript: 0, typoFamily: 0, typoSubfamily: 0 };

  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12;
    if (rec + 12 > nameBuf.length) break;
    const platformId = nameBuf.readUInt16BE(rec);
    const encodingId = nameBuf.readUInt16BE(rec + 2);
    const languageId = nameBuf.readUInt16BE(rec + 4);
    const nameId = nameBuf.readUInt16BE(rec + 6);
    const length = nameBuf.readUInt16BE(rec + 8);
    const offset = nameBuf.readUInt16BE(rec + 10);

    let key = null;
    if (nameId === 1) key = 'family';
    else if (nameId === 2) key = 'subfamily';
    else if (nameId === 4) key = 'fullName';
    else if (nameId === 6) key = 'postScript';
    else if (nameId === 16) key = 'typoFamily';
    else if (nameId === 17) key = 'typoSubfamily';
    else continue;

    let score = 0;
    if (platformId === 3 && languageId === 0x0409) score = 4;
    else if (platformId === 3) score = 3;
    else if (platformId === 0) score = 2;
    else if (platformId === 1 && languageId === 0) score = 1;
    else continue;

    if (score <= priority[key]) continue;
    const val = decodeNameString(nameBuf, strStorage + offset, length, platformId, encodingId);
    if (val) {
      names[key] = val;
      priority[key] = score;
    }
  }

  const family = names.typoFamily || names.family;
  if (!family) return null;

  const subfamily = names.typoSubfamily || names.subfamily || 'Regular';
  let weightClass = 400;
  let fsSelection = 0;
  let isSerif = false;
  let isMono = false;

  if (os2Off && os2Len >= 64) {
    const os2Buf = readSlice(fd, os2Off, 64);
    if (os2Buf && os2Buf.length >= 64) {
      weightClass = os2Buf.readUInt16BE(4);
      const panoseFamily = os2Buf[32];
      const panoseSerif = os2Buf[33];
      const panoseProp = os2Buf[35];
      if (panoseFamily === 2) {
        if (panoseSerif >= 2 && panoseSerif <= 10) isSerif = true;
        if (panoseProp === 9) isMono = true;
      }
      fsSelection = os2Buf.readUInt16BE(62);
    }
  }

  let macStyle = 0;
  if (headOff && headLen >= 46) {
    const headBuf = readSlice(fd, headOff, 46);
    if (headBuf && headBuf.length >= 46) {
      macStyle = headBuf.readUInt16BE(44);
    }
  }

  const subLower = subfamily.toLowerCase();
  const isBold = Boolean((fsSelection & 0x20) || (macStyle & 0x01) || weightClass >= 600 || /\b(bold|heavy|black|extrabold|semibold|demibold)\b/.test(subLower));
  const isItalic = Boolean((fsSelection & 0x01) || (macStyle & 0x02) || /\b(italic|oblique|slant)\b/.test(subLower));
  const isRegularStyle = !isBold && !isItalic && weightClass >= 350 && weightClass <= 550 && !/\b(light|thin|extralight|hairline|condensed|narrow|black|heavy|semibold|medium)\b/.test(subLower);

  if (!isMono && /mono|courier|consolas|console|code/i.test(family)) isMono = true;
  if (!isSerif && !isMono && /times|serif|cambria|georgia|garamond|palatino|antiqua|bookman|century(?!\s*gothic)|constantia|sitka|sylfaen|merriweather|playfair/i.test(family)) {
    isSerif = true;
  }

  return {
    family,
    winFamily: names.family || family,
    subfamily,
    fullName: names.fullName || `${family} ${subfamily}`.trim(),
    postScript: names.postScript || '',
    filePath,
    subfontIndex,
    weightClass,
    bold: isBold,
    italic: isItalic,
    isRegularStyle,
    isSerif,
    isMono,
  };
}

function parseFontFile(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = readSlice(fd, 0, 12);
    if (!head || head.length < 12) return [];

    const sig = head.toString('ascii', 0, 4);
    if (sig === 'ttcf') {
      const numFonts = head.readUInt32BE(8);
      if (numFonts === 0 || numFonts > 64) return [];
      const offBuf = readSlice(fd, 12, numFonts * 4);
      if (!offBuf || offBuf.length < numFonts * 4) return [];
      const faces = [];
      for (let i = 0; i < numFonts; i++) {
        const offset = offBuf.readUInt32BE(i * 4);
        const face = parseSingleSfntFaceFromFd(fd, offset, filePath, i);
        if (face) faces.push(face);
      }
      return faces;
    }

    const face = parseSingleSfntFaceFromFd(fd, 0, filePath, 0);
    return face ? [face] : [];
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

// ----------------------------------------------------------------------------
// Cache katalog di disk. Mengurai ratusan file font makan waktu sekian ratus milidetik setiap kali aplikasi dibuka,
// padahal isi folder font hampir tidak pernah berubah.
// ----------------------------------------------------------------------------
const CACHE_VERSION = 2;

function cacheFilePath() {
  return path.join(process.env.PDFPRO_CACHE_DIR || os.tmpdir(), 'pdfpro-font-catalog.json');
}

function listFontFiles(searchDirs) {
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // folder tidak ada atau tidak boleh dibaca
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (process.platform !== 'win32' && depth < 4) walk(full, depth + 1);
      } else if (/\.(ttf|otf|ttc)$/i.test(e.name)) files.push(full);
    }
  };
  for (const dir of searchDirs) if (dir) walk(dir, 0);
  return files;
}

/** Berubah bila ada font yang dipasang, dihapus, atau diganti (nama, ukuran, atau waktu ubah berbeda). */
function fingerprintFonts(files) {
  const hash = crypto.createHash('sha1').update(`v${CACHE_VERSION}`);
  for (const file of files) {
    let mark = '-';
    try {
      const st = fs.statSync(file);
      mark = `${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {
      // file terkunci atau baru saja dihapus
    }
    hash.update(`|${file}|${mark}`);
  }
  return hash.digest('hex');
}

function readCachedFaces(key) {
  try {
    const data = JSON.parse(fs.readFileSync(cacheFilePath(), 'utf8'));
    const valid = (f) => f && typeof f.family === 'string' && typeof f.subfamily === 'string' && typeof f.filePath === 'string' && Number.isInteger(f.subfontIndex);
    if (data?.key === key && Array.isArray(data.faces) && data.faces.length && data.faces.every(valid)) return data.faces;
  } catch {
    // belum ada cache, atau isinya rusak: katalog dibangun ulang
  }
  return null;
}

function writeCachedFaces(key, faces) {
  const target = cacheFilePath();
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ key, faces }));
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // cache hanya mempercepat; gagal menulisnya tidak memengaruhi hasil
    }
  }
}

function loadFontFaces(searchDirs) {
  const files = listFontFiles(searchDirs);
  const key = fingerprintFonts(files);
  const cached = readCachedFaces(key);
  if (cached) return cached;
  const faces = files.flatMap(parseFontFile);
  if (faces.length) writeCachedFaces(key, faces);
  return faces;
}

let cachedCatalog = null;
const matchCache = new Map();

function buildSystemFontCatalog() {
  if (cachedCatalog) return cachedCatalog;

  const searchDirs = [];
  if (process.platform === 'win32') {
    const windir = process.env.WINDIR || 'C:\\Windows';
    searchDirs.push(path.join(windir, 'Fonts'));
    if (process.env.LOCALAPPDATA) {
      searchDirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
    }
  } else if (process.platform === 'darwin') {
    searchDirs.push('/System/Library/Fonts', '/Library/Fonts', path.join(os.homedir(), 'Library', 'Fonts'));
  } else {
    searchDirs.push('/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.local', 'share', 'fonts'));
  }

  const familiesMap = new Map(); // normalizedFamily -> { family, isSerif, isMono, faces: [], variants: { regular, bold, italic, boldItalic } }
  const psLookup = new Map(); // normalizedPostScript -> face

  const registerFace = (face, keyName) => {
    if (!keyName) return;
    // Skip vertical CJK "@..." variants
    if (keyName.startsWith('@')) return;

    const norm = normalizeKey(keyName);
    if (!norm) return;
    if (!familiesMap.has(norm)) {
      familiesMap.set(norm, {
        family: keyName,
        norm,
        // Font simbol tidak ditawarkan di daftar, tetapi tetap bisa diminta dengan namanya (cadangan untuk lambang & emoji).
        hidden: EXCLUDED_FAMILY_RE.test(keyName),
        isSerif: face.isSerif,
        isMono: face.isMono,
        faces: [],
        variants: { regular: null, bold: null, italic: null, boldItalic: null },
      });
    }
    const entry = familiesMap.get(norm);
    entry.faces.push(face);

    const slot = face.bold && face.italic ? 'boldItalic' : face.bold ? 'bold' : face.italic ? 'italic' : 'regular';
    const cur = entry.variants[slot];
    // Pick best matching weight for each 4-way slot (400 for regular/italic, 700 for bold/boldItalic)
    const targetWeight = face.bold ? 700 : 400;
    const score = (f) => {
      let s = Math.abs((f.weightClass || 400) - targetWeight);
      if (/\b(condensed|narrow|compressed|light|thin|semilight|black|heavy)\b/i.test(f.subfamily) && !/narrow|black/i.test(keyName)) {
        s += 250;
      }
      return s;
    };
    if (!cur || score(face) < score(cur)) {
      entry.variants[slot] = face;
    }
  };

  for (const face of loadFontFaces(searchDirs)) {
    if (face.postScript) psLookup.set(normalizeKey(face.postScript), face);
    registerFace(face, face.family);
    // Also register distinct Windows family names (e.g. "Arial Narrow", "Arial Black", "Franklin Gothic Medium")
    if (face.winFamily && normalizeKey(face.winFamily) !== normalizeKey(face.family)) {
      registerFace(face, face.winFamily);
    }
  }

  // Build ordered UI catalog list
  const popularNorms = new Map(POPULAR_FAMILIES.map((name, idx) => [normalizeKey(name), idx]));
  const popularList = [];
  const otherList = [];

  for (const entry of familiesMap.values()) {
    if (entry.hidden) continue;
    const info = {
      name: entry.family,
      category: entry.isMono ? 'monospace' : entry.isSerif ? 'serif' : 'sans-serif',
      hasBold: Boolean(entry.variants.bold || entry.variants.boldItalic),
      hasItalic: Boolean(entry.variants.italic || entry.variants.boldItalic),
      isSystem: true,
    };
    if (popularNorms.has(entry.norm)) {
      popularList.push({ ...info, _order: popularNorms.get(entry.norm) });
    } else {
      otherList.push(info);
    }
  }

  popularList.sort((a, b) => a._order - b._order);
  otherList.sort((a, b) => a.name.localeCompare(b.name));

  const standardPdfFonts = [
    { name: 'Helvetica', category: 'sans-serif', hasBold: true, hasItalic: true, isSystem: false },
    { name: 'Times Roman', category: 'serif', hasBold: true, hasItalic: true, isSystem: false },
    { name: 'Courier', category: 'monospace', hasBold: true, hasItalic: true, isSystem: false },
  ];

  cachedCatalog = {
    familiesMap,
    psLookup,
    uiFonts: {
      popular: popularList.map(({ _order, ...rest }) => rest),
      system: otherList,
      standard: standardPdfFonts,
      totalCount: popularList.length + otherList.length + standardPdfFonts.length,
    },
  };

  return cachedCatalog;
}

/**
 * Match an original PDF font name (e.g. "BCDEEE+Calibri-Bold", "TimesNewRomanPSMT", "ArialMT")
 * to the closest installed Windows TrueType font (or PDF Base-14 fallback).
 */
function matchPdfFontToCatalog(rawPdfFontName = '', hints = {}) {
  const key = `${rawPdfFontName}|${hints.serif ? 1 : 0}${hints.mono ? 1 : 0}`;
  let found = matchCache.get(key);
  if (!found) {
    found = findCatalogMatch(rawPdfFontName, hints);
    if (matchCache.size > 2000) matchCache.clear();
    matchCache.set(key, found);
  }
  return { ...found };
}

function findCatalogMatch(rawPdfFontName, hints) {
  const catalog = buildSystemFontCatalog();
  const cleaned = stripPdfSubsetPrefix(rawPdfFontName);
  const normFull = normalizeKey(cleaned);

  // 1. Exact PostScript name match against installed Windows fonts!
  if (normFull && catalog.psLookup.has(normFull) && !EXCLUDED_FAMILY_RE.test(catalog.psLookup.get(normFull).family)) {
    const face = catalog.psLookup.get(normFull);
    const chosenFamily =
      face.winFamily && catalog.familiesMap.has(normalizeKey(face.winFamily)) && /narrow|black|medium|semibold|light|thin|demi|condensed/i.test(face.winFamily)
        ? face.winFamily
        : face.family;
    return {
      fontFamily: chosenFamily,
      matchedExact: true,
      originalPdfFont: cleaned,
    };
  }

  // 2. Strip trailing style suffixes (-Bold, -Italic, MT, PSMT, Regular, etc.) and match family name
  const baseStr = cleaned
    .replace(/[-_, ]*(bolditalic|boldoblique|bold|italic|oblique|regular|roman|normal|medium|semibold|demibold|light|thin|psmt|ps|mt)+$/gi, '')
    .trim();
  const normBase = normalizeKey(baseStr || cleaned);

  // "Calibri-Light" memang keluarga Calibri, tetapi ketebalannya lain: jangan mengaku persis.
  const otherWeight = /light|thin|medium|semi|demi|black|heavy|condensed|narrow/i.test(cleaned.slice(baseStr.length));

  if (normBase && catalog.familiesMap.has(normBase) && !catalog.familiesMap.get(normBase).hidden) {
    return {
      fontFamily: catalog.familiesMap.get(normBase).family,
      matchedExact: !otherWeight,
      originalPdfFont: cleaned,
    };
  }

  // 3. Prefix/substring match on installed Windows families (handles e.g. "Calibri-Bold" -> "Calibri", "SegoeUI" -> "Segoe UI")
  if (normBase && normBase.length >= 4) {
    let bestMatch = null;
    for (const [k, entry] of catalog.familiesMap.entries()) {
      if (entry.hidden) continue;
      if (k === normBase || normFull.startsWith(k) || k.startsWith(normBase)) {
        if (!bestMatch || k.length > bestMatch.norm.length) {
          bestMatch = entry;
        }
      }
    }
    if (bestMatch) {
      return {
        fontFamily: bestMatch.family,
        matchedExact: false, // hanya awal namanya yang sama, mis. "Century" dan "Century Gothic"
        originalPdfFont: cleaned,
      };
    }
  }

  // 4. Metric-compatible alias table (e.g. ArialMT -> Arial, TimesNewRoman -> Times New Roman, Carlito -> Calibri)
  for (const rule of PDF_FONT_ALIASES) {
    if (rule.re.test(normBase) || rule.re.test(normFull)) {
      for (const target of rule.targets) {
        const tn = normalizeKey(target);
        if (catalog.familiesMap.has(tn)) {
          return {
            fontFamily: catalog.familiesMap.get(tn).family,
            matchedExact: false,
            originalPdfFont: cleaned,
          };
        }
        if (['helvetica', 'timesroman', 'courier'].includes(tn)) {
          return {
            fontFamily: target,
            matchedExact: false,
            originalPdfFont: cleaned,
          };
        }
      }
    }
  }

  // 5. Fallback by serif/mono classification using high-quality Windows defaults
  if (hints.mono) {
    const f = catalog.familiesMap.get('couriernew')?.family || catalog.familiesMap.get('consolas')?.family || 'Courier';
    return { fontFamily: f, matchedExact: false, originalPdfFont: cleaned };
  }
  if (hints.serif) {
    const f = catalog.familiesMap.get('timesnewroman')?.family || catalog.familiesMap.get('georgia')?.family || 'Times Roman';
    return { fontFamily: f, matchedExact: false, originalPdfFont: cleaned };
  }
  const f = catalog.familiesMap.get('arial')?.family || catalog.familiesMap.get('calibri')?.family || 'Helvetica';
  return { fontFamily: f, matchedExact: false, originalPdfFont: cleaned };
}

/**
 * Resolve a requested fontFamily + bold + italic into either a concrete Windows TTF/OTF/TTC face
 * (with syntheticBold / syntheticItalic flags when the family lacks that dedicated variant)
 * or a built-in PDF Base-14 font name.
 */
function resolveFontDescriptor(fontFamily = 'Arial', bold = false, italic = false) {
  const catalog = buildSystemFontCatalog();
  const norm = normalizeKey(fontFamily);

  // Explicit built-in PDF Base-14 fonts
  if (norm === 'helvetica') {
    const pdfName = bold && italic ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : italic ? 'Helvetica-Oblique' : 'Helvetica';
    return { kind: 'builtin', pdfFontName: pdfName, family: 'Helvetica', syntheticBold: false, syntheticItalic: false };
  }
  if (norm === 'times' || norm === 'timesroman') {
    const pdfName = bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
    return { kind: 'builtin', pdfFontName: pdfName, family: 'Times Roman', syntheticBold: false, syntheticItalic: false };
  }
  if (norm === 'courier') {
    const pdfName = bold && italic ? 'Courier-BoldOblique' : bold ? 'Courier-Bold' : italic ? 'Courier-Oblique' : 'Courier';
    return { kind: 'builtin', pdfFontName: pdfName, family: 'Courier', syntheticBold: false, syntheticItalic: false };
  }

  let entry = catalog.familiesMap.get(norm);
  if (!entry) {
    const matched = matchPdfFontToCatalog(fontFamily, {});
    entry = catalog.familiesMap.get(normalizeKey(matched.fontFamily));
  }

  if (entry) {
    const v = entry.variants;
    let chosen = null;
    let syntheticBold = false;
    let syntheticItalic = false;

    if (bold && italic) {
      if (v.boldItalic) {
        chosen = v.boldItalic;
      } else if (v.bold) {
        chosen = v.bold;
        syntheticItalic = true;
      } else if (v.italic) {
        chosen = v.italic;
        syntheticBold = true;
      } else {
        chosen = v.regular || entry.faces[0];
        syntheticBold = true;
        syntheticItalic = true;
      }
    } else if (bold) {
      if (v.bold) {
        chosen = v.bold;
      } else {
        chosen = v.regular || entry.faces[0];
        syntheticBold = true;
      }
    } else if (italic) {
      if (v.italic) {
        chosen = v.italic;
      } else {
        chosen = v.regular || entry.faces[0];
        syntheticItalic = true;
      }
    } else {
      chosen = v.regular || v.bold || v.italic || v.boldItalic || entry.faces[0];
    }

    if (chosen) {
      return {
        kind: 'truetype',
        family: entry.family,
        filePath: chosen.filePath,
        subfontIndex: chosen.subfontIndex || 0,
        postScript: chosen.postScript || entry.family,
        syntheticBold,
        syntheticItalic,
      };
    }
  }

  // Final fallback to Base-14 Helvetica
  const pdfName = bold && italic ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : italic ? 'Helvetica-Oblique' : 'Helvetica';
  return { kind: 'builtin', pdfFontName: pdfName, family: 'Helvetica', syntheticBold: false, syntheticItalic: false };
}

function getAvailableFontsForUI() {
  return buildSystemFontCatalog().uiFonts;
}

module.exports = {
  buildSystemFontCatalog,
  getAvailableFontsForUI,
  matchPdfFontToCatalog,
  resolveFontDescriptor,
  stripPdfSubsetPrefix,
};
