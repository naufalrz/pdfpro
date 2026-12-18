// ============================================================================
// CARI DI BANYAK FILE — kata dicari di semua PDF dalam folder pilihan. Hasil setiap file dikirim begitu
// ditemukan, jadi daftar sudah bisa dibaca dan diklik selagi pencarian berjalan.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const core = require('./pdf-core');
const { buildTextLayer, buildOverlayLayer, buildSearchPattern, findText, stripAccents } = require('./pdf-text-layer');

const MAX_FILES = 20000;
const MAX_MATCHES = 5000;
const MAX_PER_FILE = 200;
const MAX_DEPTH = 40;
// Jarak antarkabar harus di atas pembatas kabar di engine-host, supaya tidak ada hasil yang terbuang di jalan.
const REPORT_EVERY_MS = 80;
const SKIPPED_FOLDERS = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git']);

const byName = (a, b) => a.name.localeCompare(b.name, 'id', { numeric: true, sensitivity: 'base' });

/** Semua PDF di tempat yang dipilih, tanpa pengulangan. Tautan folder tidak diikuti supaya tidak berputar-putar. */
function listPdfs(places, subfolders) {
  const files = new Map();
  const unreadable = [];
  const add = (filePath) => {
    const full = path.resolve(filePath);
    const key = full.toLowerCase();
    if (/\.pdf$/i.test(full) && !files.has(key) && files.size < MAX_FILES) files.set(key, full);
  };
  const walk = (folder, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true }).sort(byName);
    } catch {
      unreadable.push(folder);
      return;
    }
    for (const entry of entries) if (entry.isFile()) add(path.join(folder, entry.name));
    if (!subfolders || depth >= MAX_DEPTH) return;
    for (const entry of entries) if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name.toLowerCase())) walk(path.join(folder, entry.name), depth + 1);
  };
  for (const place of places) {
    let isFolder;
    try {
      isFolder = fs.statSync(place).isDirectory();
    } catch {
      unreadable.push(place);
      continue;
    }
    if (isFolder) walk(path.resolve(place), 0);
    else add(place);
  }
  return { files: [...files.values()], unreadable, tooMany: files.size >= MAX_FILES };
}

/** Buka dengan password pertama yang cocok. */
function openWithAny(mupdf, filePath, passwords) {
  let refused = null;
  for (const password of ['', ...passwords]) {
    try {
      return { pdfDoc: core.openAuthenticatedPdf(mupdf, filePath, password), password };
    } catch (err) {
      if (!String(err?.code).startsWith('PASSWORD')) throw err;
      refused = err;
    }
  }
  throw refused;
}

const PROPERTIES = [['title', 'info:Title'], ['subject', 'info:Subject'], ['keywords', 'info:Keywords'], ['author', 'info:Author']];

/** Teks di luar isi halaman: nama file, properti, dan daftar isi. */
function otherTexts(pdfDoc, filePath) {
  const texts = [{ kind: 'name', pageIndex: 0, text: path.basename(filePath, path.extname(filePath)) }];
  for (const [kind, key] of PROPERTIES) texts.push({ kind, pageIndex: 0, text: pdfDoc.getMetaData(key) || '' });
  const walk = (items) => {
    for (const item of items) {
      texts.push({ kind: 'bookmark', pageIndex: item.pageIndex, text: item.title });
      walk(item.children);
    }
  };
  walk(core.readOutline(pdfDoc));
  return texts.filter((t) => t.text);
}

/** Isi komentar yang tidak tergambar di halaman; kotak teks sudah ikut terbaca lewat buildOverlayLayer(). */
function commentTexts(page, pageIndex) {
  return page
    .getAnnotations()
    .filter((annot) => annot.getType() !== 'FreeText')
    .map((annot) => ({ kind: 'comment', pageIndex, text: annot.getContents() }))
    .filter((t) => t.text);
}

function searchFile(mupdf, filePath, { pattern, ignoreAccents, everywhere, passwords, room }) {
  const { pdfDoc, password } = openWithAny(mupdf, filePath, passwords);
  const limit = Math.min(MAX_PER_FILE, room);
  const matches = [];
  let total = 0;
  /** `first`: nomor temuan pertama di halaman itu. Pembaca memakai nomor yang sama untuk langsung menuju temuannya. */
  const look = ({ kind, pageIndex, text }, first = 0) => {
    const found = findText(text, pattern, { ignoreAccents, context: 70 });
    total += found.length;
    found.slice(0, Math.max(0, limit - matches.length)).forEach((m, i) => matches.push({ kind, pageIndex, nth: first + i, before: m.before, text: m.text, after: m.after }));
    return found.length;
  };
  try {
    if (everywhere) for (const item of otherTexts(pdfDoc, filePath)) look(item);
    const pageCount = pdfDoc.countPages();
    let readable = 0;
    let damaged = 0;
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(pageIndex);
        const { text } = buildTextLayer(page);
        const overlay = buildOverlayLayer(mupdf, pdfDoc, pageIndex).text;
        if (text || overlay) readable++;
        const inContent = look({ kind: 'text', pageIndex, text });
        look({ kind: 'text', pageIndex, text: overlay }, inContent);
        if (everywhere) for (const item of commentTexts(page, pageIndex)) look(item);
      } catch {
        damaged++; // satu halaman rusak tidak menghentikan halaman lainnya
      } finally {
        core.destroyQuietly(page);
      }
    }
    return { filePath, password, pageCount, readable, damaged, total, matches };
  } finally {
    core.destroyQuietly(pdfDoc);
  }
}

/**
 * @param payload
 *   places      folder dan file yang dicari
 *   query, caseSensitive, wholeWord, regex, ignoreAccents
 *   subfolders  folder di dalamnya ikut dicari
 *   everywhere  nama file, properti, daftar isi, dan komentar ikut dicari
 *   passwords   dicoba untuk file yang terkunci
 * Selama berjalan, `progress.found` berisi file yang baru saja ditemukan.
 */
async function searchFiles(payload = {}, onProgress) {
  const { places = [], query = '', caseSensitive = false, wholeWord = false, regex = false, ignoreAccents = true, subfolders = true, everywhere = true, passwords = [] } = payload;
  try {
    const wanted = String(query);
    if (!wanted.trim()) throw Object.assign(new Error('Isi kata yang dicari.'), { code: 'EMPTY_QUERY' });
    const pattern = buildSearchPattern(ignoreAccents && !regex ? [...wanted].map(stripAccents).join('') : wanted, { caseSensitive, wholeWord, regex });
    const { files, unreadable, tooMany } = listPdfs(places, subfolders);
    if (!files.length) throw Object.assign(new Error(unreadable.length ? 'Folder atau file itu tidak bisa dibaca.' : 'Tidak ada file PDF di tempat yang dipilih.'), { code: 'NO_FILES' });

    const mupdf = await core.getMuPDF();
    const tries = [...new Set(passwords.map(String).filter(Boolean))];
    const found = [];
    const skipped = [];
    const noText = [];
    let matchCount = 0;
    let pageCount = 0;
    let shown = 0;
    let fresh = [];
    let reportedAt = 0;
    for (const [i, filePath] of files.entries()) {
      const now = performance.now();
      if (onProgress && now - reportedAt >= REPORT_EVERY_MS) {
        reportedAt = now;
        onProgress({ current: i, total: files.length, message: `${i} dari ${files.length}: ${path.basename(filePath)}`, found: fresh });
        fresh = [];
        await new Promise(setImmediate);
      }
      let result;
      try {
        result = searchFile(mupdf, filePath, { pattern, ignoreAccents, everywhere, passwords: tries, room: MAX_MATCHES - shown });
      } catch (err) {
        skipped.push({ filePath, code: err?.code || 'INVALID', error: err?.code ? err.message : 'File rusak dan tidak bisa dibaca.' });
        continue;
      }
      pageCount += result.pageCount;
      if (result.pageCount && !result.readable) noText.push({ filePath, password: result.password });
      if (result.damaged) skipped.push({ filePath, code: 'PAGES', error: `${result.damaged} halaman rusak dan dilewati.` });
      if (!result.total) continue;
      matchCount += result.total;
      shown += result.matches.length;
      const entry = { filePath, fileName: path.basename(filePath), folder: path.dirname(filePath), password: result.password, pageCount: result.pageCount, total: result.total, matches: result.matches };
      found.push(entry);
      fresh.push(entry);
    }
    return { ok: true, files: found, matchCount, searched: files.length - skipped.filter((s) => s.code !== 'PAGES').length, fileCount: files.length, pageCount, truncated: shown < matchCount, tooMany, noText, skipped, unreadable };
  } catch (err) {
    return core.failure(err, 'Pencarian gagal.');
  }
}

const PLACE_NAMES = { name: 'Nama file', title: 'Judul', subject: 'Subjek', keywords: 'Kata kunci', author: 'Penulis', bookmark: 'Daftar isi', comment: 'Komentar', text: 'Isi halaman' };
const PAGELESS = new Set(['name', 'title', 'subject', 'keywords', 'author']);

/** Simpan hasil pencarian sebagai tabel Excel: satu baris per temuan, nama filenya bisa diklik. */
async function exportSearchResults({ query = '', files = [], outputPath } = {}) {
  try {
    if (!outputPath) throw new Error('Tentukan tempat menyimpan daftarnya.');
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Hasil pencarian', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: 'File', key: 'file', width: 38 },
      { header: 'Halaman', key: 'page', width: 10 },
      { header: 'Ditemukan di', key: 'kind', width: 14 },
      { header: `Kalimat dengan "${query}"`, key: 'text', width: 90 },
      { header: 'Folder', key: 'folder', width: 60 },
    ];
    sheet.getRow(1).font = { bold: true };
    sheet.autoFilter = 'A1:E1';
    for (const file of files) {
      for (const m of file.matches) {
        const row = sheet.addRow({ page: PAGELESS.has(m.kind) ? null : m.pageIndex + 1, kind: PLACE_NAMES[m.kind] || '', folder: file.folder });
        row.getCell('file').value = { text: file.fileName, hyperlink: pathToFileURL(file.filePath).href };
        row.getCell('file').font = { color: { argb: 'FF1D4ED8' }, underline: true };
        const parts = [[m.before, false], [m.text, true], [m.after, false]].filter(([text]) => text);
        row.getCell('text').value = { richText: parts.map(([text, bold]) => ({ text, font: bold ? { bold: true, color: { argb: 'FFB45309' } } : {} })) };
        row.getCell('text').alignment = { wrapText: true, vertical: 'top' };
        for (const key of ['file', 'page', 'kind', 'folder']) row.getCell(key).alignment = { vertical: 'top' };
      }
    }
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    core.writeFileAtomically(outputPath, bytes);
    return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: bytes.length };
  } catch (err) {
    return core.failure(err, 'Daftar hasil gagal disimpan.');
  }
}

module.exports = { searchFiles, exportSearchResults };
