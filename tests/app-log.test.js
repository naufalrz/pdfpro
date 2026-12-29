// Log aplikasi: galat asli mesin tercatat, tetapi nama file, folder, password, dan isi dokumen tidak pernah ikut.
// Disk yang bermasalah atau galat yang tidak ada habisnya tidak boleh memperlambat atau menghentikan aplikasi.
const assert = require('node:assert/strict');
const { fork, execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAppLog, collectOutput, FILE, OLDER } = require('../src/main/app-log');
const { describeError, describePath, scrubLine, createLimiter, setReportSink, reportError } = require('../src/main/error-report');
const { createEngineClient } = require('../src/main/engine-client');
const { CALLS } = require('../src/main/engine-registry');
const core = require('../src/main/pdf-core');
const { makePdf } = require('./ui/files');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Semua nama dan isi di bawah ini memakai kata-kata ini, jadi satu saja muncul di catatan berarti ada yang bocor.
const SECRETS = ['Rahasia', 'Gaji', 'Santoso', 'Klien', 'Makmur', 'KataSandi', '3273010101900001', 'Nama Lengkap', os.userInfo().username, path.basename(os.homedir())];
const PASSWORD = 'KataSandi-77';
const NIK = '3273010101900001';
function assertClean(text, what) {
  for (const word of SECRETS) {
    const at = text.search(new RegExp(`(?<![A-Za-z])${word}(?![A-Za-z])`, 'i'));
    assert.equal(at, -1, `"${word}" bocor di ${what}: …${text.slice(Math.max(0, at - 90), at + 50)}…`);
  }
}

async function runTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'app-log-test-'));
  const folder = path.join(tmp, "Klien Makmur's");
  fs.mkdirSync(folder);
  const inFolder = (name) => path.join(folder, name);
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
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

  console.log('\nMenjalankan pengujian log aplikasi...\n');
  try {
    await test('Jalur hanya menyebut tempat dan jenis filenya; berkas aplikasi sendiri tetap disebut', () => {
      assert.equal(describePath(path.join(os.homedir(), 'Documents', 'Rahasia Gaji.PDF')), '<folder pengguna, .pdf>');
      assert.equal(describePath(path.join(os.tmpdir(), 'pdfpro-x', 'a.png')), '<Temp, .png>');
      assert.equal(describePath('\\\\?\\UNC\\server\\Rahasia\\Gaji.xlsx'), '<jaringan, .xlsx>');
      assert.equal(describePath('Q:\\Klien Makmur\\kontrak.v2 final'), '<drive Q>', 'ekstensi yang tidak dikenal bisa jadi bagian namanya');
      assert.equal(describePath('Q:\\src\\main\\Rahasia.pdf'), '<drive Q, .pdf>');
      assert.equal(describePath(`Q:\\${'Rahasia\\'.repeat(40)}a.pdf`), '<drive Q, .pdf, jalur sangat panjang>');
      assert.equal(describePath('C:\\Program Files\\PDF Studio Pro\\resources\\app.asar\\src\\main\\main.js'), 'src/main/main.js');
      assert.equal(describePath('file:///C:/Users/Budi%20Santoso/app/node_modules/mupdf/dist/mupdf.js'), 'node_modules/mupdf/dist/mupdf.js');
    });

    await test('Galat asli dari pustaka dan Windows: sebabnya terbaca, isi milik pengguna tidak', async () => {
      const mupdf = await core.getMuPDF();
      const ExcelJS = require('exceljs');
      const JSZip = require('jszip');
      const book = () => new ExcelJS.Workbook();
      // [galat yang dipancing, potongan yang harus tetap ada]
      const cases = [
        [() => mupdf.Document.openDocument(Buffer.from('Rahasia Gaji'), 'application/pdf'), /no objects found\n {4}at .*mupdf-wasm\.js/],
        [() => new mupdf.Font('Rahasia', Buffer.from('Rahasia Gaji')), /unknown file format/],
        [() => new mupdf.Font('Rahasia Gaji'), /cannot find builtin font/],
        [() => JSON.parse('Rahasia Gaji "Santoso" \'Klien\''), /SyntaxError: Unexpected token/],
        [() => JSON.parse(`{"nama": "Santoso",\n "gaji": Rahasia ${NIK}}`), /not valid JSON/],
        [() => JSON.parse('Rahasia\nGaji\n    at Santoso (C:\\Rahasia\\Gaji.js:1:1)\nKlien'), /not valid JSON\n {4}at JSON\.parse/],
        [() => new RegExp('Gaji/Rahasia(', 'gi'), /Invalid regular expression: .*Unterminated group/],
        [() => BigInt('Rahasia Gaji'), /to a BigInt/],
        [() => ({}).gambar.width, /undefined \(reading \.width\)/],
        [() => ({})['Rahasia Gaji']['Nama Lengkap'], /Cannot read properties of undefined/],
        [() => fs.readFileSync(inFolder("Gaji Santoso's.pdf")), /ENOENT, open\).*<Temp, \.pdf>/],
        [() => fs.renameSync(inFolder('Gaji.pdf'), inFolder("Gaji Santoso's.pdf")), /ENOENT, rename\).*<Temp, \.pdf> -> <Temp, \.pdf>/],
        [() => fs.readFileSync(inFolder(`${'Rahasia '.repeat(40)}.pdf`)), /jalur sangat panjang/],
        [() => execFileSync('cmd.exe', ['/c', 'type', 'Rahasia Gaji Santoso.pdf'], { stdio: 'pipe' }), /Command failed/],
        [() => Promise.reject(spawnSync(inFolder('Rahasia Gaji.exe')).error), /ENOENT.*<Temp, \.exe>/],
        [() => require(inFolder('Rahasia.js')), /MODULE_NOT_FOUND/],
        [() => require('pustaka-yang-hilang/bagian'), /Cannot find module pustaka-yang-hilang\/bagian/],
        [() => JSZip.loadAsync(Buffer.from('Rahasia Gaji')), /end of central directory/],
        [() => book().addWorksheet('Rahasia/Gaji*Santoso'), /Worksheet name/],
        [() => book().xlsx.readFile(inFolder('Rahasia Gaji.xlsx')), /File not found: <Temp, \.xlsx>/],
        [() => new TextDecoder('Rahasia'), /ERR_ENCODING_NOT_SUPPORTED/],
        [() => structuredClone({ x: () => 'Gaji Santoso' }), /could not be cloned/],
        [() => Promise.reject(new Error('Server menolak https://klien-makmur.test/rahasia?gaji=1 untuk santoso@klien.test')), /Server menolak <alamat web> untuk <email>/],
        [() => Promise.reject(new Error(`gagal di C:\\Users\\Budi Santoso\\Rahasia Gaji.pdf: ditolak (NIK ${NIK} atau 3273 0101 0190 0001)`)), /gagal di <drive C, \.pdf>: ditolak \(NIK # atau #\)/],
        [() => Promise.reject(new Error(`pemindaian berhenti, kode 0x80210001, 0 halaman (NIK ${NIK}, 0x${NIK})`)), /berhenti, kode 0x80210001, 0 halaman \(NIK #, 0x#\)/],
        [() => Promise.reject(new Error('gagal membaca: Klien Makmur\\Rahasia Gaji.pdf')), /gagal membaca: …/],
        [() => Promise.reject(new Error('error: cannot open Rahasia Gaji Santoso.docx for reading')), /error: <file \.docx> for reading/],
        [() => Promise.reject(new Error('File .docx tidak dikenal, lihat Klien Makmur/Gaji.pdf')), /Error: <file \.pdf>/],
        [() => Promise.reject(new Error('Jenis file .docx tidak dikenal')), /Jenis file \.docx tidak dikenal/],
        [() => Promise.reject(new Error('Mesin gagal dimulai.', { cause: new TypeError('bukan "Rahasia Gaji"') })), /Mesin gagal dimulai\.[^]*Sebab: TypeError: bukan/],
        [() => Promise.reject('Rahasia "Gaji'), /./],
        [() => Promise.reject(null), /galat tanpa keterangan/],
        [() => Promise.reject({ name: 'Rahasia Gaji', get message() { throw new Error('usil'); } }), /Error: tanpa pesan/],
      ];
      for (const [fail, expected] of cases) {
        let err = 'tidak gagal';
        try {
          await fail();
        } catch (caught) {
          err = caught;
        }
        assert.notEqual(err, 'tidak gagal', String(fail));
        const text = describeError(err);
        assertClean(text, String(fail));
        assert.match(text, expected);
        // Keluaran proses mesin dibersihkan sekali lagi di proses utama; pesannya tidak boleh berubah lagi.
        assert.equal(scrubLine(text.split('\n')[0]), text.split('\n')[0]);
      }
    });

    await test('Nama file tanpa folder disamarkan untuk semua jenis file yang dikenal aplikasi', () => {
      const { OPENABLE } = require('../src/main/openable');
      const known = [...OPENABLE].filter((ext) => ext !== 'json'); // dipakai berkas aplikasi sendiri
      for (const ext of [...known, 'p12', 'pfx', 'p7b', 'crt', 'cer', 'pem', 'docm', 'dotx', 'xlsm', 'xlsb', 'pptm', 'ppsx', 'avif']) {
        const text = describeError(new Error(`tidak bisa membuka Rahasia Gaji Santoso.${ext}: ditolak`));
        assertClean(text, ext);
        assert.match(text, new RegExp(`<file \\.${ext}>: ditolak`), ext);
      }
    });

    await test('Kata dari permintaan yang sedang dikerjakan dibuang walau tidak diapit tanda kutip', () => {
      const request = { filePath: inFolder('Rahasia Gaji.pdf'), password: PASSWORD, fields: { 'Nama Lengkap': 'Santoso' }, page: 12, nik: Number(NIK) };
      const text = describeError(new Error(`Halaman 12 di Rahasia Gaji.pdf gagal: Santoso, ${PASSWORD}, ${NIK}`), request);
      assertClean(text, 'pesan mesin');
      assert.match(text, /Halaman 12 di … gagal/);
      // Bentuknya di pesan tidak selalu sama persis dengan yang ada di permintaan.
      const letter = 'Klien Makmur menunggak sejak bulan lalu dan belum membayar. '.repeat(12);
      const cases = [
        ['Rahasia  Gaji  Klien tidak terbaca', { filePath: 'D:\\Rahasia  Gaji  Klien.pdf' }, /Error: … tidak terbaca/], // spasi ganda di nama file
        ['Gaji Rene\u0301 Santoso tidak terbaca', { filePath: 'D:\\Gaji Ren\u00e9 Santoso.pdf' }, /Error: … tidak terbaca/], // huruf beraksen ditulis terpisah
        ['kolom Nama Lengkap tidak ada', { values: { 'Nama Lengkap': 'x' } }, /kolom … tidak ada/],
        ['teks Santoso tidak muat', { text: 'Rahasia\r\nSantoso\r\nGaji' }, /teks … tidak muat/],
        [`teks terlalu panjang: ${letter.slice(0, 150)}`, { text: letter }, /teks terlalu panjang: …/],
        [`teks terlalu panjang: ${letter}`, { text: letter }, /teks terlalu panjang: …/],
      ];
      for (const [message, sent, expected] of cases) {
        const found = describeError(new Error(message), sent);
        assertClean(found, message);
        assert.match(found, expected);
      }
    });

    await test('Semua fungsi mesin dipanggil dengan file rusak, folder yang salah, dan isian pribadi: tidak ada yang bocor', async () => {
      const damaged = inFolder("Rahasia Gaji's.pdf");
      fs.writeFileSync(damaged, '%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj Rahasia Gaji Santoso');
      const good = await makePdf(inFolder('Gaji Santoso.pdf'), ['Rahasia Gaji Santoso', `NIK ${NIK}`]);
      const odd = await makePdf(inFolder('Gaji Klien.pdf'), ['Rahasia Gaji Santoso', `NIK ${NIK}`], (mupdf, doc) => {
        const page = doc.findPage(0);
        page.put('Annots', [doc.addObject({ Type: 'Annot', Subtype: 'FreeText', Rect: ['Gaji', 1], Contents: 'Rahasia Gaji' }), 7]);
        page.put('Contents', 'Rahasia Gaji');
        doc.getTrailer().get('Root').put('AcroForm', doc.addObject({ Fields: [doc.addObject({ FT: doc.newName('Tx'), T: 'Nama Lengkap', V: 'Santoso', Kids: 'Rahasia' })] }));
      });
      const image = inFolder('Rahasia Gaji.png');
      fs.writeFileSync(image, 'Rahasia Gaji Santoso');
      const seen = [];
      setReportSink((source, text) => seen.push(`[${source}] ${text}`));
      try {
        for (const call of CALLS) {
          // Daftar sertifikat Windows bukan milik uji, dan berkas pemulihan tidak punya masukan.
          if (call.host === 'main' || /WindowsCert|Recovery/.test(call.api)) continue;
          const run = require(`../src/main/${call.module}`)[call.fn];
          for (const [filePath, outputPath] of [[damaged, inFolder('hasil.pdf')], [good, path.join(good, 'Rahasia Gaji.pdf')], [odd, inFolder('hasil2.pdf')]]) {
            const payload = {
              filePath, outputPath, outputDir: path.dirname(outputPath), password: PASSWORD, userPassword: PASSWORD, certPath: image, certPassword: PASSWORD, dataPath: image, tablePath: image, imagePath: image, signatureImagePath: image,
              items: [{ id: 1, filePath, password: PASSWORD }], files: [{ id: 1, filePath }], places: [filePath], images: [image], filePathA: filePath, filePathB: good,
              query: 'Gaji(', find: 'Gaji(', replace: 'Rahasia', regex: true, passwords: [PASSWORD], values: { 'Nama Lengkap': 'Santoso' }, fields: [{ name: 'Nama Lengkap', value: 'Santoso' }],
              edits: [{ type: 'text', text: 'Rahasia Gaji', pageIndex: 0 }, { type: 'image', imagePath: image, pageIndex: 0 }], placements: [{ pageIndex: 0, x: 0, y: 0, w: 0.2, h: 0.1 }],
              text: 'Rahasia Gaji', steps: [{ id: 'compress' }], format: 'png', areas: [{ pageIndex: 0, x: 0, y: 0, w: 0.5, h: 0.5 }], order: [0, 1, 99], pages: [{ index: 0 }, { index: 99 }], metadata: { title: 'Rahasia' }, name: 'Santoso', reason: 'Rahasia',
            };
            try {
              await run(...(call.positional ? [filePath, PASSWORD] : [payload]));
            } catch (err) {
              reportError(`${call.module}.${call.fn}`, err);
            }
          }
        }
      } finally {
        setReportSink(null);
      }
      const text = seen.join('\n');
      assertClean(text, 'catatan mesin');
      const engines = new Set(seen.map((entry) => entry.match(/^\[(pdf-[\w-]+)/)?.[1]));
      for (const name of ['pdf-core', 'pdf-pages-engine', 'pdf-security-engine', 'pdf-optimize-engine', 'pdf-forms-engine', 'pdf-production-engine', 'pdf-to-office-engine']) assert.ok(engines.has(name), `${name} tidak mencatat galat aslinya`);
      assert.match(text, /\(EEXIST, mkdir\).*<Temp, \.pdf>\n {4}at mkdirSync/);
    });

    await test('Lewat proses mesin sungguhan sampai ke berkas log, termasuk proses yang mati karena galat', async () => {
      const shim = path.join(tmp, 'host.js');
      const main = path.resolve(__dirname, '../src/main');
      fs.writeFileSync(
        shim,
        `process.parentPort = { on: (_e, fn) => process.on('message', (data) => (data.fn === 'mati' ? setTimeout(() => { throw new Error('mati saat membuka ' + data.args[0].filePath + ' milik ' + data.args[0].nama); }) : fn({ data }))), postMessage: (m) => process.send(m) };
        require(${JSON.stringify(path.join(main, 'engine-host.js'))});`
      );
      const dir = path.join(tmp, 'logs mesin');
      const log = createAppLog({ dir });
      const client = createEngineClient({
        log: log.engine,
        fork: () => {
          const child = fork(shim, [], { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          child.postMessage = (m) => child.send(m);
          return child;
        },
      });
      const damaged = inFolder("Rahasia Gaji's.pdf");
      const target = path.join(damaged, 'Gaji.pdf');
      assert.equal((await client.callJob({ module: 'pdf-pages-engine', fn: 'createBlankPdf' }, [{ outputPath: target, pageCount: 1 }])).ok, false);
      assert.match((await client.callView({ module: 'pdf-pages-engine', fn: 'tidakAda' }, [{ filePath: damaged }])).error, /tidak tersedia/);
      const lost = await client.callView({ module: 'pdf-engine', fn: 'mati' }, [{ filePath: damaged, nama: 'Santoso' }]);
      assert.equal(lost.code, 'ENGINE_STOPPED');
      await sleep(400);
      client.dispose();
      log.flushNow();
      const text = fs.readFileSync(path.join(dir, FILE), 'utf8');
      assertClean(text, 'berkas log');
      assert.match(text, /GALAT \[job\] \[pdf-pages-engine\] Error \(EEXIST, mkdir\)[^\n]*\n {4}at mkdirSync/);
      assert.match(text, /GALAT \[view\] \[engine-host\] Error: mati saat membuka <Temp/);
      assert.match(text, /GALAT \[view\] proses berhenti, kode 1/);
      assert.ok(log.recent().length >= 3);
    });

    await test('Keluaran yang terpotong di tengah nama file tetap dibersihkan setelah lengkap', async () => {
      const seen = [];
      const output = collectOutput((text) => seen.push(text), { waitMs: 20 });
      const bytes = Buffer.from("warning: cannot open 'C:\\Users\\Budi\\Rahasia Gajié.pdf'\nError: rusak\n    at buka (C:\\app\\src\\main\\pdf-core.js:1:2)\n");
      for (let i = 0; i < bytes.length; i += 7) output.add(bytes.subarray(i, i + 7));
      output.add(Buffer.from('tanpa akhir baris: "Rahasia'));
      output.end();
      assert.deepEqual(seen, ['warning: cannot open <drive C, .pdf>', 'Error: rusak\n    at buka (src/main/pdf-core.js:1:2)', 'tanpa akhir baris: …']);
      output.add('[xmldom error]\tRahasia Gaji\n');
      await sleep(60);
      assert.equal(seen.at(-1), '[xmldom error]');
    });

    await test('Dua berkas bergantian; ukurannya tidak pernah lebih dari batasnya', async () => {
      const dir = path.join(tmp, 'putar');
      let clock = Date.now();
      const log = createAppLog({ dir, maxBytes: 20000, now: () => clock });
      const { appendFile } = fs.promises;
      for (let round = 0; round < 12; round++) {
        clock += 61000;
        for (let i = 0; i < 60; i++) log.info(`baris ${round}-${i} ${'x'.repeat(40)}`);
        await sleep(450);
      }
      assert.equal(fs.promises.appendFile, appendFile);
      assert.deepEqual(fs.readdirSync(dir).sort(), [OLDER, FILE].sort());
      for (const name of [FILE, OLDER]) assert.ok(fs.statSync(path.join(dir, name)).size <= 20000, name);
      assert.match(fs.readFileSync(path.join(dir, FILE), 'utf8'), /baris 11-59/);
    });

    await test('Folder yang tidak bisa ditulis: catatan dibuang tanpa galat, lalu jalan lagi setelah pulih', async () => {
      const dir = path.join(tmp, 'terhalang');
      fs.writeFileSync(dir, 'berkas, bukan folder');
      let clock = Date.now();
      const log = createAppLog({ dir, now: () => clock });
      log.problem('uji', 'pertama');
      await sleep(500);
      log.problem('uji', 'kedua');
      log.flushNow();
      assert.equal(fs.readFileSync(dir, 'utf8'), 'berkas, bukan folder');
      assert.equal(log.recent().length, 2, 'galat terakhir tetap bisa disalin dari menu Bantuan');
      fs.rmSync(dir);
      clock += 61000;
      log.problem('uji', 'ketiga');
      log.flushNow();
      assert.match(fs.readFileSync(path.join(dir, FILE), 'utf8'), /GALAT \[uji\] ketiga/);
      fs.rmSync(dir, { recursive: true });
      log.problem('uji', 'keempat'); // foldernya dihapus pengguna selagi aplikasi terbuka
      await sleep(500);
      assert.match(fs.readFileSync(path.join(dir, FILE), 'utf8'), /keempat/);
    });

    await test('Galat tanpa henti tidak memperlambat aplikasi dan tidak memenuhi log', () => {
      const dir = path.join(tmp, 'banjir');
      let clock = Date.now();
      const log = createAppLog({ dir, now: () => clock });
      const err = new Error(`rusak di ${inFolder('Rahasia Gaji.pdf')}`);
      const started = performance.now();
      for (let i = 0; i < 300000; i++) log.error('lingkaran', err);
      for (let i = 0; i < 100000; i++) log.engine(`[job] warning: ${i}`);
      const spent = performance.now() - started;
      assert.ok(spent < 1500, `${Math.round(spent)} ms untuk 400.000 galat`);
      log.flushNow();
      assert.ok(fs.statSync(path.join(dir, FILE)).size < 40000);
      clock += 61000;
      log.problem('lingkaran', 'sesudahnya');
      log.flushNow();
      assert.match(fs.readFileSync(path.join(dir, FILE), 'utf8'), /catatan berulang sebelumnya dilewati\n.*sesudahnya/);
      const limiter = createLimiter({ perKey: 1, total: 2, now: () => clock });
      assert.deepEqual(['a', 'a', 'b', 'c'].map((key) => limiter.allow(key)), [true, false, true, false]);
      assert.deepEqual([limiter.skipped(), limiter.skipped()], [2, 0]);
    });

    await test('Ribuan peringatan dari pustaka tidak menahan jendela, dan tidak menghabiskan jatah galat yang sebenarnya', () => {
      const dir = path.join(tmp, 'peringatan');
      const log = createAppLog({ dir });
      const output = collectOutput((text) => log.engine(`[job] ${text}`));
      const started = performance.now();
      for (let i = 0; i < 20000; i++) output.add(`warning: object ${i} missing\n`);
      for (let i = 0; i < 3000; i++) output.add(`${i}${'a@b.'.repeat(500)}\n`);
      const spent = performance.now() - started;
      assert.ok(spent < 1500, `${Math.round(spent)} ms`);
      output.add('[pdf-core] Error: sebab sebenarnya\n    at buka (C:\\app\\src\\main\\pdf-core.js:1:2)\n');
      output.end();
      log.problem('jendela', 'berhenti: crashed, kode 5');
      log.flushNow();
      const text = fs.readFileSync(path.join(dir, FILE), 'utf8');
      assert.match(text, /GALAT \[job\] \[pdf-core\] Error: sebab sebenarnya\n {4}at buka/);
      assert.match(text, /GALAT \[jendela\] berhenti/);
      assert.equal(log.recent().length, 2);
    });

    console.log(`\nHasil: ${passed}/${total} pengujian log aplikasi lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests()
  .then(() => process.exit()) // mesin OCR yang ikut dipanggil masih menunggu pekerjaan berikutnya
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
