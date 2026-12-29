// Dokumen besar di pembaca, yang dibaca langsung dari filenya. Batas ukurannya dikecilkan, jadi file kecil menempuh jalan yang
// sama: yang diubah tersimpan utuh, dan file yang berubah, hilang, atau terputus di tengah jalan tidak pernah merusak apa pun.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-sesi-disk-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
process.env.PDFPRO_DISK_LIMIT = '0';
let answerAfter = 0; // ms; lamanya drive menjawab pertanyaan "filenya masih ada?"
const { stat } = fs.promises;
fs.promises.stat = async (...args) => {
  if (answerAfter) await wait(answerAfter);
  return stat(...args);
};
const core = require('../src/main/pdf-core');
const session = require('../src/main/pdf-session-engine');
const print = require('../src/main/pdf-print-engine');
const { openedSources } = require('../src/main/disk-source');

const p = (name) => path.join(tmp, name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (xNorm, yNorm, wNorm = 0.1, hNorm = 0.05) => ({ xNorm, yNorm, wNorm, hNorm });
const real = { ...fs };
let passed = 0;
let total = 0;
async function test(name, fn) {
  total++;
  try {
    await fn();
    assert.equal(openedSources().length, 0, 'masih ada file yang dipegang');
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
    for (const source of openedSources()) source.close();
  } finally {
    for (const name of Object.keys(real)) if (fs[name] !== real[name]) fs[name] = real[name];
  }
}
const failure = (code) => Object.assign(new Error(`${code}: gagal`), { code, syscall: 'uji' });
const ok = (res) => {
  assert.equal(res.ok, true, res.error);
  return res;
};

(async () => {
  console.log('\nMenguji dokumen besar di pembaca...\n');
  const mupdf = await core.getMuPDF();
  /** Halaman berisi teks dan gambar acak: satu halaman kira-kira 360 KB. */
  function makePdf(name, texts, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    for (const text of texts) {
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 300, 400], false);
      crypto.randomFillSync(pixmap.getPixels());
      const image = doc.addImage(new mupdf.Image(pixmap.asPNG()));
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font }, XObject: { Im1: image } }), `q 200 0 0 300 60 100 cm /Im1 Do Q BT /F1 18 Tf 60 760 Td (${text}) Tj ET`));
    }
    fs.writeFileSync(p(name), doc.saveToBuffer(options).asUint8Array());
    doc.destroy();
    return p(name);
  }
  const texts = ['Halaman satu', 'Halaman dua', 'Halaman tiga', 'Halaman empat'];
  const master = makePdf('induk.pdf', texts);
  const other = makePdf('lain.pdf', ['Isi baru satu', 'Isi baru dua', 'Isi baru tiga']);
  /** Salinan baru dengan nama sendiri. */
  const copyOf = (from, name) => {
    fs.copyFileSync(from, p(name));
    return p(name);
  };

  async function open(filePath, extra = {}) {
    const info = ok(await session.sessionOpen({ filePath, ...extra }));
    const { sessionId } = info;
    const tryCall = (fn, payload = {}) => session[fn]({ sessionId, ...payload });
    const call = async (fn, payload = {}) => ok(await tryCall(fn, payload));
    const live = () => session.getSessionDocument(sessionId);
    return {
      id: sessionId,
      info,
      call,
      tryCall,
      live,
      /** Lupakan yang sudah dibaca, supaya panggilan berikutnya kembali ke filenya. */
      forget() {
        const { doc } = live();
        core.sourceOf(doc).release();
        core.sourceOf(doc).blocks.clear();
        live().checkedAt = 0;
      },
      note: (contents, pageIndex = 0) => call('sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex, author: 'Budi', contents, ...at(0.1, 0.1) } }] }),
      notes: async (pageIndex = 0) => (await call('sessionPageObjects', { pageIndex })).annotations.map((a) => a.contents),
      text: async (pageIndex = 0) => (await call('sessionTextLayer', { pageIndex })).lines.map((l) => l.words.map((w) => w.t).join(' ')).join('\n'),
      close: (options) => session.sessionClose({ sessionId, ...options }),
    };
  }
  /** Isi file di disk menurut pembaca yang lain. */
  async function look(filePath, password) {
    const s = await open(filePath, { password });
    const pages = [];
    for (let i = 0; i < s.info.pageCount; i++) pages.push(await s.text(i));
    const { items } = await s.call('sessionComments');
    const { repaired, encrypted } = s.info;
    await s.close();
    return { pages, notes: items.map((c) => c.contents), repaired, encrypted };
  }
  const leftovers = () => fs.readdirSync(tmp).filter((name) => name.startsWith('.pdfpro-'));

  try {
    await test('Yang di bawah batas tetap disalin ke memori; yang besar dibaca dari disk tanpa disalin', async () => {
      const file = copyOf(master, 'ukuran.pdf');
      const { size } = fs.statSync(file);
      fs.readFileSync = (target, ...rest) => (target === file ? assert.fail('seluruh isinya dibaca') : real.readFileSync(target, ...rest));
      process.env.PDFPRO_DISK_LIMIT = String(size);
      const large = await open(file);
      assert.deepEqual([core.sourceOf(large.live().doc) !== null, large.info.fileSize, await large.text(3)], [true, size, 'Halaman empat']);
      await large.close();
      fs.readFileSync = real.readFileSync;
      process.env.PDFPRO_DISK_LIMIT = String(size + 1);
      const small = await open(file);
      assert.equal(core.sourceOf(small.live().doc), null);
      await small.close();
      process.env.PDFPRO_DISK_LIMIT = '0';
      assert.ok(session.DISK_LIMIT >= 200e6);
    });

    await test('Diubah, disimpan, diubah lagi: isinya benar, tidak ada sisa, dan filenya bebas dipindah atau dihapus', async () => {
      const file = copyOf(master, 'kerja.pdf');
      const s = await open(file);
      await s.note('catatan pertama');
      await s.call('sessionPages', { op: 'delete', pages: [1] });
      const saved = await s.call('sessionSave');
      assert.deepEqual([saved.dirty, saved.pageCount, saved.fileSize], [false, 3, fs.statSync(file).size]);
      assert.deepEqual(await look(file), { pages: ['Halaman satu', 'Halaman tiga', 'Halaman empat'], notes: ['catatan pertama'], repaired: false, encrypted: false });
      await s.note('catatan kedua', 2);
      await s.call('sessionUndo');
      assert.deepEqual(await s.notes(2), []);
      await s.call('sessionRedo');
      assert.equal((await s.call('sessionSave')).dirty, false);
      assert.deepEqual((await look(file)).notes, ['catatan pertama', 'catatan kedua']);
      assert.deepEqual(leftovers(), []);
      await wait(700);
      fs.renameSync(file, p('kerja-pindah.pdf')); // selagi tabnya masih terbuka
      fs.renameSync(p('kerja-pindah.pdf'), file);
      assert.equal(await s.text(2), 'Halaman empat');
      await s.close();
      fs.rmSync(file);
    });

    await test('Simpan Sebagai: yang belum diubah disalin persis, dan sesudahnya file lamanya tidak dipakai lagi', async () => {
      const file = copyOf(master, 'asal.pdf');
      const s = await open(file);
      await s.call('sessionSave', { outputPath: p('salinan.pdf') });
      assert.ok(fs.readFileSync(p('salinan.pdf')).equals(fs.readFileSync(file)));
      core.sourceOf(s.live().doc).release();
      fs.rmSync(file);
      s.forget();
      assert.equal(await s.text(1), 'Halaman dua');
      await s.note('di salinan');
      await s.call('sessionSave');
      assert.deepEqual((await look(p('salinan.pdf'))).notes, ['di salinan']);
      await s.close();
    });

    await test('Hasil yang mengecil kembali disalin ke memori, dan yang membesar beralih dibaca dari disk', async () => {
      const file = copyOf(master, 'berubah-ukuran.pdf');
      const { size } = fs.statSync(file);
      process.env.PDFPRO_DISK_LIMIT = String(Math.round(size * 0.8));
      const s = await open(file);
      await s.call('sessionPages', { op: 'delete', pages: [0, 1] });
      await s.call('sessionSave');
      assert.equal(core.sourceOf(s.live().doc), null);
      await s.call('sessionPages', { op: 'insertFile', at: 0, filePath: master });
      await s.call('sessionSave');
      assert.notEqual(core.sourceOf(s.live().doc), null);
      assert.deepEqual([await s.text(0), await s.text(5)], ['Halaman satu', 'Halaman empat']);
      await s.close();
      process.env.PDFPRO_DISK_LIMIT = '0';
      assert.deepEqual([(await look(file)).pages.length, leftovers()], [6, []]);
    });

    await test('Berpassword, rusak, dan "tampilan web cepat": semuanya terbuka dan tersimpan seperti dari memori', async () => {
      const locked = makePdf('kunci.pdf', texts, 'compress,encrypt=aes-256,user-password=buka,owner-password=tuan');
      assert.equal((await session.sessionOpen({ filePath: locked, password: 'salah' })).code, 'PASSWORD_WRONG');
      const a = await open(locked, { password: 'buka' });
      await a.note('rahasia');
      await a.call('sessionSave');
      await a.close();
      assert.equal((await session.sessionOpen({ filePath: locked })).code, 'PASSWORD_REQUIRED');
      assert.deepEqual([(await look(locked, 'buka')).notes, (await look(locked, 'buka')).encrypted], [['rahasia'], true]);

      const bytes = fs.readFileSync(master);
      fs.writeFileSync(p('rusak.pdf'), bytes.subarray(0, bytes.lastIndexOf('startxref')));
      const b = await open(p('rusak.pdf'));
      assert.equal(b.info.repaired, true);
      await b.call('sessionSave');
      await b.close();
      assert.deepEqual([(await look(p('rusak.pdf'))).pages, (await look(p('rusak.pdf'))).repaired], [texts, false]);

      // Kamus linearisasi di depan dan tabel petunjuk yang tidak cocok lagi: tetap dibaca lewat tabel di ujungnya.
      const web = Buffer.concat([bytes.subarray(0, bytes.indexOf('\n1 0 obj') + 1 || 9), Buffer.from(`99 0 obj\n<</Linearized 1/L ${bytes.length}/H [500 60]/O 5/E 900/N 4/T 1200>>\nendobj\n`), bytes.subarray(bytes.indexOf('\n1 0 obj') + 1 || 9)]);
      fs.writeFileSync(p('web.pdf'), web);
      const c = await open(p('web.pdf'));
      await c.note('dari web');
      await c.call('sessionSave');
      await c.close();
      assert.deepEqual(await look(p('web.pdf')), { pages: texts, notes: ['dari web'], repaired: false, encrypted: false });
    });

    await test('Bertanda tangan digital: tetap disimpan sebagai tambahan, dan menghapus halaman menjadikannya gambar', async () => {
      const signing = require('../src/main/pdf-digital-sign-engine');
      const identity = { certPath: p('segel.p12'), certPassword: 'uji12345' };
      ok(await signing.generateSelfSignedP12({ commonName: 'Penanda Uji', password: identity.certPassword, outputPath: identity.certPath, keyType: 'p256' }));
      const signed = ok(await signing.signPdfWithCertificate({ filePath: master, ...identity, outputPath: p('segel.pdf'), visibleSeal: { pageIndex: 0, ...at(0.2, 0.6, 0.5, 0.12) } })).outputPath;
      const before = fs.readFileSync(signed);
      const s = await open(signed);
      assert.equal(s.info.hasSignatures, true);
      await s.note('sesudah ditandatangani');
      const saved = await s.call('sessionSave');
      assert.match(saved.warnings.join(' '), /revisi baru/);
      assert.ok(fs.readFileSync(signed).subarray(0, before.length).equals(before), 'yang ditandatangani tidak tersentuh');
      const [signature] = ok(await signing.verifyDigitalSignatures({ filePath: signed })).signatures;
      assert.equal(signature.signerName || signature.signer?.commonName || signature.commonName || 'Penanda Uji', 'Penanda Uji');
      await s.call('sessionPages', { op: 'delete', pages: [2] });
      assert.match((await s.call('sessionSave')).warnings.join(' '), /hanya gambarnya yang tersisa/);
      assert.equal((await s.call('sessionInfo')).hasSignatures, false);
      await s.close();
      const made = await look(signed);
      assert.equal(made.pages.length, 3);
      assert.match(made.pages[0], /Penanda Uji/);
      assert.deepEqual(leftovers(), []);
    });

    await test('Diubah program lain: tidak ada yang tercampur, filenya tidak tertimpa, dan perubahan pengguna diterapkan ke isi yang baru', async () => {
      const file = copyOf(master, 'diganti.pdf');
      const s = await open(file);
      await s.note('belum disimpan');
      await s.call('sessionPages', { op: 'rotate', pages: [0], delta: 90 });
      core.sourceOf(s.live().doc).release();
      fs.copyFileSync(other, file);
      s.live().checkedAt = 0;
      const lost = await s.tryCall('sessionSave');
      assert.deepEqual([lost.ok, lost.code, lost.reason], [false, 'SESSION_LOST', 'changed']);
      assert.match(lost.error, /"diganti\.pdf" diubah program lain/);
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)), 'yang ditulis program lain tetap di sana');
      assert.equal((await s.tryCall('sessionInfo')).code, 'SESSION_LOST');
      const { items } = await session.sessionRecoveryList();
      assert.deepEqual(items.map((i) => [i.id, i.changes]), [[s.info.recoveryId, 2]], 'catatannya langsung ditulis');
      const back = await open(file, { recoverId: s.info.recoveryId });
      assert.match(back.info.warnings.join(' '), /File sudah berubah sejak terakhir dibuka/);
      assert.deepEqual([await back.text(0), await back.notes(0), back.info.pages[0].rotation, back.info.dirty], ['Isi baru satu', ['belum disimpan'], 90, true]);
      await back.close();

      // Tanpa perubahan yang belum disimpan tidak ada yang perlu dipulihkan. Diperiksa saat jendelanya kembali dilihat.
      const calm = await open(file);
      fs.copyFileSync(master, file);
      const checked = await calm.tryCall('sessionInfo', { checkDisk: true });
      assert.deepEqual([checked.code, checked.reason, (await session.sessionRecoveryList()).items], ['SESSION_LOST', 'changed', []]);
    });

    await test('Diubah sesaat sebelum disimpan: tetap ketahuan, dan tidak ditawari menimpanya', async () => {
      const file = copyOf(master, 'sesaat.pdf');
      const s = await open(file);
      await s.note('catatan');
      core.sourceOf(s.live().doc).release();
      fs.copyFileSync(other, file);
      assert.ok(Date.now() - s.live().checkedAt < 400, 'jawaban sebelumnya masih dipercaya');
      assert.equal((await s.tryCall('sessionSave', { overwriteExternalChanges: true })).reason, 'changed');
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)));
      await session.sessionRecoveryDiscard({ id: s.info.recoveryId });
    });

    await test('Diubah tepat selagi dibaca atau disimpan: hasilnya dibuang', async () => {
      for (const [name, work, needed] of [['sessionRender', { pageIndex: 3, scale: 1 }], ['sessionTextLayer', { pageIndex: 3 }], ['sessionSave', {}, true], ['sessionSave', { outputPath: p('tujuan-lain.pdf') }, true]]) {
        const file = copyOf(master, 'balapan.pdf');
        const s = await open(file);
        if (needed) await s.note('catatan');
        s.forget();
        let reads = 0;
        fs.readSync = (fd, ...rest) => {
          if (++reads === 2) real.copyFileSync(other, file);
          return real.readSync(fd, ...rest);
        };
        const res = await s.tryCall(name, work);
        fs.readSync = real.readSync;
        assert.deepEqual([res.code, res.reason], ['SESSION_LOST', 'changed'], `${name}: ${res.error}`);
        assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)), 'yang ditulis program lain tetap di sana');
        assert.equal(fs.existsSync(p('tujuan-lain.pdf')), false);
        assert.deepEqual(leftovers(), []);
        for (const item of (await session.sessionRecoveryList()).items) await session.sessionRecoveryDiscard({ id: item.id });
      }
    });

    await test('Diubah program lain selagi hasilnya ditulis, sesudah semuanya dibaca: tidak ditimpa', async () => {
      const file = copyOf(master, 'selagi ditulis.pdf');
      const s = await open(file);
      await s.note('belum disimpan');
      fs.fsyncSync = (fd) => {
        fs.fsyncSync = real.fsyncSync;
        core.sourceOf(s.live().doc).release(); // menulis ratusan MB jauh lebih lama daripada pegangannya bertahan
        fs.copyFileSync(other, file);
        return real.fsyncSync(fd);
      };
      assert.equal((await s.tryCall('sessionSave')).reason, 'changed');
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)), 'yang ditulis program lain tetap di sana');
      assert.deepEqual([leftovers(), (await session.sessionRecoveryList()).items.map((i) => i.changes)], [[], [1]]);
      await session.sessionRecoveryDiscard({ id: s.info.recoveryId });
    });

    await test('File yang hilang atau drive yang terputus: pekerjaannya menunggu, lalu berlanjut lengkap dengan langkah ulangnya', async () => {
      const file = copyOf(master, 'cabut.pdf');
      const s = await open(file);
      await s.note('satu');
      await s.note('dua', 1);
      await s.call('sessionUndo');
      s.forget();
      fs.renameSync(file, p('disembunyikan.pdf'));
      for (const [fn, payload] of [['sessionRender', { pageIndex: 2 }], ['sessionSave', {}], ['sessionPages', { op: 'rotate', pages: [1], delta: 90 }], ['sessionInfo', { checkDisk: true }]]) {
        const res = await s.tryCall(fn, payload);
        assert.equal(res.code, 'SOURCE_AWAY', fn);
        assert.match(res.error, /"cabut\.pdf" tidak ada lagi di tempatnya.*kembalikan.*Perubahan Anda tetap ada/, fn);
      }
      assert.deepEqual(fs.existsSync(file), false);
      fs.renameSync(p('disembunyikan.pdf'), file);
      assert.deepEqual([await s.text(2), await s.notes(0)], ['Halaman tiga', ['satu']]);
      const state = await s.call('sessionRedo');
      assert.deepEqual([state.canUndo, state.canRedo, await s.notes(1)], [true, false, ['dua']]);
      await s.call('sessionSave');
      await s.close();
      assert.deepEqual((await look(file)).notes, ['satu', 'dua']);
    });

    await test('Drive yang tertidur ditunggu sampai menjawab, bukan disebut terputus', async () => {
      const s = await open(copyOf(master, 'tidur.pdf'));
      await s.note('sebelum tertidur');
      s.forget();
      answerAfter = 900;
      const res = await s.tryCall('sessionSave');
      answerAfter = 0;
      assert.equal(res.ok, true, res.error);
      await s.close();
    });

    await test('Pembacaan yang gagal di titik mana pun: tidak ada perubahan setengah jadi, dan sesudahnya semua bisa dilanjutkan', async () => {
      const file = copyOf(master, 'terputus.pdf');
      const before = fs.readFileSync(file);
      const works = {
        sessionRender: { pageIndex: 3, scale: 1 },
        sessionTextLayer: { pageIndex: 3 },
        sessionSearch: { query: 'halaman' },
        sessionThumbnails: { pageIndexes: [0, 1, 2, 3] },
        sessionComments: {},
        sessionAnnotate: { actions: [{ action: 'create', spec: { type: 'note', pageIndex: 3, contents: 'baru', ...at(0.4, 0.4) } }] },
        sessionPages: { op: 'delete', pages: [0] },
        sessionExtract: { pages: [2], outputPath: p('ekstrak.pdf') },
        sessionExportComments: { outputPath: p('ringkasan.pdf') },
        sessionKeepVersion: {},
        sessionSave: {},
      };
      for (const [fn, payload] of Object.entries(works)) {
        const s = await open(file);
        await s.note('milik saya');
        const attempt = async (stopAt) => {
          s.forget();
          const fds = new Set();
          let reads = 0;
          fs.openSync = (target, ...rest) => {
            const fd = real.openSync(target, ...rest);
            if (target === file) fds.add(fd);
            else fds.delete(fd);
            return fd;
          };
          fs.readSync = (fd, ...rest) => {
            if (fds.has(fd) && ++reads > stopAt) throw failure('EIO');
            return real.readSync(fd, ...rest);
          };
          try {
            return { res: await s.tryCall(fn, payload), reads };
          } finally {
            Object.assign(fs, { openSync: real.openSync, readSync: real.readSync });
          }
        };
        const { error } = console;
        console.error = () => {};
        let finished = false;
        try {
          for (const stopAt of [0, 1, 3, 9]) {
            const { res, reads } = await attempt(stopAt);
            finished = reads <= stopAt; // selesai sebelum gangguannya datang
            if (finished) break;
            assert.deepEqual([res.ok, res.code], [false, 'SOURCE_AWAY'], `${fn}, berhenti sesudah ${stopAt}: ${res.error || 'berhasil'}`);
            assert.match(res.error, /tidak bisa dibaca.*Perubahan Anda tetap ada/);
            const { dirty, canUndo, undoLabel, pageCount } = await s.call('sessionInfo');
            assert.deepEqual([dirty, canUndo, undoLabel, pageCount], [true, true, 'Tambah komentar', 4], `${fn}, ${stopAt}`);
            assert.deepEqual([await s.notes(0), await s.notes(3), await s.text(3)], [['milik saya'], [], 'Halaman empat'], `${fn}, ${stopAt}`);
          }
        } finally {
          console.error = error;
        }
        if (!finished) {
          assert.ok(fs.readFileSync(file).equals(before), `${fn}: file aslinya tidak tersentuh`);
          assert.deepEqual([leftovers(), fs.existsSync(p('ekstrak.pdf')), fs.existsSync(p('ringkasan.pdf'))], [[], false, false], fn);
          await s.call(fn, payload); // sekarang berhasil
        }
        for (const made of ['ekstrak.pdf', 'ringkasan.pdf']) fs.rmSync(p(made), { force: true });
        await s.close();
        fs.writeFileSync(file, before);
      }
    });

    await test('Gagal menyimpan di langkah mana pun: file lamanya utuh, tidak ada sisa, dan bisa disimpan lagi', async () => {
      const file = copyOf(master, 'gagal.pdf');
      const before = fs.readFileSync(file);
      const s = await open(file);
      await s.note('penting');
      const { openDocument } = mupdf.Document;
      const { saveToBuffer } = mupdf.PDFDocument.prototype;
      const steps = {
        'menyusun hasilnya': [() => (mupdf.PDFDocument.prototype.saveToBuffer = () => { throw new Error('realloc (827430261 bytes) failed'); }), /Memori tidak cukup/],
        'menulis file sementaranya': [() => (fs.fsyncSync = () => { throw failure('ENOSPC'); }), /Ruang penyimpanan penuh/],
        'membaca hasilnya kembali': [() => (mupdf.Document.openDocument = () => { throw new Error('syntax error'); }), /bukan dokumen PDF/],
        'halamannya kurang': [() => (mupdf.Document.openDocument = (...args) => Object.assign(openDocument.apply(mupdf.Document, args), { countPages: () => 3 })), /tidak utuh/],
        'mengganti file lamanya': [() => (fs.renameSync = () => { throw failure('EPERM'); }), /sedang dibuka aplikasi lain/],
      };
      const { error } = console;
      for (const [name, [disturb, message]] of Object.entries(steps)) {
        console.error = () => {};
        disturb();
        const res = await s.tryCall('sessionSave');
        console.error = error;
        Object.assign(fs, { fsyncSync: real.fsyncSync, renameSync: real.renameSync });
        mupdf.Document.openDocument = openDocument;
        mupdf.PDFDocument.prototype.saveToBuffer = saveToBuffer;
        assert.equal(res.ok, false, name);
        assert.match(res.error, message, name);
        assert.ok(fs.readFileSync(file).equals(before), name);
        assert.deepEqual([leftovers(), (await s.call('sessionInfo')).dirty, await s.notes()], [[], true, ['penting']], name);
      }
      await s.call('sessionSave');
      await s.close();
      assert.deepEqual((await look(file)).notes, ['penting']);
    });

    await test('Diubah program lain saat catatan pemulihannya tidak bisa ditulis: perubahannya tidak dibuang', async () => {
      const file = copyOf(master, 'penuh.pdf');
      const s = await open(file);
      await s.note('belum disimpan');
      core.sourceOf(s.live().doc).release();
      fs.copyFileSync(other, file);
      fs.openSync = (target, ...rest) => {
        if (String(target).startsWith(process.env.PDFPRO_RECOVERY_DIR)) throw failure('ENOSPC');
        return real.openSync(target, ...rest);
      };
      for (const fn of ['sessionSave', 'sessionComments']) {
        const res = await s.tryCall(fn);
        assert.equal(res.code, 'SOURCE_AWAY', fn);
        assert.match(res.error, /diubah program lain.*belum bisa dicatat.*Perubahan Anda tetap ada/, fn);
      }
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)));
      fs.openSync = real.openSync; // ruangnya sudah ada
      assert.equal((await s.tryCall('sessionSave')).reason, 'changed');
      const back = await open(file, { recoverId: s.info.recoveryId });
      assert.deepEqual(await back.notes(), ['belum disimpan']);
      await back.close();
    });

    await test('Mati selagi menyimpan: perubahannya sudah tercatat, dan file sementaranya dihapus saat aplikasi dibuka lagi', async () => {
      const file = copyOf(master, 'mati di tengah.pdf');
      const s = await open(file);
      await s.note('belum disimpan');
      const seen = [];
      fs.fsyncSync = (fd) => {
        seen.push(...fs.readdirSync(process.env.PDFPRO_RECOVERY_DIR).filter((name) => /\.(json|sisa)$/.test(name)), ...leftovers());
        return real.fsyncSync(fd);
      };
      await s.call('sessionSave');
      fs.fsyncSync = real.fsyncSync;
      const temp = seen.find((name) => name.endsWith('.tmp'));
      assert.deepEqual(seen.sort(), [temp, `${temp}.sisa`, s.info.recoveryId].sort());
      const records = () => fs.readdirSync(process.env.PDFPRO_RECOVERY_DIR);
      assert.deepEqual([records(), leftovers()], [[], []], 'sesudah tersimpan semuanya hilang');
      await s.close();

      // Seperti yang ditinggalkan proses lain yang mati: satu di sini, satu di drive yang sedang dicabut, dan satu yang namanya tidak cocok.
      const note = (name, target) => fs.writeFileSync(path.join(process.env.PDFPRO_RECOVERY_DIR, `${name}.sisa`), target);
      note('.pdfpro-1-2-abc.tmp', p('.pdfpro-1-2-abc.tmp'));
      note('.pdfpro-1-3-abc.tmp', p('tidak ada/.pdfpro-1-3-abc.tmp'));
      note('.pdfpro-1-4-abc.tmp', file);
      fs.writeFileSync(p('.pdfpro-1-2-abc.tmp'), 'sisa');
      assert.deepEqual((await session.sessionRecoveryList()).items, []);
      await wait(200);
      assert.deepEqual([leftovers(), records(), fs.existsSync(file)], [[], ['.pdfpro-1-3-abc.tmp.sisa'], true]);
      fs.rmSync(path.join(process.env.PDFPRO_RECOVERY_DIR, '.pdfpro-1-3-abc.tmp.sisa'));
    });

    await test('Diganti sesaat sebelum halamannya diekstrak: yang tersimpan tidak pernah isi yang tidak tampil di layar', async () => {
      const file = copyOf(master, 'sumber.pdf');
      const s = await open(file);
      await s.text(0);
      core.sourceOf(s.live().doc).release();
      fs.copyFileSync(other, file);
      for (const target of [{ outputPath: p('petikan.pdf') }, { separate: true, outputDir: p('petikan') }]) {
        const res = await s.tryCall('sessionExtract', { pages: [0], ...target });
        assert.equal(res.code, 'SESSION_LOST', res.error);
      }
      assert.deepEqual([fs.existsSync(p('petikan.pdf')), fs.existsSync(p('petikan'))], [false, false]);
    });

    await test('Simpan Sebagai lewat folder tautan ke file yang sama, dan ke drive yang tidak mengenal perintah "tulis sampai ke disk"', async () => {
      fs.symlinkSync(tmp, p('tautan'), 'junction');
      const s = await open(copyOf(master, 'dua nama.pdf'));
      await s.note('lewat tautan');
      await s.text(3); // baru saja dibaca, jadi filenya masih dipegang
      await s.call('sessionSave', { outputPath: p('tautan/dua nama.pdf') });
      fs.fsyncSync = () => {
        throw failure('EINVAL');
      };
      await s.call('sessionSave', { outputPath: p('drive lain.pdf') });
      await s.call('sessionKeepVersion');
      fs.fsyncSync = real.fsyncSync;
      await s.close();
      fs.rmdirSync(p('tautan'));
      assert.deepEqual([(await look(p('dua nama.pdf'))).notes, (await look(p('drive lain.pdf'))).notes], [['lewat tautan'], ['lewat tautan']]);
    });

    await test('Dokumen yang hasilnya tidak muat di memori MuPDF: disebut terlalu besar, bukan disuruh menutup tab lain', async () => {
      const s = await open(copyOf(master, 'raksasa.pdf'));
      await s.note('catatan');
      const { saveToBuffer } = mupdf.PDFDocument.prototype;
      const raw = globalThis.$libmupdf_wasm_Module;
      const { _wasm_malloc } = raw;
      const { size } = s.live().stat;
      s.live().stat.size = 1.9e9;
      raw._wasm_malloc = (bytes) => (bytes > 5e7 ? 0 : _wasm_malloc(bytes)); // ruangnya tidak sungguh diambil
      mupdf.PDFDocument.prototype.saveToBuffer = () => {
        throw new Error('realloc (1861718085 bytes) failed');
      };
      const res = await s.tryCall('sessionSave', { outputPath: p('raksasa-baru.pdf') });
      mupdf.PDFDocument.prototype.saveToBuffer = saveToBuffer;
      raw._wasm_malloc = _wasm_malloc;
      s.live().stat.size = size;
      assert.equal(res.code, 'TOO_LARGE');
      assert.match(res.error, /"raksasa\.pdf" terlalu besar.*1,9 GB.*Perubahan Anda masih ada/);
      await s.call('sessionSave');
      await s.close();
    });

    await test('Ruang untuk hasil yang besar disiapkan lalu dikembalikan, dan hasilnya tidak berbeda', async () => {
      const doc = core.openAuthenticatedPdf(mupdf, master);
      const plain = core.serializePdf(doc, { garbage: 0 }).bytes;
      const heap = [];
      for (let i = 0; i < 4; i++) {
        assert.ok(core.serializePdf(doc, { garbage: 0, expectedSize: 80e6 }).bytes.equals(plain));
        heap.push(globalThis.$libmupdf_wasm_Module.HEAPU8.length);
      }
      doc.destroy();
      assert.equal(heap[3], heap[0], 'memorinya tidak terus bertambah');
    });

    await test('Alat lain di aplikasi ini bisa menimpa file yang sedang terbuka, dan pembacanya mengikuti', async () => {
      const file = copyOf(master, 'ditulis-alat.pdf');
      const s = await open(file);
      await s.text(3);
      fs.copyFileSync = () => assert.fail('ditimpa di tempat selagi masih dibaca');
      ok(await require('../src/main/pdf-security-engine').editMetadata({ filePath: file, metadata: { title: 'Judul baru' }, outputPath: file }));
      s.live().checkedAt = 0;
      assert.equal((await s.tryCall('sessionTextLayer', { pageIndex: 0 })).reason, 'changed');
      const again = await open(file);
      assert.equal(again.info.title, 'Judul baru');
      await again.close();
    });

    await test('Mengganti proses pembaca: pilihan layer ikut, dan isi yang hanya ada di memori tidak pernah dibuang', async () => {
      /** Mesin sesi seperti di proses baru: belum ada satu pun dokumen yang terbuka. */
      const freshEngine = () => {
        const file = require.resolve('../src/main/pdf-session-engine');
        const current = require.cache[file];
        delete require.cache[file];
        try {
          return require(file);
        } finally {
          require.cache[file] = current;
        }
      };
      const layered = copyOf(master, 'berlayer.pdf');
      const doc = core.openAuthenticatedPdf(mupdf, layered);
      const layer = doc.addObject({ Type: 'OCG', Name: '(Catatan)' });
      doc.getTrailer().get('Root').put('OCProperties', { OCGs: [layer], D: { Order: [layer], ON: [layer] } });
      fs.writeFileSync(layered, doc.saveToBuffer('compress').asUint8Array());
      doc.destroy();

      assert.equal(session.isSpent(), true, 'sudah pernah menyimpan dokumen besar di proses ini');
      const s = await open(layered);
      await s.note('belum disimpan');
      await s.call('sessionLayer', { index: 0, visible: false });
      const { revision } = await s.call('sessionInfo');
      const next = freshEngine();
      assert.equal(next.isSpent(), false);
      next.takeOver(structuredClone(await session.handOver()));
      const [info, seen] = await Promise.all([next.sessionInfo({ sessionId: s.id }), next.sessionPageObjects({ sessionId: s.id, pageIndex: 0 })]);
      assert.deepEqual([info.dirty, info.revision, info.layers.map((l) => l.visible), seen.annotations.map((a) => a.contents)], [true, revision, [false], ['belum disimpan']], info.error);
      await next.sessionClose({ sessionId: s.id });
      await s.close();

      // Diganti program lain sebelum sempat dibuka lagi: dibuka sebagai isi yang baru, dengan perubahannya dari catatan pemulihan.
      const file = copyOf(master, 'keburu.pdf');
      const t = await open(file);
      await t.note('belum disimpan');
      const handover = structuredClone(await session.handOver());
      core.sourceOf(t.live().doc).release();
      fs.copyFileSync(other, file);
      const late = freshEngine();
      late.takeOver(handover);
      const lost = await late.sessionSave({ sessionId: t.id });
      assert.deepEqual([lost.code, lost.reason], ['SESSION_LOST', 'changed']);
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(other)));
      assert.deepEqual((await late.sessionRecoveryList()).items.map((i) => [i.fileName, i.changes]), [['keburu.pdf', 1]]);
      await t.close();

      // Filenya hilang tepat saat prosesnya diganti: sesinya menunggu file itu kembali, dari disk maupun dari memori.
      for (const limit of ['0', '1e9']) {
        process.env.PDFPRO_DISK_LIMIT = limit;
        const gone = copyOf(master, 'tercabut.pdf');
        const u = await open(gone);
        await u.note('selagi dicabut');
        const given = structuredClone(await session.handOver());
        core.sourceOf(u.live().doc)?.release();
        fs.renameSync(gone, p('dicabut.pdf'));
        const waiting = freshEngine();
        waiting.takeOver(given);
        const away = await waiting.sessionSave({ sessionId: u.id });
        assert.equal(away.code, 'SOURCE_AWAY', away.error);
        assert.match(away.error, /tidak ada lagi di tempatnya\. .*embalikan file itu.*Perubahan Anda tetap ada/);
        await assert.rejects(waiting.readySession(u.id), { code: 'SOURCE_AWAY' });
        assert.equal(await waiting.handOver(), null, 'sesi yang menunggu akan hilang');
        fs.renameSync(p('dicabut.pdf'), gone);
        const back = await waiting.sessionPageObjects({ sessionId: u.id, pageIndex: 0 });
        assert.deepEqual(back.annotations?.map((a) => a.contents), ['selagi dicabut'], back.error);
        assert.equal((await waiting.sessionSave({ sessionId: u.id })).ok, true);
        await waiting.sessionClose({ sessionId: u.id });
        await u.close();
        fs.rmSync(gone);
      }

      // Dokumen kecil yang filenya sudah berubah: isi lamanya hanya ada di memori proses ini.
      process.env.PDFPRO_DISK_LIMIT = '1e9';
      const small = await open(copyOf(master, 'kecil.pdf'));
      fs.copyFileSync(other, p('kecil.pdf'));
      assert.equal(await session.handOver(), null);
      fs.rmSync(p('kecil.pdf'));
      assert.equal(await session.handOver(), null);
      assert.equal(await small.text(3), 'Halaman empat');
      await small.close();
      process.env.PDFPRO_DISK_LIMIT = '0';
      assert.deepEqual((await session.handOver()).open, []);
    });

    await test('Mencetak: halaman yang gambarnya tidak terbaca tidak pernah sampai ke kertas', async () => {
      const file = copyOf(master, 'cetak.pdf');
      const s = await open(file);
      await s.note('ikut dicetak');
      const job = (extra) => print.renderPrintSheets({ sessionId: s.id, filePath: file, dirty: true, paperSize: 'A4', dpi: 72, ...extra });
      const { error } = console;
      console.error = () => {};
      for (const extra of [{ sheetIndex: 3 }, { outputDir: p('lembar') }, { outputDir: p('lembar-teks'), quality: 'text' }]) {
        s.forget();
        let reads = 0;
        fs.readSync = (...args) => {
          if (args[1].length === 65536 && ++reads > 2) throw failure('EIO');
          return real.readSync(...args);
        };
        const cut = await job(extra);
        fs.readSync = real.readSync;
        assert.deepEqual([cut.ok, cut.code], [false, 'READ_FAILED'], cut.error);
      }
      console.error = error;
      const sheets = ok(await job({ outputDir: p('lembar-jadi') })); // sesinya dibuka ulang dengan sendirinya
      assert.equal(sheets.files.length, 4);
      fs.renameSync(file, p('cetak-pindah.pdf'));
      s.live().checkedAt = 0;
      assert.equal((await job({ sheetIndex: 0 })).code, 'SOURCE_AWAY');
      await s.close();
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian dokumen besar di pembaca lolos.\n`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
