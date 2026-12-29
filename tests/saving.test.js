// Menyimpan di atas file lama: isinya sampai di disk dulu, dan kapan pun gagalnya selalu ada satu versi yang utuh.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-saving-test-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const engine = (name) => require(`../src/main/${name}`);
const real = { ...fs };
const failure = (code) => Object.assign(new Error(`${code}: gagal`), { code, syscall: 'uji' });

async function runTests() {
  const mupdf = await core.getMuPDF();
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
    } finally {
      Object.assign(fs, { renameSync: real.renameSync, copyFileSync: real.copyFileSync, fsyncSync: real.fsyncSync });
    }
  }
  /** Folder baru berisi satu file lama. */
  function place(name = 'laporan.pdf', content = 'isi lama') {
    const dir = fs.mkdtempSync(path.join(tmp, 'f-'));
    const target = path.join(dir, name);
    fs.writeFileSync(target, content);
    return { dir, target, files: () => fs.readdirSync(dir).sort(), read: (file = target) => fs.readFileSync(file, 'utf8') };
  }
  /** Windows menolak mengganti nama menjadi `target`, seperti saat file itu dibuka program lain. */
  const refuseRename = (target, times = Infinity) => {
    let left = times;
    fs.renameSync = (from, to) => {
      if (path.resolve(to) === target && left-- > 0) throw failure('EPERM');
      return real.renameSync(from, to);
    };
  };
  const cutCopy = (code) => (from, to) => {
    fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 4));
    if (code) throw failure(code);
  };
  const thrown = (fn) => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    return assert.fail('seharusnya gagal');
  };

  console.log('\nMenjalankan pengujian penyimpanan...\n');
  try {
    await test('Isi file sampai di disk sebelum namanya diganti; catatan yang sering ditulis ulang tidak menunggunya', () => {
      const steps = [];
      fs.fsyncSync = (fd) => (steps.push('disk'), real.fsyncSync(fd));
      fs.renameSync = (from, to) => (steps.push('ganti'), real.renameSync(from, to));
      const f = place();
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.deepEqual([steps.splice(0), f.read(), f.files()], [['disk', 'ganti'], 'isi baru', ['laporan.pdf']]);
      core.writeFileAtomically(f.target, Buffer.from('isi ketiga'), { flush: false });
      assert.deepEqual([steps, f.read()], [['ganti'], 'isi ketiga']);
    });

    await test('Drive yang tidak mengenal perintah itu tetap bisa ditulisi; disk yang rusak tidak menyentuh file lama', () => {
      const f = place();
      fs.fsyncSync = () => {
        throw failure('EISDIR'); // jawaban Windows untuk drive virtual
      };
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.equal(f.read(), 'isi baru');
      fs.fsyncSync = () => {
        throw failure('EIO');
      };
      assert.throws(() => core.writeFileAtomically(f.target, Buffer.from('isi ketiga')), { code: 'EIO' });
      assert.deepEqual([f.read(), f.files()], ['isi baru', ['laporan.pdf']]);
    });

    await test('Nama yang tidak bisa diganti: isinya disalin, dan tidak ada sisa file sementara', () => {
      const f = place();
      refuseRename(f.target);
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.deepEqual([f.read(), f.files()], ['isi baru', ['laporan.pdf']]);
    });

    await test('File tujuan terkunci: isi lamanya utuh dan pesannya menyebut sebabnya', () => {
      const f = place();
      refuseRename(f.target);
      fs.copyFileSync = () => {
        throw failure('EBUSY');
      };
      assert.match(thrown(() => core.writeFileAtomically(f.target, Buffer.from('isi baru'))).message, /"laporan\.pdf" tidak bisa ditulis karena sedang dibuka/);
      assert.deepEqual([f.read(), f.files()], ['isi lama', ['laporan.pdf']]);
    });

    await test('Folder atau file yang tidak boleh ditulisi disebut apa adanya, bukan dituduh sedang dibuka program lain', async () => {
      const f = place();
      fs.chmodSync(f.target, 0o444);
      fs.mkdirSync(path.join(f.dir, 'arsip.pdf'));
      const sample = path.join(tmp, 'contoh.pdf');
      const doc = new mupdf.PDFDocument();
      doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, doc.newDictionary(), '1 0 0 rg 20 20 90 40 re f'));
      fs.writeFileSync(sample, doc.saveToBuffer('').asUint8Array());
      const picture = path.join(tmp, 'contoh.png');
      fs.writeFileSync(picture, doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false).asPNG());
      doc.destroy();
      const { openSync } = fs;
      const { error } = console;
      console.error = () => {};
      try {
        const works = {
          langsung: async (out) => ({ error: thrown(() => core.writeFileAtomically(out, Buffer.from('isi baru'))).message }),
          stempel: (out) => engine('pdf-stamp-engine').applyWatermarkAndPageNumbers({ filePath: sample, outputPath: out, watermark: { enabled: true, type: 'text', text: 'DRAF' } }),
          formulir: (out) => engine('pdf-forms-engine').fillAndCreateFormFields({ filePath: sample, outputPath: out, newFields: [{ kind: 'text', name: 'nama', pageIndex: 0, xNorm: 0.1, yNorm: 0.3, wNorm: 0.4, hNorm: 0.1 }] }),
          gambar: (out) => engine('pdf-optimize-engine').imagesToPdf({ imagePaths: [picture], outputPath: out }),
          'tanda tangan': (out) => engine('pdf-digital-sign-engine').addSignatureField({ filePath: sample, outputPath: out, name: 'ttd', pageIndex: 0, xNorm: 0.1, yNorm: 0.7, wNorm: 0.3, hNorm: 0.2 }),
        };
        for (const [name, work] of Object.entries(works)) {
          assert.match((await work(f.target)).error, /"laporan\.pdf" tidak bisa ditulis karena filenya ditandai hanya-baca/, name);
          assert.match((await work(path.join(f.dir, 'arsip.pdf'))).error, /folder (dengan nama itu|bernama "arsip\.pdf")/, name);
          fs.openSync = (target, flags, ...rest) => {
            if (path.dirname(String(target)) === f.dir && flags !== 'r') throw failure('EPERM');
            return openSync(target, flags, ...rest);
          };
          const refused = (await work(path.join(f.dir, 'baru.pdf'))).error;
          fs.openSync = openSync;
          assert.match(refused, /[Ff]older.*(tidak bisa ditulisi|tidak boleh ditulisi|boleh ditulisi)/, name);
          assert.doesNotMatch(refused, /sedang dibuka/, name);
        }
      } finally {
        fs.openSync = openSync;
        console.error = error;
        fs.chmodSync(f.target, 0o666);
      }
      assert.deepEqual([f.read(), f.files()], ['isi lama', ['arsip.pdf', 'laporan.pdf']]);
    });

    await test('Penyalinan berhenti di tengah jalan: versi lengkapnya disimpan di sebelahnya dan letaknya disebutkan', () => {
      for (const [code, message] of [['ENOSPC', /^Ruang penyimpanan penuh saat mengganti "laporan\.pdf"/], ['EIO', /^"laporan\.pdf" tidak bisa ditulis sampai selesai/], [null, /^"laporan\.pdf" tidak bisa ditulis sampai selesai/]]) {
        const f = place();
        refuseRename(f.target);
        fs.copyFileSync = cutCopy(code); // null: Windows mengaku berhasil, tetapi salinannya terpotong
        const err = thrown(() => core.writeFileAtomically(f.target, Buffer.from('isi baru')));
        const kept = path.join(f.dir, 'laporan (versi lengkap).pdf');
        assert.match(err.message, message);
        assert.ok(err.message.includes(kept), err.message);
        assert.deepEqual([f.read(kept), f.files()], ['isi baru', ['laporan (versi lengkap).pdf', 'laporan.pdf']]);
      }
    });

    await test('Mesin yang dihentikan di tengah penyalinan: versi lengkapnya tidak bernama sementara, jadi tidak ikut dibuang', () => {
      const { tempBeside, writerOf } = require('../src/main/leftovers');
      const f = place();
      refuseRename(f.target);
      const during = [];
      fs.copyFileSync = (from, to) => {
        during.push(f.files().filter((name) => writerOf(name)), f.read(from));
        return real.copyFileSync(from, to);
      };
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.deepEqual([during, f.read(), f.files()], [[[], 'isi baru'], 'isi baru', ['laporan.pdf']]);
      // Yang ditolak sebelum menyentuh tujuannya mengembalikan nama itu: pemanggilnya masih memakainya untuk nama lain (placeZip)
      fs.copyFileSync = () => {
        throw failure('EBUSY');
      };
      const made = tempBeside(f.target);
      fs.writeFileSync(made, 'isi ketiga');
      assert.equal(thrown(() => core.replaceFile(made, f.target)).code, 'EBUSY');
      assert.deepEqual([f.read(made), f.files()], ['isi ketiga', [path.basename(made), 'laporan.pdf']]);
    });

    await test('File yang sebentar lagi dilepas pemegangnya ditunggu, dan isinya tidak perlu ditimpa di tempat', async () => {
      fs.copyFileSync = () => assert.fail('disalin');
      const f = place();
      refuseRename(f.target, 2);
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.deepEqual([f.read(), f.files()], ['isi baru', ['laporan.pdf']]);
      // Dibaca proses ini sendiri: dilepas saat itu juga.
      const { DiskSource } = require('../src/main/disk-source');
      const source = new DiskSource(f.target);
      assert.equal(source.includes('baru'), true);
      core.writeFileAtomically(f.target, Buffer.from('isi ketiga'));
      assert.deepEqual([f.read(), source.check()], ['isi ketiga', 'changed']);
      source.close();
    });

    await test('File yang tidak boleh ditimpa di tempat tetap utuh bila namanya tidak bisa diganti', () => {
      fs.copyFileSync = () => assert.fail('disalin');
      const f = place();
      refuseRename(f.target);
      const made = core.writeBeside(f.target, (tmpPath) => fs.writeFileSync(tmpPath, 'isi baru'));
      assert.match(thrown(() => core.replaceWith(f.target, made, { copy: false })).message, /simpan dengan nama lain/);
      assert.deepEqual([f.read(), f.files()], ['isi lama', ['laporan.pdf']]);
      assert.match(thrown(() => core.writeBeside(f.target, () => { throw failure('ENOSPC'); })).message, /Ruang penyimpanan penuh/);
      assert.deepEqual(f.files(), ['laporan.pdf']);
    });

    await test('Penyalinan yang gagal menghapus tujuannya: nama yang sudah bebas langsung dipakai', () => {
      const f = place();
      refuseRename(f.target, 4); // yang pertama dan tiga ulangannya
      fs.copyFileSync = (_from, to) => {
        fs.rmSync(to);
        throw failure('ENOSPC');
      };
      core.writeFileAtomically(f.target, Buffer.from('isi baru'));
      assert.deepEqual([f.read(), f.files()], ['isi baru', ['laporan.pdf']]);
    });

    await test('Letak versi yang selamat sampai ke pengguna dari setiap mesin', async () => {
      const doc = new mupdf.PDFDocument();
      const fonts = doc.newDictionary();
      fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')));
      const resources = doc.newDictionary();
      resources.put('Font', fonts);
      for (const text of ['Satu', 'Dua']) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, resources, `BT /F1 18 Tf 60 760 Td (${text}) Tj ET 1 0 0 rg 60 600 90 40 re f`));
      const source = path.join(tmp, 'sumber.pdf');
      fs.writeFileSync(source, doc.saveToBuffer('compress').asUint8Array());
      const picture = path.join(tmp, 'gambar.png');
      const page = doc.loadPage(0);
      fs.writeFileSync(picture, page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false).asPNG());
      doc.destroy();
      const session = engine('pdf-session-engine');
      const opened = await session.sessionOpen({ filePath: source });
      let flushed = 0;
      fs.fsyncSync = (fd) => (flushed++, real.fsyncSync(fd));
      await session.sessionPages({ sessionId: opened.sessionId, op: 'rotate', pages: [0], delta: 90 });
      const records = () => (fs.existsSync(process.env.PDFPRO_RECOVERY_DIR) ? fs.readdirSync(process.env.PDFPRO_RECOVERY_DIR).filter((n) => n.endsWith('.json')) : []);
      for (let i = 0; i < 60 && !records().length; i++) await new Promise((go) => setTimeout(go, 50));
      assert.deepEqual([records().length, flushed], [1, 0], 'catatan pemulihan tidak menunggu disk');
      fs.fsyncSync = real.fsyncSync;
      const io = (outputPath) => ({ filePath: source, outputPath });
      const jobs = {
        'Simpan di pembaca': (out) => session.sessionSave({ sessionId: opened.sessionId, outputPath: out }),
        Metadata: (out) => engine('pdf-security-engine').editMetadata({ ...io(out), metadata: { title: 'Baru' } }),
        Formulir: (out) => engine('pdf-forms-engine').fillAndCreateFormFields({ ...io(out), newFields: [{ kind: 'text', name: 'nama', pageIndex: 0, xNorm: 0.1, yNorm: 0.3, wNorm: 0.4, hNorm: 0.03 }] }),
        Warna: (out) => engine('pdf-production-engine').convertColorSpace({ ...io(out), mode: 'grayscale' }),
        Watermark: (out) => engine('pdf-stamp-engine').applyWatermarkAndPageNumbers({ ...io(out), watermark: { enabled: true, type: 'text', text: 'DRAF' } }),
        'Ukuran halaman': (out) => engine('pdf-pages-engine').resizePages({ ...io(out), size: 'A5' }),
        Kompres: (out) => engine('pdf-optimize-engine').compressPdf({ ...io(out), level: 'lossless' }),
        'Kolom tanda tangan': (out) => engine('pdf-digital-sign-engine').addSignatureField({ ...io(out), name: 'ttd', pageIndex: 0, xNorm: 0.1, yNorm: 0.7, wNorm: 0.3, hNorm: 0.08 }),
        'PDF dari gambar': (out) => engine('pdf-optimize-engine').imagesToPdf({ imagePaths: [picture], outputPath: out }),
      };
      const { error } = console;
      console.error = () => {};
      try {
        for (const [name, work] of Object.entries(jobs)) {
          const f = place();
          refuseRename(f.target);
          fs.copyFileSync = cutCopy('ENOSPC');
          const res = await work(f.target);
          const kept = path.join(f.dir, 'laporan (versi lengkap).pdf');
          assert.equal(res.ok, false, name);
          assert.ok(res.error.includes(kept), `${name}: ${res.error}`);
          assert.ok(fs.statSync(kept).size > 500, name);
        }
      } finally {
        console.error = error;
      }
      // Pekerjaan di pembaca tetap terbuka dan bisa disimpan lagi.
      Object.assign(fs, { renameSync: real.renameSync, copyFileSync: real.copyFileSync });
      assert.equal((await session.sessionInfo({ sessionId: opened.sessionId })).dirty, true);
      const again = await session.sessionSave({ sessionId: opened.sessionId, outputPath: path.join(tmp, 'berhasil.pdf') });
      assert.equal(again.ok, true, again.error);
      await session.sessionClose({ sessionId: opened.sessionId });
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian penyimpanan lolos.\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});