// Pengujian pencarian di banyak file: folder, password, file bermasalah, dan daftar Excel-nya.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const core = require('../src/main/pdf-core');
const { searchFiles, readAhead, exportSearchResults } = require('../src/main/pdf-search-engine');
const { openTextStore, sweep } = require('../src/main/text-store');
const searchService = require('../src/main/search-service');
const session = require('../src/main/pdf-session-engine');
const { fillAndCreateFormFields } = require('../src/main/pdf-forms-engine');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}
const ok = (r) => {
  assert.equal(r.ok, true, r.error);
  return r;
};

(async () => {
  const mupdf = await core.getMuPDF();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-cari-'));
  const p = (...parts) => {
    const full = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return full;
  };
  /** pages: [baris teks, …] per halaman. */
  function makePdf(target, pages, { title = '', outline = [], notes = [], save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const quote = (s) => s.replace(/[()\\]/g, '\\$&').replace(/[\x80-\xff]/g, (c) => `\\${c.charCodeAt(0).toString(8)}`);
    for (const lines of pages) {
      const ops = lines.map((line, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${quote(line)}) Tj ET`).join('\n');
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font } }), ops));
    }
    if (title) doc.setMetaData('info:Title', title);
    const it = doc.outlineIterator();
    for (const [text, page] of outline) it.insert({ title: text, uri: `#page=${page}`, open: true });
    for (const [pageIndex, text] of notes) {
      const annot = doc.loadPage(pageIndex).createAnnotation('Text');
      annot.setRect([100, 100, 120, 120]);
      annot.setContents(text);
      annot.update();
    }
    fs.writeFileSync(target, doc.saveToBuffer(save).asUint8Array());
    doc.destroy();
    return target;
  }

  const arsip = p('arsip', 'x').slice(0, -2);
  makePdf(p('arsip', 'Surat 2.pdf'), [['Surat biasa tanpa nomor.'], ['Nomor kontrak 045/SPK/2026 dan kontrak lama.', 'KONTRAK baru']]);
  makePdf(p('arsip', 'Surat 10.pdf'), [['Tidak ada apa-apa di sini.']], { title: 'Daftar kontrak kebun', outline: [['Lampiran kontrak', 1]], notes: [[0, 'Cek lagi kontrak ini sebelum rapat']] });
  makePdf(p('arsip', 'lama', 'Berita acara.pdf'), [['Para pihak menyetujui per-', 'janjian ini tanpa syarat.'], ['Andr\xe9 menandatangani kontraktor.']]);
  makePdf(p('arsip', 'lama', 'Rahasia.pdf'), [['Kontrak rahasia']], { save: 'compress,encrypt=aes-256,user-password=buka123,owner-password=tuan' });
  fs.writeFileSync(p('arsip', 'rusak.pdf'), 'ini bukan PDF kontrak');
  fs.writeFileSync(p('arsip', 'catatan.txt'), 'kontrak');
  {
    const doc = new mupdf.PDFDocument();
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 40], false);
    px.clear(240);
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Im1: doc.addImage(new mupdf.Image(px.asPNG())) } }), 'q 595 0 0 842 0 0 cm /Im1 Do Q'));
    fs.writeFileSync(p('arsip', 'Hasil scan.pdf'), doc.saveToBuffer('compress').asUint8Array());
    doc.destroy();
  }
  const names = (r) => r.files.map((f) => f.fileName);

  console.log('Menguji pencarian di banyak file...');

  await test('Satu folder: halaman, urutan temuan, dan potongan kalimatnya benar; file bukan PDF diabaikan', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak', everywhere: false }));
    assert.deepEqual(names(r), ['Surat 2.pdf', 'Berita acara.pdf']);
    assert.deepEqual(r.files[0].matches.map((m) => [m.kind, m.pageIndex, m.nth, m.text]), [['text', 1, 0, 'kontrak'], ['text', 1, 1, 'kontrak'], ['text', 1, 2, 'KONTRAK']]);
    assert.deepEqual([r.files[0].matches[0].before, r.files[0].matches[0].after.slice(0, 17)], ['Nomor ', ' 045/SPK/2026 dan']);
    assert.deepEqual([r.fileCount, r.searched, r.matchCount, r.truncated], [6, 4, 4, false]);
  });

  await test('Nama file, judul, daftar isi, dan komentar ikut dicari, dan bisa dimatikan', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak', subfolders: false }));
    assert.deepEqual(r.files.find((f) => f.fileName === 'Surat 10.pdf').matches.map((m) => m.kind), ['title', 'bookmark', 'comment']);
    const byFileName = ok(await searchFiles({ places: [arsip], query: 'berita acara' }));
    assert.deepEqual(byFileName.files.map((f) => [f.fileName, f.matches[0].kind]), [['Berita acara.pdf', 'name']]);
  });

  await test('Subfolder bisa dilewati, dan file yang dipilih dua kali hanya dicari sekali', async () => {
    const top = ok(await searchFiles({ places: [arsip], query: 'kontrak', subfolders: false, everywhere: false }));
    assert.deepEqual(names(top), ['Surat 2.pdf']);
    const file = path.join(arsip, 'Surat 2.pdf');
    const twice = ok(await searchFiles({ places: [file, arsip, file.toUpperCase()], query: '045', subfolders: false, everywhere: false }));
    assert.deepEqual(names(twice), ['Surat 2.pdf']);
    assert.equal(twice.fileCount, 4);
  });

  await test('File terkunci, rusak, dan hasil scan dilaporkan; password yang cocok membukanya', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak' }));
    assert.deepEqual(r.skipped.map((s) => [path.basename(s.filePath), s.code]), [['rusak.pdf', 'INVALID'], ['Rahasia.pdf', 'PASSWORD_REQUIRED']]);
    assert.deepEqual(r.noText.map((s) => path.basename(s.filePath)), ['Hasil scan.pdf']);
    const open = ok(await searchFiles({ places: [arsip], query: 'kontrak', passwords: ['salah', 'buka123'], everywhere: false }));
    const secret = open.files.find((f) => f.fileName === 'Rahasia.pdf');
    assert.deepEqual([secret.password, secret.total], ['buka123', 1]);
    assert.deepEqual(open.skipped.map((s) => s.code), ['INVALID']);
  });

  await test('Isian formulir dan kotak teks ikut dicari, dengan nomor temuan yang sama seperti di pembaca', async () => {
    const at = (yNorm) => ({ pageIndex: 0, xNorm: 0.1, yNorm, wNorm: 0.5, hNorm: 0.04 });
    const plain = makePdf(p('isian', 'kosong.pdf'), [['Nama pemohon: Zulkarnain']]);
    const file = p('isian', 'terisi.pdf');
    ok(await fillAndCreateFormFields({ filePath: plain, outputPath: file, newFields: [{ kind: 'text', name: 'nama', value: 'Zulkarnain Hakim', ...at(0.3) }, { kind: 'comb', name: 'nik', maxLength: 16, value: '3273012345678901', ...at(0.4) }] }));
    const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
    ok(await session.sessionAnnotate({ sessionId, actions: [{ action: 'create', spec: { type: 'freetext', contents: 'Persetujuan direksi untuk Zulkarnain', ...at(0.6) } }] }));
    ok(await session.sessionSave({ sessionId }));
    for (const everywhere of [false, true]) {
      const [found] = ok(await searchFiles({ places: [file], query: 'zulkarnain', everywhere })).files;
      assert.deepEqual(found.matches.map((m) => [m.kind, m.pageIndex, m.nth]), [['text', 0, 0], ['text', 0, 1], ['text', 0, 2]]);
      const reader = ok(await session.sessionSearch({ sessionId, query: 'zulkarnain' })).matches;
      assert.deepEqual(reader.map((m) => m.before.trim()), ['Nama pemohon:', 'Persetujuan direksi untuk', 'Persetujuan direksi untuk Zulkarnain']);
      found.matches.forEach((m) => assert.equal(m.before, reader[m.nth].before, `temuan ke-${m.nth + 1}`));
    }
    await session.sessionClose({ sessionId });
    for (const query of ['direksi', '3273012345678901']) assert.equal(ok(await searchFiles({ places: [file], query })).matchCount, 1, query);
  });

  await test('Kata utuh, huruf besar kecil, aksen, kata terpenggal, dan pola', async () => {
    const hits = async (query, options = {}) => ok(await searchFiles({ places: [arsip], query, everywhere: false, ...options })).files.flatMap((f) => f.matches.map((m) => m.text));
    assert.deepEqual(await hits('kontrak', { wholeWord: true }), ['kontrak', 'kontrak', 'KONTRAK']);
    assert.deepEqual(await hits('KONTRAK', { caseSensitive: true }), ['KONTRAK']);
    assert.deepEqual(await hits('andre'), ['Andr\xe9']);
    assert.deepEqual(await hits('perjanjian'), ['per- janjian']);
    assert.deepEqual(await hits('\\d{3}/SPK/\\d{4}', { regex: true }), ['045/SPK/2026']);
    const wrong = await searchFiles({ places: [arsip], query: '(', regex: true });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /Pola regex tidak valid/);
  });

  await test('Permintaan kosong, folder kosong, dan folder yang hilang dijelaskan', async () => {
    const blank = p('kosong', 'x').slice(0, -2);
    assert.equal((await searchFiles({ places: [arsip], query: '  ' })).code, 'EMPTY_QUERY');
    assert.match((await searchFiles({ places: [blank], query: 'a' })).error, /Tidak ada file PDF/);
    assert.match((await searchFiles({ places: [path.join(root, 'tidak-ada')], query: 'a' })).error, /tidak bisa dibaca/);
    const partly = ok(await searchFiles({ places: [path.join(root, 'tidak-ada'), arsip], query: '045' }));
    assert.equal(partly.unreadable.length, 1);
  });

  await test('Hasil datang bertahap dan lengkap, dan hasil yang terlalu banyak dibatasi per file', async () => {
    const many = p('banyak', 'x').slice(0, -2);
    for (let i = 1; i <= 60; i++) makePdf(p('banyak', `${i}.pdf`), Array.from({ length: 8 }, () => Array.from({ length: i === 1 ? 35 : 2 }, (_, k) => `baris ${k} kata sama`)));
    const steps = [];
    // Kabarnya berjarak minimal 80 ms. Jamnya dijalankan dari sini, 30 ms per file, supaya hasil uji tidak bergantung pada cepatnya komputer.
    const { now } = performance;
    const { openAuthenticatedPdf } = core;
    let clock = 1000;
    performance.now = () => clock;
    core.openAuthenticatedPdf = (...args) => ((clock += 30), openAuthenticatedPdf(...args));
    let r;
    try {
      r = ok(await searchFiles({ places: [many], query: 'sama', everywhere: false }, (step) => steps.push(step)));
    } finally {
      performance.now = now;
      core.openAuthenticatedPdf = openAuthenticatedPdf;
    }
    assert.deepEqual(names(r), Array.from({ length: 60 }, (_, i) => `${i + 1}.pdf`));
    assert.deepEqual([r.files[0].total, r.files[0].matches.length, r.truncated], [280, 200, true]);
    assert.equal(r.matchCount, 280 + 59 * 16);
    assert.deepEqual(steps.map((s) => s.current), Array.from({ length: 20 }, (_, i) => i * 3), 'kabar pertama langsung, berikutnya setiap tiga file');
    const early = steps.flatMap((s) => s.found);
    assert.ok(early.length === 57 && early.every((f, i) => f === r.files[i]), 'kabar bertahap = awal dari hasil akhirnya, tanpa pengulangan');
    assert.equal(steps.at(-1).message, '57 dari 60: 58.pdf');
  });

  // ---- Isi file yang diingat di antara pencarian ----
  let storeNumber = 0;
  const newStore = () => ({ dir: p(`simpanan-${++storeNumber}`, 'x').slice(0, -2), key: crypto.randomBytes(32).toString('base64') });
  /** Hasil sebuah pencarian beserta nama PDF yang benar-benar dibuka untuk mendapatkannya. */
  async function counted(payload, search = searchFiles) {
    const { openAuthenticatedPdf } = core;
    const opened = new Set();
    core.openAuthenticatedPdf = (...args) => (opened.add(path.basename(args[1])), openAuthenticatedPdf(...args));
    try {
      return { result: ok(await search(payload)), opened: [...opened].sort() };
    } finally {
      core.openAuthenticatedPdf = openAuthenticatedPdf;
    }
  }
  const secrets = ['Rahasia.pdf', 'rusak.pdf']; // terkunci dan rusak: selalu dibaca lagi

  await test('Pencarian kedua di arsip yang sama memberi hasil yang persis sama tanpa membuka PDF-nya lagi', async () => {
    const cache = newStore();
    const wanted = [{ query: 'kontrak' }, { query: 'perjanjian', everywhere: false }, { query: '045', subfolders: false }, { query: 'andre', ignoreAccents: false }, { query: 'KONTRAK', caseSensitive: true }];
    const plain = [];
    for (const options of wanted) plain.push(ok(await searchFiles({ places: [arsip], ...options })));
    const first = await counted({ places: [arsip], ...wanted[0], cache });
    assert.deepEqual(first.result, plain[0]);
    assert.equal(first.opened.length, 6);
    for (const [i, options] of wanted.entries()) {
      const again = await counted({ places: [arsip], ...options, cache });
      assert.deepEqual(again.result, plain[i], options.query);
      assert.deepEqual(again.opened, secrets.filter((name) => options.subfolders !== false || name !== 'Rahasia.pdf'), options.query);
    }
  });

  await test('File berpassword dan file rusak tidak pernah disimpan, dan isi simpanannya tidak terbaca', async () => {
    const cache = newStore();
    const payload = { places: [arsip], query: 'kontrak', passwords: ['buka123'], cache };
    assert.ok(names((await counted(payload)).result).includes('Rahasia.pdf'));
    const again = await counted(payload);
    assert.deepEqual(again.opened, secrets);
    assert.ok(names(again.result).includes('Rahasia.pdf'));
    const kept = fs.readdirSync(cache.dir);
    assert.equal(kept.length, 4, 'enam PDF, dikurangi yang terkunci dan yang rusak');
    for (const name of kept) {
      assert.match(name, /^[0-9a-f]{40}\.isi$/, 'nama filenya tidak menyebut dokumennya');
      assert.doesNotMatch(fs.readFileSync(path.join(cache.dir, name)).toString('latin1'), /kontrak|Surat|others|pages/i);
    }
  });

  await test('Hanya file yang baru atau berubah yang dibaca lagi', async () => {
    const cache = newStore();
    const folder = p('berubah', 'x').slice(0, -2);
    for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) makePdf(p('berubah', name), [['kebun lama']]);
    const search = (query) => counted({ places: [folder], query, everywhere: false, cache });
    assert.equal((await search('lama')).result.matchCount, 3);
    makePdf(p('berubah', 'b.pdf'), [['kebun baru dengan isi lain']]);
    makePdf(p('berubah', 'd.pdf'), [['kebun baru']]);
    const { mtimeMs } = fs.statSync(p('berubah', 'c.pdf'));
    fs.utimesSync(p('berubah', 'c.pdf'), new Date(), new Date(mtimeMs + 5000)); // ukurannya sama, waktu ubahnya tidak
    const next = await search('baru');
    assert.deepEqual([names(next.result), next.opened], [['b.pdf', 'd.pdf'], ['b.pdf', 'c.pdf', 'd.pdf']]);
    assert.deepEqual((await search('lama')).opened, []);
    fs.renameSync(p('berubah', 'a.pdf'), p('berubah', 'e.pdf'));
    assert.deepEqual((await search('lama')).opened, ['e.pdf']);
  });

  await test('Simpanan yang rusak, terpotong, tertukar, atau dari kunci lain diabaikan dan ditulis ulang', async () => {
    const cache = newStore();
    const folder = p('rusak', 'x').slice(0, -2);
    for (let i = 1; i <= 4; i++) makePdf(p('rusak', `${i}.pdf`), [[`isi nomor ${i}`]]);
    const search = (use = cache) => counted({ places: [folder], query: 'nomor', everywhere: false, cache: use });
    const plain = (await search()).result;
    const kept = fs.readdirSync(cache.dir).map((name) => path.join(cache.dir, name));
    const bytes = fs.readFileSync(kept[0]);
    bytes[bytes.length >> 1] ^= 1;
    fs.writeFileSync(kept[0], bytes);
    fs.writeFileSync(kept[1], '');
    fs.copyFileSync(kept[3], kept[2]);
    const mended = await search();
    assert.deepEqual([mended.result, mended.opened.length], [plain, 3]);
    assert.deepEqual((await search()).opened, []);
    const other = await search({ ...cache, key: crypto.randomBytes(32).toString('base64') });
    assert.deepEqual([other.result, other.opened.length], [plain, 4]);

    // Satu catatan yang tidak bisa ditulis tidak menghentikan penyimpanan file berikutnya.
    fs.rmSync(kept[0]);
    fs.mkdirSync(kept[0]);
    makePdf(p('rusak', '5.pdf'), [['isi nomor 5']]);
    const stuck = await search();
    assert.deepEqual([stuck.result.matchCount, (await search()).opened.length], [5, 1]);
  });

  await test('Simpanan dibatasi: berhenti menambah di batasnya, dan yang lama tidak dipakai dibuang', async () => {
    const { dir, key } = newStore();
    const stat = { size: 1, mtimeMs: 1 };
    const content = { pages: [crypto.randomBytes(3000).toString('base64')] };
    const store = openTextStore({ dir, key, maxBytes: 10000 });
    for (const name of ['1', '2', '3', '4']) store.put(name, stat, content);
    assert.deepEqual(['1', '2', '3', '4'].map((name) => store.has(name)), [true, true, true, false], 'yang keempat melewati batas');

    const age = (name, days) => {
      const before = new Set(fs.readdirSync(dir));
      openTextStore({ dir, key }).put(name, stat, content);
      const file = fs.readdirSync(dir).find((n) => !before.has(n)) || assert.fail(name);
      const when = new Date(Date.now() - days * 24 * 3600 * 1000);
      fs.utimesSync(path.join(dir, file), when, when);
    };
    for (const [name, days] of [['lima minggu', 35], ['tiga minggu', 21], ['seminggu', 7]]) age(name, days);
    await sweep(dir);
    const has = (name) => store.has(name);
    assert.deepEqual(['lima minggu', 'tiga minggu', 'seminggu', '1'].map(has), [false, true, true, true]);
    assert.ok(store.get('tiga minggu', stat), 'yang dibaca lagi dianggap baru dipakai');
    await sweep(dir, { maxBytes: 14000 });
    assert.deepEqual([has('tiga minggu'), has('seminggu'), fs.readdirSync(dir).length], [true, false, 4]);
  });

  await test('Simpanan yang dikosongkan selagi mencari tidak terisi lagi, dan pencariannya tetap selesai', async () => {
    const cache = newStore();
    const { openAuthenticatedPdf } = core;
    let opened = 0;
    core.openAuthenticatedPdf = (...args) => {
      if (++opened === 3) fs.rmSync(cache.dir, { recursive: true, force: true });
      return openAuthenticatedPdf(...args);
    };
    try {
      assert.deepEqual(names(ok(await searchFiles({ places: [arsip], query: 'kontrak', everywhere: false, cache }))), ['Surat 2.pdf', 'Berita acara.pdf']);
    } finally {
      core.openAuthenticatedPdf = openAuthenticatedPdf;
    }
    assert.equal(fs.existsSync(cache.dir), false);
  });

  await test('File yang belum tersimpan dibaca bersama dari belakang; hasilnya sama, dan pembantunya berhenti bersama pencariannya', async () => {
    const folder = path.join(root, 'banyak');
    const cache = newStore();
    const calls = [];
    const cancelled = [];
    let tidied = 0;
    const context = {
      searchCache: { access: async () => cache, tidy: () => tidied++ },
      cancelJob: (jobId) => cancelled.push(jobId),
      callJob: async (api, request, options) => {
        calls.push([api, options.jobId]);
        if (api === 'searchInFiles') return searchFiles(request, options.onProgress);
        calls.at(-1).push(request.files.map((f) => path.basename(f)));
        assert.equal(options.background, true);
        return readAhead(request);
      },
      helpers: 2,
    };
    const steps = [];
    const plain = ok(await searchFiles({ places: [folder], query: 'sama' }));
    assert.deepEqual(ok(await searchService.searchFiles({ places: [folder], query: 'sama' }, (step) => steps.push(step), context)), plain);
    assert.ok(steps.length && steps.every((step) => !('missing' in step)), 'daftar file yang belum tersimpan tidak ikut dikirim ke jendela');
    assert.deepEqual(calls.slice(0, 3).map(([api, , files]) => [api, files]), [['searchInFiles', undefined], ['readAhead', ['58.pdf', '59.pdf', '60.pdf']], ['readAhead', ['55.pdf', '56.pdf', '57.pdf']]]);
    const ids = [...new Set(calls.filter(([api]) => api === 'readAhead').map(([, id]) => id))];
    assert.equal(ids.length, 2);
    assert.deepEqual(cancelled, ids);
    assert.equal(tidied, 1);
    assert.equal(fs.readdirSync(cache.dir).length, 60);

    calls.length = 0;
    const again = await counted({ places: [folder], query: 'sama' }, (payload) => searchService.searchFiles(payload, null, context));
    assert.deepEqual([again.result, again.opened, calls.length], [plain, [], 1], 'semuanya sudah tersimpan: tanpa pembantu');

    // Batas simpanan berlaku untuk semua giliran pembantunya bersama, dan pembantu yang gagal tidak mengganggu.
    const given = [];
    const answers = [{ ok: true, bytes: 100 * 2 ** 20 }, { ok: true, bytes: 250 * 2 ** 20 }];
    const callJob = async (api, request, options) => {
      if (api === 'searchInFiles') {
        const empty = newStore();
        options.onProgress({ missing: Array.from({ length: 60 }, (_, i) => `${i}.pdf`) });
        await new Promise(setImmediate);
        return searchFiles({ ...request, cache: empty });
      }
      given.push(request.cache.maxBytes / 2 ** 20);
      return answers.shift() || Promise.reject(new Error('proses tidak bisa dinyalakan'));
    };
    const limited = { ...context, callJob, helpers: 1 };
    assert.deepEqual(ok(await searchService.searchFiles({ places: [folder], query: 'sama' }, null, limited)), plain);
    assert.deepEqual(given, [300, 200], 'berhenti begitu batasnya tercapai');
    given.length = 0;
    assert.deepEqual(ok(await searchService.searchFiles({ places: [folder], query: 'sama' }, null, limited)), plain, 'pembantu yang gagal');
    assert.equal(given.length, 1);

    calls.length = 1;
    const off = { ...context, searchCache: { access: async () => null } };
    assert.deepEqual(ok(await searchService.searchFiles({ places: [folder], query: 'sama' }, null, off)), plain);
    assert.equal(calls.length, 2, 'tanpa simpanan tidak ada pembantu');
    const stopped = await searchService.searchFiles({ places: [folder], query: 'sama' }, null, { ...context, signal: AbortSignal.abort() });
    assert.deepEqual([stopped.cancelled, calls.length], [true, 2], 'dibatalkan sebelum sempat mulai');
  });

  await test('Memori MuPDF yang tidak bisa dipercaya lagi: pencarian berlanjut di proses lain, dan yang dibaca saat itu tidak disimpan', async () => {
    const folder = path.join(root, 'banyak');
    const plain = ok(await searchFiles({ places: [folder], query: 'sama' }));
    const { isWorn, openAuthenticatedPdf } = core;
    const cache = newStore();
    const fresh = { opened: 0, worn: false };
    let state = { ...fresh };
    core.isWorn = () => state.worn;
    core.openAuthenticatedPdf = (...args) => {
      state.worn ||= ++state.opened % 25 === 0; // setiap file ke-25 merusaknya
      return openAuthenticatedPdf(...args);
    };
    try {
      const jobs = [];
      const progress = [];
      const controller = new AbortController();
      const context = {
        searchCache: { access: async () => cache, tidy() {} },
        cancelJob() {},
        helpers: 0,
        signal: controller.signal,
        callJob: async (api, request, options) => {
          state = { ...fresh }; // proses baru
          jobs.push(request.resume?.next ?? null);
          return structuredClone(await searchFiles(request, options.onProgress));
        },
      };
      assert.deepEqual(ok(await searchService.searchFiles({ places: [folder], query: 'sama' }, (step) => progress.push(...(step.found || [])), context)), plain, 'hasilnya sama seperti tanpa gangguan');
      assert.deepEqual(jobs, [null, 25, 50]);
      assert.ok(progress.length && new Set(progress.map((f) => f.filePath)).size === progress.length, 'tidak ada temuan yang dikirim dua kali');
      const unsaved = plain.files.map((f) => f.filePath).filter((filePath) => !openTextStore(cache).has(filePath)).map((f) => path.basename(f));
      assert.deepEqual(unsaved, ['25.pdf', '50.pdf']);

      const other = newStore();
      state = { ...fresh, opened: 23 };
      await readAhead({ files: ['1', '2', '3', '4'].map((n) => path.join(folder, `${n}.pdf`)), cache: other });
      assert.equal(fs.readdirSync(other.dir).length, 1, 'pembantunya berhenti membaca');

      jobs.length = 0;
      controller.abort();
      state = { ...fresh };
      assert.equal((await searchService.searchFiles({ places: [folder], query: 'sama' }, null, context)).cancelled, true);
      assert.deepEqual(jobs, []);
    } finally {
      Object.assign(core, { isWorn, openAuthenticatedPdf });
    }
  });

  await test('Daftar Excel: satu baris per temuan, nama file bisa diklik, dan teks tidak pernah menjadi rumus', async () => {
    makePdf(p('rumus', '=HYPERLINK.pdf'), [['=1+1 kontrak']]);
    const r = ok(await searchFiles({ places: [arsip, path.join(root, 'rumus')], query: 'kontrak' }));
    const saved = ok(await exportSearchResults({ query: 'kontrak', files: r.files, outputPath: p('hasil.xlsx') }));
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(saved.outputPath);
    const sheet = book.worksheets[0];
    assert.equal(sheet.rowCount, 1 + r.files.reduce((n, f) => n + f.matches.length, 0));
    const rows = sheet.getSheetValues().slice(2);
    const letter = rows.find((row) => row[1].text === 'Surat 2.pdf');
    assert.deepEqual([letter[2], letter[3]], [2, 'Isi halaman']);
    assert.equal(decodeURIComponent(letter[1].hyperlink), `file:///${path.join(arsip, 'Surat 2.pdf').replace(/\\/g, '/')}`);
    assert.match(letter[4].richText.map((t) => t.text).join(''), /Nomor kontrak 045/);
    assert.equal(rows.find((row) => row[3] === 'Judul')[2] ?? null, null);
    sheet.eachRow((row) => row.eachCell((cell) => assert.notEqual(cell.type, ExcelJS.ValueType.Formula)));
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} pengujian pencarian banyak file lolos.`);
})();
