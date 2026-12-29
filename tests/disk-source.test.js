// PDF yang dibaca sepotong-sepotong dari disk: pegangan filenya selalu dilepas, isi dua versi tidak tercampur, dan pembacaan
// yang terputus di tengah jalan tidak pernah menghasilkan jawaban yang kurang.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { DiskSource, openedSources, releaseFile } = require('../src/main/disk-source');

const engine = (name) => require(`../src/main/${name}`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

(async () => {
  console.log('Menguji pembacaan PDF dari disk...');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-disk-'));
  const p = (name) => path.join(tmp, name);
  const real = { ...fs };
  /** Jalankan `work` dengan sebagian fungsi fs diganti. */
  async function withFs(changes, work) {
    Object.assign(fs, changes);
    try {
      return await work();
    } finally {
      for (const name of Object.keys(changes)) fs[name] = real[name];
    }
  }
  /** Ganti nama di atas file itu: di Windows ditolak selama masih ada yang memegangnya. */
  const canReplace = (filePath) => {
    const copy = `${filePath}.ganti`;
    fs.copyFileSync(filePath, copy);
    fs.renameSync(copy, filePath);
  };
  try {
    const mupdf = await core.getMuPDF();
    /** Halaman berisi teks dan gambar acak, supaya filenya tidak muat di simpanan potongan. */
    function makePdf(name, texts, { options = 'compress', form = false, scan = false } = {}) {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
      const addPage = (draw) => {
        const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 300, 400], false);
        crypto.randomFillSync(pixmap.getPixels());
        const image = doc.addImage(new mupdf.Image(pixmap.asPNG()));
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font }, XObject: { Im1: image } }), draw));
      };
      for (const text of texts) addPage(`q 200 0 0 300 60 100 cm /Im1 Do Q BT /F1 18 Tf 60 760 Td (${text}) Tj ET`);
      if (scan) addPage('q 595 0 0 842 0 0 cm /Im1 Do Q');
      if (form) {
        const page = doc.loadPage(0);
        const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(nama)', V: '(Budi)', Rect: [60, 600, 260, 620], F: 4, DA: '(/Helv 12 Tf 0 g)' });
        page.getObject().put('Annots', [field]);
        doc.getTrailer().get('Root').put('AcroForm', { Fields: [field] });
      }
      fs.writeFileSync(p(name), doc.saveToBuffer(options).asUint8Array());
      doc.destroy();
      return p(name);
    }
    const texts = Array.from({ length: 8 }, (_, i) => `Kontrak kebun nomor ${i + 1}`);
    const file = makePdf('besar.pdf', texts, { form: true, scan: true }); // halaman kesembilan: hasil scan
    const other = makePdf('lain.pdf', texts.map((t, i) => (i === 7 ? 'Halaman lain' : t)));
    const locked = makePdf('kunci.pdf', texts.slice(0, 1), { options: 'compress,encrypt=aes-256,user-password=buka,owner-password=tuan' });
    const notPdf = p('gambar.pdf');
    fs.writeFileSync(notPdf, Buffer.alloc(300000, 'x'));
    const broken = p('rusak.pdf');
    fs.writeFileSync(broken, '%PDF-1.7\nobj rusak');
    assert.ok(fs.statSync(file).size > 2.5e6);

    await test('Isinya sama dengan filenya, juga di perbatasan potongan dan sesudah pegangannya dilepas', async () => {
      const bytes = fs.readFileSync(file);
      const source = new DiskSource(file, { lingerMs: 20 });
      const memory = new Uint8Array(20000);
      for (const at of [0, 65530, 65536, 1e6, bytes.length - 10, 3, 2 * 65536 - 1]) {
        if (at === 1e6) await wait(60);
        let got = 0;
        while (got < 9000 && at + got < bytes.length) got += source.read(memory, got, 9000 - got, at + got);
        assert.ok(Buffer.from(memory.subarray(0, got)).equals(bytes.subarray(at, at + 9000)), `mulai dari ${at}`);
      }
      assert.equal(source.read(memory, 0, 100, bytes.length), 0, 'akhir file');
      assert.equal(source.includes('Catalog') || source.includes('obj'), true);
      assert.equal(source.includes('kata yang tidak ada'), false);
      source.close();
      assert.equal(source.read(memory, 0, 100, 0), -1, 'sudah ditutup');
      const split = p('terbelah.bin');
      fs.writeFileSync(split, Buffer.concat([Buffer.alloc(65535, 'x'), Buffer.from('obj')]));
      const torn = new DiskSource(split);
      assert.equal(torn.includes('obj'), true, 'kata yang terbelah dua potongan');
      torn.close();
      assert.equal(openedSources().length, 0);
    });

    await test('Selagi dokumennya terbuka, filenya bisa ditimpa, dan yang membacanya mengetahuinya', async () => {
      const target = p('ditimpa.pdf');
      fs.copyFileSync(file, target);
      const doc = core.openAuthenticatedPdf(mupdf, target, '', { fromDisk: true });
      assert.throws(() => canReplace(target), { code: 'EPERM' }, 'baru saja dibaca, jadi masih dipegang');
      await wait(700);
      canReplace(target); // dilepas sendiri
      core.confirmRead(doc); // waktu ubahnya ikut disalin, jadi isinya dianggap sama
      releaseFile(target.toUpperCase());
      fs.copyFileSync(other, target);
      assert.equal(core.sourceOf(doc).check(), 'changed');
      assert.throws(() => core.confirmRead(doc), { code: 'READ_FAILED', message: /berubah selagi dibaca/ });
      assert.throws(() => doc.loadPage(3).toStructuredText(), { code: 'READ_FAILED' }, 'tidak ada yang dibaca dari isi yang baru');
      assert.equal(core.sourceOf(doc).retry(), 'changed', 'tidak pernah kembali menjadi file yang dibuka');
      doc.destroy();
      assert.equal(openedSources().length, 0);
    });

    await test('File yang hilang lalu kembali bisa dibaca lagi', async () => {
      const target = p('cabut.pdf');
      fs.copyFileSync(file, target);
      const { atime, mtime } = fs.statSync(target);
      const doc = core.openAuthenticatedPdf(mupdf, target, '', { fromDisk: true });
      const source = core.sourceOf(doc);
      source.release();
      source.blocks.clear(); // teks yang pendek-pendek ini sudah terbaca semua saat dokumennya dibuka
      fs.renameSync(target, p('cabut-dulu.pdf'));
      assert.throws(() => doc.loadPage(3).toStructuredText(), { code: 'READ_FAILED', message: /periksa sambungannya/ });
      assert.equal(source.check(), 'away');
      fs.renameSync(p('cabut-dulu.pdf'), target);
      fs.utimesSync(target, atime, mtime);
      assert.equal(source.check(), 'away', 'tidak dicoba lagi diam-diam di tengah pekerjaan');
      assert.equal(source.retry(), null);
      assert.match(doc.loadPage(3).toStructuredText().asText(), /nomor 4/);
      doc.destroy();
    });

    const cache = { dir: p('simpanan'), key: crypto.randomBytes(32).toString('base64') };
    /** Semua pekerjaan yang hanya membaca. Yang ditulis (gambar, teks) masuk folder terpisah. */
    const jobs = {
      'Daftar file': (filePath, password) => engine('pdf-session-engine').probePdf({ filePath, password, thumbEdge: 60 }),
      'Periksa kunci': (filePath) => engine('pdf-engine').verifyPdf(filePath),
      'Properti': (filePath, password) => engine('pdf-security-engine').getDocumentProperties({ filePath, password }),
      'Gambar mini': (filePath, password) => engine('pdf-pages-engine').getPageThumbnails({ filePath, password, thumbMaxEdge: 60 }),
      'Kolom tanda tangan': (filePath, password) => engine('pdf-digital-sign-engine').listSignatureFields({ filePath, password }),
      'Perlu OCR': (filePath, password) => engine('pdf-ocr-engine').inspectOcrPages({ filePath, password }),
      'Aksesibilitas': (filePath, password) => engine('pdf-access-engine').checkAccessibility({ filePath, password }),
      'Daftar stempel': (filePath, password) => engine('pdf-stamp-engine').listStamps({ filePath, password }),
      'Margin': (filePath, password) => engine('pdf-stamp-engine').detectContentMargins({ filePath, password }),
      'Preflight': (filePath, password) => engine('pdf-production-engine').runPreflightAudit({ filePath, password }),
      'Pemakaian ruang': (filePath, password) => engine('pdf-optimize-engine').auditSpaceUsage({ filePath, password }),
      'Ambil teks': (filePath, password) => engine('pdf-optimize-engine').extractText({ filePath, password }),
      'Isi formulir': (filePath, password) => engine('pdf-forms-engine').inspectFormFields({ filePath, password }),
      'Cari kolom': (filePath, password) => engine('pdf-forms-engine').detectFormFields({ filePath, password }),
      'Bandingkan': (filePath, password) => engine('pdf-compare-engine').comparePdfs({ filePathA: other, filePathB: filePath, passwordB: password, options: {} }),
      'Cari kata': async (filePath) => {
        const res = await engine('pdf-search-engine').searchFiles({ places: [filePath], query: 'kebun' });
        return res.skipped?.length ? { ok: false, code: res.skipped[0].code, error: res.skipped[0].error } : res;
      },
      'Buat gambar': (filePath, password) => {
        fs.rmSync(p('gambar'), { recursive: true, force: true });
        return engine('pdf-optimize-engine').pdfToImages({ filePath, password, format: 'jpeg', dpi: 36, outputDir: p('gambar') });
      },
      'Kumpulkan data': (filePath, password) =>
        engine('pdf-collect-engine').collectFile({ filePath, password, columns: [{ name: 'Nomor', kind: 'text', from: { type: 'label', text: 'nomor', where: 'auto', take: 'only', pages: 'all' } }] }),
      'Kolom formulir': (filePath, password) => engine('pdf-collect-engine').listFormFields({ filePath, password }),
      'Kotak contoh': (filePath, password) => engine('pdf-collect-engine').describeCollectBox({ filePath, password, pageIndex: 7, area: { xNorm: 0.1, yNorm: 0.07, wNorm: 0.5, hNorm: 0.04 } }),
      'Gambar nilai': (filePath, password) => engine('pdf-collect-engine').collectPicture({ filePath, password, places: [{ pageIndex: 7, xNorm: 0.1, yNorm: 0.6, wNorm: 0.3, hNorm: 0.04 }] }),
      'Periksa hasil scan': (filePath, password) => engine('pdf-scan-engine').inspectScan({ filePath, password, blanks: true }),
      'Sudut kertas': (filePath, password) => engine('pdf-scan-engine').findPaperCorners({ filePath, password, pageIndex: 8 }),
      'Pratinjau rapikan': (filePath, password) => engine('pdf-scan-engine').tidyScan({ filePath, password, previewOnly: true, previewPageIndex: 8 }),
    };
    /** Pekerjaan yang menulis PDF baru dari sumber yang dibaca dari disk; yang gagal tidak boleh menyisakan apa pun. */
    const made = p('hasil');
    const writing = (work) => async (filePath, password) => {
      fs.rmSync(made, { recursive: true, force: true });
      fs.mkdirSync(made);
      const res = await work(filePath, password);
      if (!res.ok) assert.deepEqual(fs.readdirSync(made), []);
      return res;
    };
    Object.assign(jobs, {
      'Pisah': writing((filePath, password) => engine('pdf-pages-engine').splitPdf({ filePath, password, mode: 'every', everyN: 3, outputDir: made })),
      'Susun halaman': writing((filePath, password) => engine('pdf-pages-engine').organizePages({ filePath, password, operations: [{ sourceIndex: 7 }, { external: { filePath: other, pageIndex: 7 } }, { sourceIndex: 0 }], outputPath: path.join(made, 'susun.pdf') })),
      'Gabung, file kedua': writing((filePath, password) => engine('pdf-pages-engine').mergePdfs({ items: [{ filePath: other }, { filePath, password }], outputPath: path.join(made, 'gabung.pdf') })),
      'Gabung, file pertama': writing((filePath, password) => engine('pdf-pages-engine').mergePdfs({ items: [{ filePath, password }, { filePath: other }], outputPath: path.join(made, 'gabung.pdf') })),
    });
    const comparable = (res) => JSON.stringify(res).replaceAll(JSON.stringify(tmp).slice(1, -1), '');

    for (const [name, job] of Object.entries(jobs)) {
      await test(`${name}: tidak menyalin seluruh file, dan pegangannya dilepas apa pun hasilnya`, async () => {
        const good = await withFs(
          {
            readFileSync(target, ...rest) {
              if (target === file) throw new Error('seluruh file dibaca ke memori');
              return real.readFileSync(target, ...rest);
            },
          },
          () => job(file, '')
        );
        assert.equal(good.ok, true, good.error);
        for (const [filePath, password] of [[file, ''], [locked, 'salah'], [notPdf, ''], [broken, '']]) {
          const res = await job(filePath, password);
          if (filePath !== file && name !== 'Periksa kunci') assert.equal(res.ok, false);
          assert.equal(openedSources().length, 0);
          canReplace(filePath);
        }
      });

      await test(`${name}: pembacaan yang terputus tidak pernah memberi jawaban yang kurang`, async () => {
        const whole = comparable(await job(file, ''));
        let reads = 0;
        const count = async (stopAt) => {
          const fds = new Set();
          reads = 0;
          return withFs(
            {
              openSync(target, ...rest) {
                const fd = real.openSync(target, ...rest);
                if (target === file) fds.add(fd);
                else fds.delete(fd);
                return fd;
              },
              readSync(fd, ...rest) {
                if (fds.has(fd) && ++reads > stopAt) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' });
                return real.readSync(fd, ...rest);
              },
            },
            () => job(file, '')
          );
        };
        await count(Infinity);
        const needed = reads;
        assert.ok(needed > 0);
        // Tidak setiap pembacaan: yang pertama, yang terakhir, dan beberapa di antaranya.
        for (const stopAt of new Set([0, 1, Math.floor(needed / 3), Math.floor(needed / 2), needed - 2, needed - 1].filter((n) => n >= 0 && n < needed))) {
          const res = await count(stopAt);
          const about = `berhenti sesudah ${stopAt} dari ${needed} pembacaan: ${String(res.error || JSON.stringify(res)).slice(0, 200)}`;
          assert.deepEqual([res.ok, res.code], [false, 'READ_FAILED'], about);
          assert.match(res.error, /tidak bisa dibaca sampai selesai/, about);
          assert.equal(openedSources().length, 0);
        }
        assert.equal(comparable(await job(file, '')), whole, 'sesudahnya hasilnya kembali utuh');
      });
    }

    await test('Cari di Banyak File: yang terputus tidak masuk simpanan', async () => {
      const search = () => engine('pdf-search-engine').searchFiles({ places: [file], query: 'nomor 8', cache });
      let reads = 0;
      const cut = await withFs(
        {
          readSync(...args) {
            if (args[1]?.length === 65536 && ++reads > 20) throw Object.assign(new Error('EIO'), { code: 'EIO', syscall: 'read' });
            return real.readSync(...args);
          },
        },
        search
      );
      assert.equal(cut.skipped[0]?.code, 'READ_FAILED', JSON.stringify(cut));
      const again = await search();
      assert.deepEqual([again.matchCount, again.skipped.length], [1, 0]);
    });

    await test('File di atas 2 GB ditolak dengan sebab yang benar, tanpa dibaca dulu', async () => {
      const huge = (fd) => Object.assign(real.fstatSync(fd), { size: 2 ** 31 });
      for (const name of ['Daftar file', 'Periksa kunci', 'Ambil teks', 'Cari kata', 'Kumpulkan data', 'Periksa hasil scan']) {
        const res = await withFs({ fstatSync: huge, readSync: () => assert.fail('dibaca') }, () => jobs[name](file, ''));
        assert.deepEqual([res.ok, res.code], [false, 'TOO_LARGE'], name);
        assert.match(res.error, /2 GB/);
      }
      assert.equal(openedSources().length, 0);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian pembacaan dari disk lolos.\n`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
