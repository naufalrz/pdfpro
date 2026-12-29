// Jatah pekerja OCR yang dibagi antarproses, dan catatan halaman supaya pengenalan yang dihentikan bisa dilanjutkan.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { createEngineClient } = require('../src/main/engine-client');
const { workerBudget, createWorkerShares } = require('../src/main/ocr-workers');
const { openCheckpoint, sweepCheckpoints, stampOf } = require('../src/main/ocr-checkpoint');

const GB = 1024 ** 3;
const RECOGNIZE = { module: 'pdf-ocr-engine', fn: 'runOcrPdf' };

async function runTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-progress-test-'));
  const p = (name) => path.join(tmp, name);
  const notes = p('catatan');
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

  /** PDF pindaian: setiap halaman hanya gambar bertulisan. */
  async function makeScan(name, pages) {
    const mupdf = await core.getMuPDF();
    const doc = new mupdf.PDFDocument();
    for (const lines of pages) {
      const draft = new mupdf.PDFDocument();
      const font = draft.addSimpleFont(new mupdf.Font('Helvetica'));
      draft.insertPage(-1, draft.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, lines.map((t, i) => `BT /F1 18 Tf 70 ${730 - i * 40} Td (${t}) Tj ET`).join(' ')));
      const pixels = draft.loadPage(0).toPixmap(mupdf.Matrix.scale(150 / 72, 150 / 72), mupdf.ColorSpace.DeviceGray, false);
      const image = doc.addImage(new mupdf.Image(pixels.asPNG()));
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Im: image } }), 'q 595 0 0 842 0 0 cm /Im Do Q'));
      pixels.destroy();
      draft.destroy();
    }
    fs.writeFileSync(p(name), doc.saveToBuffer('compress').asUint8Array());
    doc.destroy();
    return p(name);
  }

  // utilityProcess hanya ada di Electron; di sini salurannya dijembatani ke child_process.
  const shim = p('host.js');
  fs.writeFileSync(
    shim,
    `process.parentPort = { on: (_e, fn) => process.on('message', (data) => fn({ data })), postMessage: (m) => process.send(m) };\nrequire(${JSON.stringify(path.resolve(__dirname, '../src/main/engine-host.js'))});\n`
  );
  const engines = (options = {}) =>
    createEngineClient({
      fork: (_script, _args, { env }) => {
        const child = fork(shim, [], { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, ...env } });
        child.postMessage = (m) => child.send(m);
        return child;
      },
      env: { PDFPRO_OCR_DIR: notes },
      ...options,
    });
  const saved = () => (fs.existsSync(notes) ? fs.readdirSync(notes).flatMap((dir) => fs.readdirSync(path.join(notes, dir)).map((n) => path.join(notes, dir, n))) : []);

  console.log('\nMenjalankan pengujian jatah pekerja dan catatan OCR...\n');
  try {
    await test('Jumlah pekerja mengikuti memori dan inti prosesor, dan selalu menyisakan untuk pengguna', () => {
      const budget = (gb, cores, running) => workerBudget({ freeMemory: gb * GB, cores, running });
      assert.deepEqual([2, 4, 8, 12, 16, 64].map((cores) => budget(32, cores)), [1, 3, 4, 7, 8, 8]);
      assert.deepEqual([0.3, 1.2, 1.7, 2.5, 4].map((gb) => budget(gb, 32)), [1, 1, 2, 5, 8]);
      assert.equal(budget(1.2, 32, 5), 5, 'memori pekerja yang sudah berjalan tidak dihitung dua kali');
    });

    await test('Jatahnya dibagi: setiap pekerjaan mendapat minimal satu, dan jatah yang ditinggalkan dipakai yang lain', () => {
      const got = {};
      let clock = 0;
      const shares = createWorkerShares({ budget: () => 8, now: () => clock });
      const want = (name, count) => shares.want(name, count, (limit) => (got[name] = limit));
      want('a', 40);
      assert.deepEqual(got, { a: 8 });
      want('b', 3);
      assert.deepEqual(got, { a: 5, b: 3 });
      want('c', 40);
      assert.deepEqual(got, { a: 3, b: 3, c: 2 });
      shares.leave('b');
      assert.deepEqual([got.a, got.c], [4, 4]);
      want('a', 0);
      assert.equal(got.c, 8);
      clock = 60000;
      const tight = createWorkerShares({ budget: () => 1, now: () => clock });
      const least = [];
      for (const name of ['x', 'y']) tight.want(name, 9, (limit) => least.push(limit));
      assert.deepEqual(least, [1, 1]);
    });

    await test('Pekerja yang baru dimulai belum memakai memorinya, jadi pekerjaan kedua tidak menambah jumlahnya', () => {
      let clock = 100000;
      let free = 4 * GB;
      const got = {};
      const shares = createWorkerShares({ budget: ({ running }) => workerBudget({ freeMemory: free, cores: 12, running }), now: () => clock });
      const want = (name) => shares.want(name, 40, (limit) => (got[name] = limit));
      free = 2.2 * GB; // cukup untuk empat pekerja
      want('a');
      assert.equal(got.a, 4);
      want('b');
      assert.deepEqual(got, { a: 2, b: 2 });
      clock += 60000;
      free = 3.4 * GB; // program lain ditutup, sedangkan keempat pekerja sudah memakai memorinya
      want('c');
      assert.equal(got.a + got.b + got.c, 7);
    });

    await test('Pengelola proses meneruskan jatah ke setiap proses, dan menariknya kembali saat prosesnya mati', async () => {
      const list = [];
      const start = () => {
        const child = Object.assign(new EventEmitter(), { received: [], kill: () => setImmediate(() => child.emit('exit', 1)) });
        child.postMessage = (message) => child.received.push(message);
        list.push(child);
        return child;
      };
      const client = createEngineClient({ fork: start, ocrShares: createWorkerShares({ budget: () => 6 }) });
      const jobs = ['a', 'b'].map((jobId) => client.callJob(RECOGNIZE, [{}], { jobId }));
      const limit = (i) => list[i].received.filter((m) => m.ocrWorkers).at(-1)?.ocrWorkers;
      list[0].emit('message', { ocrWorkers: 8 });
      assert.equal(limit(0), 6);
      list[1].emit('message', { ocrWorkers: 8 });
      assert.deepEqual([limit(0), limit(1)], [3, 3]);
      client.cancelJob('a');
      assert.equal((await jobs[0]).cancelled, true);
      assert.equal(limit(1), 6);
      client.dispose();
      await jobs[1];
    });

    await test('Catatan hanya terbaca dengan dokumen, password, dan pilihan yang sama; isinya terenkripsi dan bisa dihapus', async () => {
      fs.writeFileSync(p('satu.pdf'), 'isi dokumen satu');
      fs.writeFileSync(p('dua.pdf'), 'isi dokumen dua');
      const ask = (name, { password = '', dpi = 300, language = 'ind' } = {}) => openCheckpoint({ filePath: p(name), password, stamp: stampOf(p(name)), settings: { language, dpi, deskew: true } });
      delete process.env.PDFPRO_OCR_DIR;
      assert.equal(await ask('satu.pdf'), null, 'tanpa folder aplikasi tidak ada yang dicatat');
      process.env.PDFPRO_OCR_DIR = notes;
      const result = { lines: [{ words: [{ text: 'RAHASIA', confidence: 91.25 }], base: { x: 1 / 3, y: 2, slope: 0 } }], angle: 0.35 };
      const mine = await ask('satu.pdf', { password: 'kunci' });
      mine.save(4, result);
      mine.save(5, result);
      const [file, next] = saved();
      assert.ok(!fs.readFileSync(file).includes('RAHASIA'));
      const same = await ask('satu.pdf', { password: 'kunci' });
      assert.deepEqual(same.load(4), result);
      assert.equal(same.load(6), null);
      for (const other of [ask('dua.pdf', { password: 'kunci' }), ask('satu.pdf'), ask('satu.pdf', { password: 'kunci', dpi: 200 }), ask('satu.pdf', { password: 'kunci', language: 'eng' })]) assert.equal((await other).load(4), null);
      fs.copyFileSync(file, next); // catatan halaman lain tidak boleh terpakai untuk halaman ini
      assert.equal(same.load(5), null);
      const bytes = fs.readFileSync(file);
      bytes[bytes.length - 1] ^= 1;
      fs.writeFileSync(file, bytes);
      assert.equal(same.load(4), null, 'catatan yang rusak diabaikan');
      assert.equal(await openCheckpoint({ filePath: p('satu.pdf'), stamp: '1|1', settings: {} }), null, 'filenya sudah diganti sejak dibuka');
      same.clear();
      assert.deepEqual(saved(), []);
      assert.deepEqual(fs.readdirSync(tmp).sort(), ['catatan', 'dua.pdf', 'host.js', 'satu.pdf'], 'tidak ada yang ditulis di sebelah filenya');
    });

    await test('Catatan yang berumur lebih dari tiga hari dihapus, yang lebih baru tidak', async () => {
      const age = (name, days) => {
        fs.mkdirSync(path.join(notes, name), { recursive: true });
        fs.writeFileSync(path.join(notes, name, '1.bin'), 'x');
        const when = new Date(Date.now() - days * 24 * 3600 * 1000);
        fs.utimesSync(path.join(notes, name), when, when);
      };
      age('lama', 3.1);
      age('baru', 2.5);
      sweepCheckpoints(notes);
      assert.deepEqual(fs.readdirSync(notes), ['baru']);
      fs.rmSync(notes, { recursive: true });
      sweepCheckpoints(notes); // folder yang belum ada bukan masalah
    });

    await test('Pengenalan yang dibatalkan dilanjutkan dari halaman terakhir, dengan hasil yang sama persis', async () => {
      const names = ['pertama', 'kedua', 'ketiga', 'keempat', 'kelima', 'keenam', 'ketujuh', 'kedelapan'];
      const scan = await makeScan('panjang.pdf', names.map((n) => [`Laporan panen bagian ${n}`, 'Hasil kebun naik dibanding tahun lalu', 'karena hujan turun merata']));
      const client = engines({ ocrShares: createWorkerShares({ budget: () => 2 }) });
      const run = (name, extra = {}, options = {}) => client.callJob(RECOGNIZE, [{ filePath: scan, language: 'ind', outputType: 'txt', outputPath: p(name), ...extra }], options);
      const text = (name) => fs.readFileSync(p(name), 'utf8');

      const stop = async (jobId) => {
        const res = await run('batal.txt', {}, { jobId, onProgress: ({ stage, current }) => stage === 'ocr' && current >= 2 && client.cancelJob(jobId) });
        assert.equal(res.cancelled, true);
      };
      await stop('satu');
      assert.ok(!fs.existsSync(p('batal.txt')));
      const kept = saved().filter((n) => n.endsWith('.bin')).length;
      assert.ok(kept >= 2 && kept < 8, `${kept} halaman tercatat`);

      const other = await run('inggris.txt', { language: 'eng', pageRange: '1-2' });
      assert.equal(other.resumedCount, 0, 'bahasa lain tidak memakai catatan bahasa Indonesia');

      const seen = [];
      const resumed = await run('lanjut.txt', {}, { onProgress: (x) => seen.push(x) });
      assert.equal(resumed.ok, true, resumed.error);
      assert.deepEqual([resumed.resumedCount, resumed.recognizedCount], [kept, 8]);
      assert.match(seen[0].message, new RegExp(`${kept} halaman sudah dikenali sebelumnya`));
      assert.equal(seen[0].current, kept);
      assert.deepEqual(saved(), [], 'catatannya dihapus begitu hasilnya tersimpan');

      const whole = await run('utuh.txt');
      assert.equal(whole.resumedCount, 0);
      assert.equal(text('lanjut.txt'), text('utuh.txt'));
      for (const n of names) assert.ok(text('utuh.txt').includes(`bagian ${n}`), n);

      // Letak kata di PDF juga harus sama: garis dasarnya ikut tersimpan di catatan.
      await run('batal.pdf', { outputType: 'pdf' }, { jobId: 'dua', onProgress: ({ stage, current }) => stage === 'ocr' && current >= 2 && client.cancelJob('dua') });
      const again = await run('lanjut.pdf', { outputType: 'pdf' });
      assert.ok(again.resumedCount >= 2);
      await run('utuh.pdf', { outputType: 'pdf' });
      client.dispose();
      const mupdf = await core.getMuPDF();
      const boxes = (name) => {
        const doc = core.openAuthenticatedPdf(mupdf, p(name));
        try {
          return names.map((_, i) => doc.loadPage(i).search('Laporan panen'));
        } finally {
          doc.destroy();
        }
      };
      assert.deepEqual(boxes('lanjut.pdf'), boxes('utuh.pdf'));
    });

    await test('Halaman tanpa tulisan yang ada di catatan tidak dihitung sebagai halaman yang dikenali', async () => {
      const file = await makeScan('campur.pdf', [['Lembar satu berisi tulisan'], ['Lembar dua berisi tulisan']]);
      process.env.PDFPRO_OCR_DIR = notes;
      const checkpoint = await openCheckpoint({ filePath: file, stamp: stampOf(file), settings: { language: 'ind', dpi: 300, deskew: true } });
      checkpoint.save(0, { lines: [], angle: 0 });
      const client = engines();
      const res = await client.callJob(RECOGNIZE, [{ filePath: file, language: 'ind', outputType: 'txt', outputPath: p('campur.txt') }]);
      client.dispose();
      assert.equal(res.ok, true, res.error);
      assert.deepEqual([res.recognizedCount, res.resumedCount, res.blankCount], [1, 0, 1], '"1 halaman dikenali, 1 di antaranya …" akan salah');
      assert.deepEqual(saved(), []);
    });

    await test('Pekerja tambahan yang gagal dimulai tidak menggagalkan halaman yang dipegangnya', async () => {
      // Pekerja pertama berjalan biasa, sisanya mati saat dimulai, seperti saat memorinya habis.
      const threads = require('node:worker_threads');
      const { Worker } = threads;
      let started = 0;
      threads.Worker = class extends Worker {
        constructor(...args) {
          super(...args);
          if (++started > 1) this.terminate();
        }
      };
      delete process.env.PDFPRO_OCR_DIR;
      const workers = require('../src/main/ocr-workers');
      const { currentLimit } = workers;
      workers.currentLimit = () => 3;
      try {
        const { runOcrPdf } = require('../src/main/pdf-ocr-engine');
        const res = await runOcrPdf({ filePath: await makeScan('sempit.pdf', [1, 2, 3, 4].map((i) => [`Lembar nomor ${i}`])), language: 'ind', outputType: 'txt', outputPath: p('sempit.txt') });
        assert.equal(res.ok, true, res.error);
        assert.deepEqual([res.recognizedCount, res.failedCount], [4, 0], JSON.stringify(res.warnings));
        assert.ok(started > 1);
      } finally {
        threads.Worker = Worker;
        workers.currentLimit = currentLimit;
      }
    });

    console.log(`\nHasil: ${passed}/${total} pengujian jatah pekerja dan catatan OCR lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
