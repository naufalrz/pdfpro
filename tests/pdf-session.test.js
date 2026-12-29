const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-session-test-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const session = require('../src/main/pdf-session-engine');
const forms = require('../src/main/pdf-forms-engine');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';
const at = (xNorm, yNorm, wNorm = 0.3, hNorm = 0.04) => ({ xNorm, yNorm, wNorm, hNorm });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Dijalankan sekali lagi oleh pdf-session-disk.test.js dengan semua dokumen dibaca dari disk, seperti file ratusan MB. */
const FROM_DISK = process.env.PDFPRO_DISK_LIMIT === '0';

async function runTests() {
  const mupdf = await core.getMuPDF();
  const p = (name) => path.join(tmp, name);
  let passed = 0;
  let total = 0;

  /** Hanya untuk dokumen yang seluruhnya di memori; yang dibaca dari disk tidak bisa mempertahankan isi file yang sudah diganti, lihat session-disk.test.js. */
  const testInMemory = (name, fn) => (FROM_DISK ? null : test(name, fn));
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

  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  function makePdf(name, pages, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    for (const { box = [0, 0, 595, 842], text = '', rotate = 0 } of pages) {
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      const resources = doc.newDictionary();
      resources.put('Font', fonts);
      doc.insertPage(-1, doc.addPage(box, rotate, resources, `BT /F1 18 Tf 60 ${box[3] - 80} Td (${text}) Tj ET`));
    }
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  /** PDF dari objek mentah ({ nomor: isi }), untuk susunan yang tidak ditulis MuPDF sendiri. */
  function rawPdf(name, objects) {
    const numbers = Object.keys(objects).map(Number);
    const size = Math.max(...numbers) + 1;
    let body = '%PDF-1.7\n';
    const offsets = {};
    for (const n of numbers) {
      offsets[n] = body.length;
      body += `${n} 0 obj\n${objects[n]}\nendobj\n`;
    }
    const xref = Array.from({ length: size }, (_, n) => (offsets[n] === undefined ? `0000000000 ${n ? '00000' : '65535'} f \n` : `${String(offsets[n]).padStart(10, '0')} 00000 n \n`)).join('');
    fs.writeFileSync(p(name), Buffer.from(`${body}xref\n0 ${size}\n${xref}trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF\n`, 'latin1'));
    return p(name);
  }
  async function open(filePath, extra = {}) {
    const info = ok(await session.sessionOpen({ filePath, ...extra }));
    const { sessionId } = info;
    const call = async (fn, payload = {}) => ok(await session[fn]({ sessionId, ...payload }));
    return {
      id: sessionId,
      info,
      call,
      tryCall: (fn, payload = {}) => session[fn]({ sessionId, ...payload }),
      create: async (spec) => (await call('sessionAnnotate', { actions: [{ action: 'create', spec: { pageIndex: 0, author: 'Budi', ...spec } }] })).ids[0],
      comments: async (pageIndex = 0) => (await call('sessionPageObjects', { pageIndex })).annotations,
      widgets: async (pageIndex = 0) => (await call('sessionPageObjects', { pageIndex })).widgets,
      text: async (pageIndex = 0) => (await call('sessionTextLayer', { pageIndex })).lines.map((l) => l.words.map((w) => w.t).join(' ')).join('\n'),
      /** Banyaknya titik gelap: cukup untuk melihat apakah sesuatu benar-benar tergambar. */
      ink: async (pageIndex = 0) => {
        const { data } = await call('sessionRender', { pageIndex, scale: 1.5 });
        let n = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 384) n++;
        return n;
      },
      close: () => session.sessionClose({ sessionId }),
    };
  }

  console.log('\n=== Menjalankan Pengujian Sesi Dokumen ===\n');
  try {
    const two = makePdf('dua.pdf', [{ text: 'Halaman satu' }, { text: 'Halaman dua' }]);
    const small = makePdf('kecil.pdf', [{ box: [0, 0, 298, 421], text: 'Kecil' }, { box: [0, 0, 298, 421], rotate: 90, text: 'Miring' }]);

    await test('Membuka: ukuran, izin, keadaan awal, dan pesan yang jelas untuk file bermasalah', async () => {
      const s = await open(two);
      assert.equal(s.info.pageCount, 2);
      assert.deepEqual([s.info.dirty, s.info.canUndo, s.info.canRedo, s.info.hasForm, s.info.encrypted], [false, false, false, false, false]);
      assert.equal(await s.text(), 'Halaman satu');
      await s.close();
      assert.equal((await s.tryCall('sessionInfo')).ok, false, 'sesi yang sudah ditutup ditolak');
      fs.writeFileSync(p('bukan.pdf'), 'ini bukan pdf');
      assert.equal((await session.sessionOpen({ filePath: p('bukan.pdf') })).ok, false);
      const missing = await session.sessionOpen({ filePath: p('tidak-ada.pdf') });
      assert.match(missing.error, /tidak ditemukan/i);
      const locked = makePdf('kunci.pdf', [{ text: 'Rahasia' }], 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
      const refused = await session.sessionOpen({ filePath: locked });
      assert.equal(refused.code, 'PASSWORD_REQUIRED');
      const opened = await open(locked, { password: 'buka' });
      assert.equal(await opened.text(), 'Rahasia');
      await opened.close();
    });

    await test('Dokumen yang ditutup selagi gambar mininya dibuat: berhenti, dan halaman sisanya tidak dianggap rusak', async () => {
      const s = await open(two);
      let closing = null;
      const res = await session.sessionThumbnails({ sessionId: s.id, pageIndexes: [0, 1] }, () => (closing ||= s.close()));
      await closing;
      assert.deepEqual([res.ok, res.cancelled, res.items], [false, true, undefined]);
    });

    await test('Urungkan lalu ulang: isian formulir dengan huruf apa pun tetap tergambar', async () => {
      const at0 = (y, h = 0.03) => ({ pageIndex: 0, ...at(0.1, y, 0.4, h) });
      const form = ok(
        await forms.fillAndCreateFormFields({
          filePath: two,
          outputPath: p('formulir.pdf'),
          newFields: [
            { kind: 'text', name: 'nama', ...at0(0.3) },
            { kind: 'multiline', name: 'alamat', ...at0(0.4, 0.08) },
            { kind: 'checkbox', name: 'setuju', exportValue: 'Ya', ...at0(0.5) },
            { kind: 'dropdown', name: 'kota', options: ['Bandung', 'Jakarta'], ...at0(0.6) },
          ],
        })
      ).outputPath;
      const s = await open(form);
      const names = (await s.widgets()).map((w) => w.name);
      const base = await s.ink();
      for (const [name, value] of [['nama', 'Andi'], ['nama', 'Ωμέγα André'], ['alamat', 'Jl. Merdeka 1\nКиїв'], ['setuju', true], ['kota', 'Jakarta']]) {
        const fill = () => s.call('sessionSetField', { pageIndex: 0, widgetIndex: names.indexOf(name), value });
        await fill();
        const filled = await s.ink();
        await s.call('sessionUndo');
        const undone = await s.ink();
        await fill();
        const again = await s.ink();
        await s.call('sessionUndo');
        await s.call('sessionRedo');
        const redone = await s.ink();
        await s.call('sessionUndo');
        assert.ok(filled !== base, `${name}: isian harus terlihat`);
        assert.deepEqual([undone, again, redone], [base, filled, filled], name);
      }
      await s.close();
    });

    await test('Urungkan lalu ulang: halaman sisipan, halaman pengganti, dan lampiran tetap utuh', async () => {
      const s = await open(two);
      const before = await s.ink(1);
      for (const payload of [{ op: 'insertFile', at: 1, filePath: small, pageRange: '1' }, { op: 'replaceFile', pages: [1], filePath: small, sourceStart: 0 }]) {
        await s.call('sessionPages', payload);
        const first = await s.ink(1);
        assert.equal(await s.text(1), 'Kecil');
        await s.call('sessionUndo');
        assert.deepEqual([await s.ink(1), await s.text(1)], [before, 'Halaman dua']);
        await s.call('sessionPages', payload);
        assert.equal(await s.ink(1), first, payload.op);
        await s.call('sessionUndo');
      }
      fs.writeFileSync(p('catatan.txt'), 'isi catatan');
      for (let i = 0; i < 2; i++) {
        const res = await s.call('sessionEditAttachments', { add: [p('catatan.txt')] });
        assert.deepEqual(res.attachments.map((a) => a.name || a.fileName), ['catatan.txt']);
        await s.call('sessionAttachment', { name: 'catatan.txt', outputPath: p(`keluar${i}.txt`) });
        assert.equal(fs.readFileSync(p(`keluar${i}.txt`), 'utf8'), 'isi catatan');
        assert.deepEqual((await s.call('sessionUndo')).attachments || [], []);
      }
      await s.close();
    });

    await test('Waktu ubah komentar diperbarui setiap kali komentarnya diubah', async () => {
      const s = await open(two);
      const id = await s.create({ type: 'note', contents: 'a', createdAt: '2020-01-02T03:04:05.000Z', ...at(0.1, 0.1, 0.03, 0.02) });
      const [made] = await s.comments();
      assert.equal(made.modifiedAt, '2020-01-02T03:04:05.000Z');
      await s.call('sessionAnnotate', { actions: [{ action: 'update', pageIndex: 0, id, patch: { contents: 'b' } }] });
      const [edited] = await s.comments();
      assert.equal(edited.createdAt, '2020-01-02T03:04:05.000Z');
      assert.ok(Date.now() - Date.parse(edited.modifiedAt) < 60_000, edited.modifiedAt);
      await s.close();
    });

    await test('Salin dan tempel komentar: halaman beda ukuran, dokumen lain, sesudah aslinya dihapus atau tabnya ditutup', async () => {
      const s = await open(two);
      const t = await open(small);
      const size = (a, pages) => [a.wNorm * pages[a.pageIndex].width, a.hNorm * pages[a.pageIndex].height];
      const close = (actual, expected, label) => actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 0.6, `${label}: ${actual} ≠ ${expected}`));
      assert.match((await s.tryCall('sessionPasteComment', { pageIndex: 0 })).error, /Belum ada/);

      fs.writeFileSync(p('lampiran.txt'), 'lampiran é');
      const specs = [
        { type: 'rectangle', color: '#2563eb', contents: 'kotak', ...at(0.2, 0.3, 0.2, 0.1) },
        { type: 'ink', color: '#dc2626', inkList: [[[0.1, 0.1], [0.2, 0.2], [0.3, 0.1]]] },
        { type: 'arrow', line: [0.1, 0.5, 0.4, 0.6] },
        { type: 'polygon', vertices: [[0.1, 0.1], [0.3, 0.1], [0.2, 0.3]] },
        { type: 'freetext', contents: 'Ωμέγα teks', fontSize: 14, ...at(0.1, 0.7, 0.4, 0.05) },
        { type: 'callout', contents: 'lihat sini', ...at(0.5, 0.5, 0.2, 0.05), calloutLine: [[0.1, 0.4], [0.4, 0.52], [0.5, 0.52]] },
        { type: 'highlight', quads: [[0.1, 0.08, 0.4, 0.08, 0.1, 0.11, 0.4, 0.11]] },
        { type: 'image', image: `data:image/png;base64,${PNG}`, ...at(0.1, 0.2, 0.2, 0.1) },
        { type: 'stamp', stamp: { label: 'DISETUJUI', color: '#059669' }, ...at(0.1, 0.4, 0.3, 0.05) },
        { type: 'attachment', filePath: p('lampiran.txt'), fileName: 'lampiran.txt', ...at(0.8, 0.8, 0.03, 0.02) },
      ];
      for (const spec of specs) {
        const id = await s.create(spec);
        const original = (await s.comments()).find((a) => a.id === id);
        await s.call('sessionCopyComment', { pageIndex: 0, id });

        // halaman yang sama: bergeser; tempelan kedua bergeser lagi
        const a1 = (await s.call('sessionPasteComment', { pageIndex: 0, author: 'Cici' })).ids[0];
        const a2 = (await s.call('sessionPasteComment', { pageIndex: 0, author: 'Cici' })).ids[0];
        const list = await s.comments();
        const [c1, c2] = [a1, a2].map((x) => list.find((a) => a.id === x));
        assert.equal(c1.author, 'Cici');
        close(size(c1, s.info.pages), size(original, s.info.pages), `${spec.type}: ukuran di halaman sama`);
        close([(c1.xNorm - original.xNorm) * 595, (c2.xNorm - original.xNorm) * 595], [14, 28], `${spec.type}: geser`);

        // dokumen lain dengan kertas setengah ukuran: ukuran di kertas tetap, sesudah aslinya dihapus
        await s.call('sessionAnnotate', { actions: [{ action: 'delete', pageIndex: 0, id }] });
        for (const pageIndex of [0, 1]) {
          const other = (await t.call('sessionPasteComment', { pageIndex, author: 'Cici' })).ids[0];
          const pasted = (await t.comments(pageIndex)).find((a) => a.id === other);
          assert.equal(pasted.type, spec.type === 'stamp' ? 'stamp' : spec.type, spec.type);
          assert.equal(pasted.contents || '', original.contents || '', spec.type);
          close(size(pasted, t.info.pages), size(original, s.info.pages), `${spec.type}: ukuran di dokumen lain, halaman ${pageIndex + 1}`);
          assert.ok(pasted.xNorm >= -1e-6 && pasted.xNorm + pasted.wNorm <= 1 + 1e-6 && pasted.yNorm >= -1e-6 && pasted.yNorm + pasted.hNorm <= 1 + 1e-6, `${spec.type}: tetap di dalam halaman`);
          if (spec.type === 'attachment') {
            await t.call('sessionAttachment', { pageIndex, id: other, outputPath: p('tempel.txt') });
            assert.equal(fs.readFileSync(p('tempel.txt'), 'utf8'), 'lampiran é');
          }
        }
        // ditempel lagi di dokumen asal walau aslinya sudah tidak ada
        await s.call('sessionPasteComment', { pageIndex: 1 });
      }
      await s.close();
      const before = (await t.comments(0)).length;
      await t.call('sessionPasteComment', { pageIndex: 0 });
      assert.equal((await t.comments(0)).length, before + 1, 'tab asal sudah ditutup');
      await t.close();
    });

    await test('Komentar yang lebih besar dari halaman tujuan diperkecil supaya muat', async () => {
      const s = await open(two);
      const t = await open(small);
      const id = await s.create({ type: 'ellipse', ...at(0.05, 0.05, 0.9, 0.5) });
      await s.call('sessionCopyComment', { pageIndex: 0, id });
      await t.call('sessionPasteComment', { pageIndex: 0 });
      const [a] = await t.comments(0);
      assert.ok(a.wNorm <= 1 + 1e-6 && a.hNorm <= 1 + 1e-6);
      const ratio = (a.wNorm * 298) / (a.hNorm * 421);
      assert.ok(Math.abs(ratio - (0.9 * 595) / (0.5 * 842)) < 0.02, `perbandingan sisi tetap: ${ratio}`);
      await s.close();
      await t.close();
    });

    await test('Impor komentar: lampiran tidak menitip file sementara, yang sudah ada tidak digandakan, catatan ikut', async () => {
      const s = await open(two);
      await s.create({ type: 'attachment', filePath: p('lampiran.txt'), fileName: 'data.txt', ...at(0.8, 0.8, 0.03, 0.02) });
      const parent = await s.create({ type: 'note', contents: 'Cek angka ini', ...at(0.1, 0.1, 0.03, 0.02) });
      await s.call('sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: 0, replyTo: parent, author: 'Cici', contents: 'Sudah' } }] });
      await s.call('sessionExportComments', { outputPath: p('komentar.fdf') });
      const s2 = await open(two);
      const res = await s2.call('sessionImportComments', { filePath: p('komentar.fdf') });
      assert.deepEqual([res.imported, res.replies, res.duplicates], [2, 1, 0]);
      const list = await s2.comments();
      const file = list.find((a) => a.type === 'attachment');
      await s2.call('sessionAttachment', { pageIndex: 0, id: file.id, outputPath: p('impor.txt') });
      assert.equal(fs.readFileSync(p('impor.txt'), 'utf8'), 'lampiran é');
      const again = await s2.tryCall('sessionImportComments', { filePath: p('komentar.fdf') });
      assert.match(again.error, /sudah ada/);
      await s2.call('sessionUndo');
      assert.equal((await s2.comments()).length, 0, 'seluruh impor = satu langkah');
      await s2.close();
      await s.close();
    });

    await test('Halaman: putar, hapus, susun, gandakan, kosong, dan nomor halaman bisa diurungkan satu per satu', async () => {
      const s = await open(makePdf('lima.pdf', [1, 2, 3, 4, 5].map((n) => ({ text: `Isi ${n}` }))));
      const order = async () => {
        const { pageCount } = await s.call('sessionInfo');
        const out = [];
        for (let i = 0; i < pageCount; i++) out.push((await s.text(i)).replace('Isi ', '') || '-');
        return out.join('');
      };
      const steps = [
        [{ op: 'delete', pages: [1] }, '1345'],
        [{ op: 'reorder', order: [3, 0, 1, 2] }, '5134'],
        [{ op: 'arrange', sequence: [0, 0, 2] }, '553'],
        [{ op: 'insertBlank', at: 1 }, '5-53'],
      ];
      const seen = ['12345'];
      for (const [payload, expected] of steps) {
        await s.call('sessionPages', payload);
        assert.equal(await order(), expected, payload.op);
        seen.push(expected);
      }
      for (let i = seen.length - 2; i >= 0; i--) {
        await s.call('sessionUndo');
        assert.equal(await order(), seen[i], `urung ke langkah ${i}`);
      }
      for (let i = 1; i < seen.length; i++) {
        await s.call('sessionRedo');
        assert.equal(await order(), seen[i], `ulang ke langkah ${i}`);
      }
      const turned = await s.call('sessionPages', { op: 'rotate', pages: [0], delta: 90 });
      assert.deepEqual([turned.pages[0].width, turned.pages[0].height], [842, 595]);
      await s.call('sessionPages', { op: 'labels', from: 0, to: 1, style: 'r', first: 4 });
      assert.deepEqual((await s.call('sessionInfo')).pages.slice(0, 2).map((x) => x.label), ['iv', 'v']);
      assert.match((await s.tryCall('sessionPages', { op: 'delete', pages: [0, 1, 2, 3] })).error, /menyisakan/);
      await s.close();
    });

    await test('Halaman: setiap perubahan susunan menyebut letak lama halamannya, juga saat diurungkan', async () => {
      const s = await open(makePdf('letak.pdf', [1, 2, 3, 4].map((n) => ({ text: `Isi ${n}` }))));
      const places = async (fn, payload) => (await s.call(fn, payload)).places;
      assert.deepEqual(await places('sessionPages', { op: 'delete', pages: [1] }), [0, 2, 3]);
      assert.deepEqual(await places('sessionUndo'), [0, -1, 1, 2], 'halaman yang kembali belum punya letak lama');
      assert.deepEqual(await places('sessionRedo'), [0, 2, 3]);
      assert.deepEqual(await places('sessionPages', { op: 'insertBlank', at: 1 }), [0, -1, 1, 2]);
      assert.deepEqual(await places('sessionPages', { op: 'reorder', order: [3, 0, 1, 2] }), [3, 0, 1, 2]);
      assert.deepEqual(await places('sessionUndo'), [1, 2, 3, 0]);
      // Halaman yang diputar tetap di tempatnya, walaupun teksnya harus dibaca lagi.
      assert.deepEqual(await places('sessionPages', { op: 'rotate', pages: [2], delta: 90 }), [0, 1, 2, 3]);
      await s.close();
    });

    await test('Menyimpan: password dan isi tetap, dan tanda "belum disimpan" mengikuti langkah', async () => {
      const locked = makePdf('kunci2.pdf', [{ text: 'Rahasia' }], 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
      const s = await open(locked, { password: 'buka' });
      await s.create({ type: 'note', contents: 'satu', ...at(0.1, 0.1, 0.03, 0.02) });
      await s.create({ type: 'note', contents: 'dua', ...at(0.2, 0.1, 0.03, 0.02) });
      const saved = await s.call('sessionSave', { outputPath: locked });
      assert.equal(saved.dirty, false);
      assert.equal((await session.sessionOpen({ filePath: locked })).code, 'PASSWORD_REQUIRED', 'masih terkunci');
      assert.deepEqual([saved.canUndo, saved.canRedo], [false, false], 'riwayat mulai dari awal, seperti Acrobat');
      const third = await s.create({ type: 'note', contents: 'tiga', ...at(0.3, 0.1, 0.03, 0.02) });
      assert.equal((await s.call('sessionInfo')).dirty, true);
      const undone = await s.call('sessionUndo');
      assert.equal(undone.dirty, false, 'kembali ke keadaan tersimpan');
      assert.equal((await s.comments()).some((c) => c.id === third), false);
      await s.close();
      const again = await open(locked, { password: 'buka' });
      assert.deepEqual((await again.comments()).map((a) => a.contents), ['satu', 'dua']);
      await again.close();
    });

    await test('Gagal menyimpan atau mengurungkan tidak menghilangkan pekerjaan, walau file sisipannya sudah hilang atau berubah', async () => {
      const inserted = p('sisipan.pdf');
      const attached = p('ikut.txt');
      fs.mkdirSync(p('folder.pdf'));
      for (const fate of ['hilang', 'berubah']) {
        fs.copyFileSync(small, inserted);
        fs.writeFileSync(attached, 'isi lama');
        const s = await open(two);
        await s.call('sessionPages', { op: 'insertFile', at: 1, filePath: inserted, pageRange: '1' });
        await s.call('sessionEditAttachments', { add: [attached] });
        const clip = await s.create({ type: 'attachment', filePath: attached, ...at(0.8, 0.8, 0.03, 0.02) });
        await s.create({ type: 'note', contents: 'penting', ...at(0.1, 0.1, 0.03, 0.02) });
        if (fate === 'hilang') [inserted, attached].forEach((file) => fs.rmSync(file));
        else {
          fs.copyFileSync(two, inserted);
          fs.writeFileSync(attached, 'isi baru');
        }
        const look = async () => {
          const info = await s.call('sessionInfo');
          const texts = [];
          for (let i = 0; i < info.pageCount; i++) texts.push(await s.text(i));
          const files = [];
          for (const which of [{ name: 'ikut.txt' }, { pageIndex: 0, id: clip }]) {
            await s.call('sessionAttachment', { ...which, outputPath: p('periksa.txt') });
            files.push(fs.readFileSync(p('periksa.txt'), 'utf8'));
          }
          return { texts, files, comments: (await s.comments()).map((a) => a.contents), undo: info.undoLabel, redo: info.redoLabel, dirty: info.dirty };
        };
        const before = await look();
        assert.deepEqual([before.texts, before.files], [['Halaman satu', 'Kecil', 'Halaman dua'], ['isi lama', 'isi lama']]);

        const failed = await s.tryCall('sessionSave', { outputPath: p('folder.pdf') }); // nama folder, jadi tidak bisa ditulis
        assert.match(failed.error, /tidak bisa ditulis/);
        assert.deepEqual(await look(), before, `${fate}: sesudah gagal menyimpan`);

        await s.call('sessionExtract', { pages: [0], outputPath: p('satu.pdf') });
        for (let i = 0; i < 4; i++) await s.call('sessionUndo');
        assert.equal((await s.call('sessionInfo')).pageCount, 2);
        for (let i = 0; i < 4; i++) await s.call('sessionRedo');
        assert.deepEqual(await look(), before, `${fate}: sesudah diurungkan dan diulangi`);

        await s.call('sessionSave', { outputPath: p('jadi.pdf') });
        assert.deepEqual(await look(), { ...before, undo: null, dirty: false });
        await s.close();
      }
      assert.deepEqual(ok(await session.sessionRecoveryList()).items, []);
    });

    await test('Langkah yang tidak bisa diputar ulang ditolak tanpa mengubah dokumennya', async () => {
      const own = p('rusak-asal.pdf');
      const damaged = fs.readFileSync(two);
      fs.writeFileSync(own, damaged.subarray(0, damaged.lastIndexOf('startxref')));
      const s = await open(own);
      assert.equal(s.info.repaired, true);
      await s.create({ type: 'note', contents: 'satu', ...at(0.1, 0.1, 0.03, 0.02) });
      await s.create({ type: 'note', contents: 'dua', ...at(0.2, 0.1, 0.03, 0.02) });
      await s.call('sessionExtract', { pages: [0], outputPath: p('satu.pdf') });
      fs.rmSync(own); // file rusak tidak bisa diambil kembali dari memori
      const refused = await s.tryCall('sessionUndo');
      assert.match(refused.error, /tetap seperti sekarang/);
      const info = await s.call('sessionInfo');
      assert.deepEqual([(await s.comments()).length, info.dirty, info.undoLabel], [2, true, 'Tambah komentar']);
      await s.call('sessionSave', { outputPath: p('selamat.pdf') });
      assert.equal((await s.comments()).length, 2);
      await s.close();
    });

    await test('Daftar isi yang diubah sesudah mengekstrak halaman tetap menunjuk halaman yang benar saat diputar ulang', async () => {
      // Objek 11-13 tidak terpakai, seperti di file yang pernah diubah bertahap: nomor bookmark bergeser saat dokumen diserialkan.
      const n = 8;
      const objects = { 1: '<</Type/Catalog/Pages 2 0 R/Outlines 14 0 R>>', 2: `<</Type/Pages/Count ${n}/Kids[${Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ')}]>>`, 11: '<</Lama 1>>', 12: '<</Lama 2>>', 13: '<</Lama 3>>', 14: `<</Type/Outlines/First 15 0 R/Last ${14 + n} 0 R/Count ${n}>>` };
      for (let i = 0; i < n; i++) {
        objects[3 + i] = '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Resources<<>>>>';
        objects[15 + i] = `<</Title(Bab ${i + 1})/Parent 14 0 R/Dest[${3 + i} 0 R/Fit]${i ? `/Prev ${14 + i} 0 R` : ''}${i < n - 1 ? `/Next ${16 + i} 0 R` : ''}>>`;
      }
      const book = rawPdf('buku.pdf', objects);
      const chapters = (outline) => outline.map((node) => `${node.title} → ${node.pageIndex + 1}`);
      const s = await open(book);
      await s.create({ type: 'note', contents: 'x', ...at(0.1, 0.1, 0.05, 0.04) });
      await s.call('sessionExtract', { pages: [0], outputPath: p('satu.pdf') });
      const tree = (await s.call('sessionInfo')).outline;
      tree[7].title = 'Penutup';
      tree[2].children = tree.splice(3, 2); // Bab 4 dan 5 menjadi anak Bab 3
      const expected = [...['Bab 1 → 1', 'Bab 2 → 2', 'Bab 3 → 3', 'Bab 6 → 6', 'Bab 7 → 7', 'Penutup → 8'], 'Bab 4 → 4', 'Bab 5 → 5'];
      const list = (outline) => [...chapters(outline), ...chapters(outline[2].children)];
      assert.deepEqual(list((await s.call('sessionOutline', { tree })).outline), expected);
      for (const fn of ['sessionUndo', 'sessionUndo', 'sessionRedo', 'sessionRedo']) await s.call(fn);
      assert.deepEqual(list((await s.call('sessionInfo')).outline), expected, 'urungkan lalu ulangi');
      await wait(1500);
      await session.sessionClose({ sessionId: s.id, keepRecovery: true });
      const back = await open(book, { recoverId: s.info.recoveryId });
      assert.deepEqual(list(back.info.outline), expected, 'dipulihkan');
      await back.close();
    });

    await testInMemory('Simpan Sebagai tanpa perubahan menulis dokumen yang sedang dibuka, walau file asalnya hilang, ditimpa, atau rusak', async () => {
      const own = p('asal.pdf');
      const original = fs.readFileSync(two);
      for (const change of [() => fs.rmSync(own), () => fs.copyFileSync(small, own)]) {
        fs.writeFileSync(own, original);
        const s = await open(own);
        await s.call('sessionExtract', { pages: [1], outputPath: p('satu.pdf') });
        change();
        await s.call('sessionSave', { outputPath: p('salinan.pdf') });
        assert.ok(fs.readFileSync(p('salinan.pdf')).equals(original), 'salinan persis');
        await s.close();
      }
      fs.writeFileSync(own, original);
      const gone = await open(own);
      fs.rmSync(own);
      await gone.call('sessionSave');
      assert.ok(fs.readFileSync(own).equals(original), 'Simpan mengembalikan file yang terhapus');
      await gone.close();

      fs.writeFileSync(own, original.subarray(0, original.lastIndexOf('startxref')));
      const s = await open(own);
      assert.match(s.info.warnings.join(' '), /Simpan ulang untuk memperbaiki/);
      await s.call('sessionSave', { outputPath: p('diperbaiki.pdf') });
      await s.close();
      const fixed = await open(p('diperbaiki.pdf'));
      assert.deepEqual([fixed.info.repaired, await fixed.text(1)], [false, 'Halaman dua']);
      await fixed.close();
    });

    await testInMemory('Isi yang sedang dikerjakan tetap tersedia sebagai file walau aslinya berubah atau hilang, lalu dibuang bersama sesinya', async () => {
      const file = makePdf('dikerjakan.pdf', [{ text: 'Versi lama' }, { text: 'Halaman dua' }]);
      const before = fs.readFileSync(file);
      const a = await open(file);
      assert.ok(Math.abs(a.info.mtimeMs - fs.statSync(file).mtimeMs) < 1, 'waktu ubah file ikut dilaporkan');
      makePdf('dikerjakan.pdf', [{ text: 'Versi baru' }]);
      const kept = (await a.call('sessionKeepVersion')).filePath;
      assert.equal(path.basename(kept), 'dikerjakan.pdf');
      assert.ok(fs.readFileSync(kept).equals(before), 'isinya sama dengan saat dibuka');
      fs.rmSync(file);
      assert.equal((await a.call('sessionKeepVersion')).filePath, kept, 'salinan yang sama dipakai lagi');
      const b = await open(kept);
      assert.equal(b.info.pageCount, 2);
      await b.call('sessionClose');
      await a.call('sessionClose');
      assert.ok(!fs.existsSync(path.dirname(kept)), 'folder sementaranya tertinggal');
    });

    await testInMemory('File yang diubah program lain dikenali, simpanan sendiri tidak dianggap perubahan, dan yang hilang disebut hilang', async () => {
      const file = makePdf('periksa.pdf', [{ text: 'Satu' }]);
      const s = await open(file);
      const look = async () => {
        const { changedOnDisk, missingOnDisk } = await s.call('sessionInfo', { checkDisk: true });
        return [changedOnDisk, missingOnDisk];
      };
      assert.deepEqual(await look(), [false, undefined]);
      await s.create({ type: 'note', contents: 'baru', ...at(0.1, 0.1, 0.03, 0.02) });
      const [during] = await Promise.all([look(), s.call('sessionSave')]);
      assert.deepEqual(during, [false, undefined], 'diperiksa tepat selagi disimpan');
      assert.deepEqual(await look(), [false, undefined]);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 60000));
      assert.deepEqual(await look(), [true, undefined]);
      fs.rmSync(file);
      assert.deepEqual(await look(), [undefined, true]);
      await s.close();
    });

    await test('Halaman kosong seukuran halaman di sebelahnya, walau potongan dan putaran halaman diwarisi', async () => {
      const page = '<</Type/Page/Parent 2 0 R/Resources<<>>>>';
      const s = await open(rawPdf('warisan.pdf', { 1: '<</Type/Catalog/Pages 2 0 R>>', 2: '<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]/MediaBox[0 0 960 700]/CropBox[59 52 901 647]/Rotate 90>>', 3: page, 4: page }));
      const { pages } = await s.call('sessionPages', { op: 'insertBlank', at: 1 });
      assert.deepEqual(pages.map(({ width, height }) => [width, height]), [[595, 842], [595, 842], [595, 842]]);
      await s.close();
    });

    await test('Cari menemukan isian formulir, kolom berkotak, dan kotak teks, dan mengikuti perubahannya', async () => {
      const fields = [
        { kind: 'text', name: 'nama', value: 'Zulkarnain Hakim', pageIndex: 0, ...at(0.1, 0.3, 0.4, 0.03) },
        { kind: 'comb', name: 'nik', maxLength: 16, value: '3273012345678901', pageIndex: 0, ...at(0.1, 0.4, 0.8, 0.03) },
        { kind: 'dropdown', name: 'kota', options: ['Medan', 'Pontianak'], value: 'Medan', pageIndex: 1, ...at(0.1, 0.5, 0.3, 0.03) },
      ];
      const form = ok(await forms.fillAndCreateFormFields({ filePath: two, outputPath: p('terisi.pdf'), newFields: fields })).outputPath;
      const s = await open(form);
      const find = async (query) => (await s.call('sessionSearch', { query })).matches;
      const inside = (m, field) => m.rects.every((r) => r.xNorm >= field.xNorm - 0.01 && r.yNorm >= field.yNorm - 0.01 && r.xNorm + r.wNorm <= field.xNorm + field.wNorm + 0.01 && r.yNorm + r.hNorm <= field.yNorm + field.hNorm + 0.01);
      for (const [query, field] of [['zulkarnain', fields[0]], ['327301', fields[1]], ['345678', fields[1]], ['medan', fields[2]]]) {
        const found = await find(query);
        assert.deepEqual(found.map((m) => m.pageIndex), [field.pageIndex], query);
        assert.ok(inside(found[0], field), `${query}: ${JSON.stringify(found[0].rects)}`);
      }
      const [digits] = (await find('345678'))[0].rects; // angka ke-8 sampai ke-13 dari 16 kotak
      assert.ok(Math.abs(digits.xNorm - 0.45) < 0.01 && Math.abs(digits.wNorm - 0.3) < 0.01, JSON.stringify(digits));

      await s.create({ type: 'freetext', contents: 'Persetujuan direksi', ...at(0.1, 0.7, 0.4, 0.05) });
      assert.equal((await find('direksi')).length, 1);
      await s.call('sessionSetField', { pageIndex: 0, widgetIndex: (await s.widgets()).findIndex((w) => w.name === 'nama'), value: 'Rahmawati' });
      assert.deepEqual([(await find('zulkarnain')).length, (await find('rahmawati')).length], [0, 1]);
      await s.call('sessionUndo');
      assert.deepEqual([(await find('zulkarnain')).length, (await find('rahmawati')).length], [1, 0]);
      await s.close();
    });

    await test('Layer yang disembunyikan tetap tersembunyi sesudah mengekstrak, mengurungkan, dan menyimpan', async () => {
      const layered = rawPdf('layer.pdf', {
        1: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[5 0 R 6 0 R]/D<</Order[5 0 R 6 0 R]>>>>>>',
        2: '<</Type/Pages/Count 1/Kids[3 0 R]>>',
        3: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Properties<</A 5 0 R/B 6 0 R>>>>>>',
        4: '<</Length 76>>\nstream\n/OC /A BDC 0 0 100 100 re f EMC /OC /B BDC 150 150 100 100 re f EMC        \nendstream',
        5: '<</Type/OCG/Name(Gambar)>>',
        6: '<</Type/OCG/Name(Ukuran)>>',
      });
      const s = await open(layered);
      const full = await s.ink();
      await s.call('sessionLayer', { index: 1, visible: false });
      const half = await s.ink();
      assert.ok(half > 0 && half < full * 0.6, `${half} dari ${full}`);
      await s.create({ type: 'highlight', quads: [[0.9, 0.9, 0.95, 0.9, 0.9, 0.95, 0.95, 0.95]] });
      await s.call('sessionExtract', { pages: [0], outputPath: p('satu.pdf') });
      await s.call('sessionUndo');
      assert.equal(await s.ink(), half, 'sesudah diurungkan');
      const saved = await s.call('sessionSave', { outputPath: p('layer-jadi.pdf') });
      assert.deepEqual([await s.ink(), saved.layers.filter((l) => !l.visible).length], [half, 1], 'sesudah disimpan');
      await s.close();
    });

    await test('Pemulihan: perubahan yang belum disimpan bisa dikembalikan, dan catatannya hilang sesudah disimpan', async () => {
      const s = await open(two);
      await s.create({ type: 'note', contents: 'jangan hilang', ...at(0.1, 0.1, 0.03, 0.02) });
      await s.call('sessionPages', { op: 'rotate', pages: [1], delta: 90 });
      await wait(1500);
      const { items } = ok(await session.sessionRecoveryList());
      assert.equal(items.length, 1);
      assert.equal(items[0].changes, 2);
      fs.renameSync(two, `${two}.pindah`);
      assert.deepEqual(ok(await session.sessionRecoveryList()).items, [], 'filenya sedang tidak ada');
      fs.renameSync(`${two}.pindah`, two);
      assert.equal(ok(await session.sessionRecoveryList()).items.length, 1, 'catatannya tetap disimpan');
      await session.sessionClose({ sessionId: s.id, keepRecovery: true });
      const back = await open(two, { recoverId: items[0].id });
      assert.deepEqual((await back.comments()).map((a) => a.contents), ['jangan hilang']);
      assert.equal(back.info.pages[1].width, 842);
      assert.equal(back.info.dirty, true);
      await back.call('sessionSave', { outputPath: p('pulih.pdf') });
      await wait(1500);
      await back.close();
      assert.deepEqual(ok(await session.sessionRecoveryList()).items, []);
    });

    await test('Pemulihan: catatan untuk file di drive yang sedang tidak terjangkau tetap disebut, dengan tanda', async () => {
      const letter = [...'ZYXWVUTSRQPONM'].find((l) => !fs.existsSync(`${l}:\\`)); // drive yang dicabut dijawab sama dengan drive yang diam
      const record = path.join(process.env.PDFPRO_RECOVERY_DIR, 'jauh.json');
      fs.writeFileSync(record, JSON.stringify({ version: 1, filePath: `${letter}:\\arsip\\surat.pdf`, size: 1, mtimeMs: 1, savedAt: new Date().toISOString(), needsPassword: false, ops: [{}] }));
      assert.deepEqual(ok(await session.sessionRecoveryList()).items.map((i) => [i.id, i.away]), [['jauh.json', true]]);
      fs.rmSync(record);
    });

    await test('Memeriksa file di disk selagi tabnya ditutup: dijawab sudah ditutup, tanpa menyentuh dokumennya', async () => {
      const s = await open(two);
      const asking = s.tryCall('sessionInfo', { checkDisk: true });
      await s.close();
      assert.equal((await asking).code, 'SESSION_LOST');
    });

    await test('Pemulihan: halaman sisipan dan lampiran kembali walau file asalnya sudah tidak ada; password dan sisa salinannya tidak tertinggal', async () => {
      const dir = process.env.PDFPRO_RECOVERY_DIR;
      const locked = makePdf('kunci3.pdf', [{ text: 'Rahasia' }], 'encrypt=aes-256,user-password=buka-ini,owner-password=pemilik');
      fs.writeFileSync(p('ikut.txt'), 'isi lama');
      const work = async () => {
        const s = await open(two);
        assert.equal((await s.tryCall('sessionPages', { op: 'insertFile', at: 1, filePath: locked })).code, 'PASSWORD_REQUIRED');
        await s.call('sessionPages', { op: 'insertFile', at: 1, filePath: locked, password: 'buka-ini' });
        await s.call('sessionEditAttachments', { add: [p('ikut.txt')] });
        await s.create({ type: 'note', contents: 'terakhir', ...at(0.1, 0.1, 0.03, 0.02) });
        await wait(1500);
        await session.sessionClose({ sessionId: s.id, keepRecovery: true });
        return s.info.recoveryId;
      };
      const id = await work();
      assert.ok(!fs.readFileSync(path.join(dir, id), 'utf8').includes('buka-ini'), 'password file sisipan tertulis di catatan pemulihan');
      fs.rmSync(locked);
      fs.rmSync(p('ikut.txt'));
      const back = await open(two, { recoverId: id });
      assert.deepEqual([back.info.warnings, back.info.pageCount, await back.text(1), back.info.attachments.map((a) => a.name)], [undefined, 3, 'Rahasia', ['ikut.txt']]);
      await back.close();
      assert.deepEqual(fs.readdirSync(dir), [], 'ditutup tanpa disimpan');

      // Salinannya ikut hilang dari disk: yang tidak bisa dipulihkan dilaporkan, dan catatannya disimpan untuk dicoba lagi.
      fs.writeFileSync(p('ikut.txt'), 'isi lama');
      makePdf('kunci3.pdf', [{ text: 'Rahasia' }], 'encrypt=aes-256,user-password=buka-ini,owner-password=pemilik');
      const second = await work();
      const copies = path.join(dir, second.replace('.json', ''));
      const saved = fs.readdirSync(copies).map((name) => [name, fs.readFileSync(path.join(copies, name))]);
      fs.rmSync(copies, { recursive: true });
      fs.rmSync(p('ikut.txt'));
      const partly = await open(two, { recoverId: second });
      assert.match(partly.info.warnings.join(' '), /Hanya 0 dari 3 perubahan|Hanya 1 dari 3 perubahan/);
      await partly.close();
      fs.mkdirSync(copies);
      for (const [name, bytes] of saved) fs.writeFileSync(path.join(copies, name), bytes);
      const again = await open(two, { recoverId: second });
      assert.deepEqual([again.info.warnings, again.info.pageCount, (await again.comments()).length], [undefined, 3, 1]);
      await again.close();

      fs.mkdirSync(path.join(dir, 'tanpa-catatan'));
      fs.mkdirSync(path.join(dir, 'alat', 'draf-edit'), { recursive: true });
      fs.writeFileSync(p('ikut.txt'), 'isi lama');
      const third = await work();
      ok(await session.sessionRecoveryList());
      assert.deepEqual(fs.readdirSync(dir).sort(), [third.replace('.json', ''), third, 'alat'].sort(), 'salinan tanpa catatan dibersihkan, draf dari alat tidak disentuh');
      assert.deepEqual(fs.readdirSync(path.join(dir, 'alat')), ['draf-edit']);
      fs.rmSync(path.join(dir, 'alat'), { recursive: true });
      ok(await session.sessionRecoveryDiscard({ id: third }));
      assert.deepEqual(fs.readdirSync(dir), [], 'dibuang');
    });

    await test('Pemulihan: sesi lain untuk file yang sama tidak menyentuh catatannya, catatan rusak dan yang sangat lama tidak mengganggu', async () => {
      const dir = process.env.PDFPRO_RECOVERY_DIR;
      const reader = await open(two);
      await reader.create({ type: 'note', contents: 'milik pembaca', ...at(0.1, 0.1, 0.03, 0.02) });
      await wait(1500);
      const tool = await open(two);
      await tool.close();
      let { items } = ok(await session.sessionRecoveryList());
      assert.deepEqual(items.map((i) => i.id), [reader.info.recoveryId], 'alat yang ditutup ikut menghapus catatan pembaca');

      // Dibuka lagi tanpa dipulihkan ("Nanti"), lalu diubah: catatan lama tetap ada di samping yang baru.
      await session.sessionClose({ sessionId: reader.id, keepRecovery: true });
      const later = await open(two);
      await later.create({ type: 'note', contents: 'perubahan baru', ...at(0.5, 0.5, 0.03, 0.02) });
      await wait(1500);
      ({ items } = ok(await session.sessionRecoveryList()));
      assert.equal(items.length, 2);
      await later.close();
      const back = await open(two, { recoverId: reader.info.recoveryId });
      assert.deepEqual((await back.comments()).map((a) => a.contents), ['milik pembaca']);
      await back.close();
      assert.deepEqual(fs.readdirSync(dir), []);

      fs.writeFileSync(path.join(dir, 'rusak.json'), '{"version":1,');
      const broken = await open(two, { recoverId: 'rusak.json' });
      assert.match(broken.info.warnings.join(' '), /tidak bisa dibaca/);
      assert.equal(broken.info.dirty, false);
      await broken.close();
      const old = { version: 1, filePath: two, size: 1, mtimeMs: 1, savedAt: new Date(Date.now() - 40 * 86400000).toISOString(), ops: [{}] };
      fs.writeFileSync(path.join(dir, 'lama.json'), JSON.stringify(old));
      assert.deepEqual(ok(await session.sessionRecoveryList()).items, []);
      assert.equal(fs.existsSync(path.join(dir, 'lama.json')), false);
      fs.rmSync(path.join(dir, 'rusak.json'), { force: true });
    });

    await test('Halaman bertanda tangan yang disisipkan tetap bergambar tanda tangan di file yang disimpan sesudah mengekstrak', async () => {
      const signing = require('../src/main/pdf-digital-sign-engine');
      const identity = { certPath: p('segel.p12'), certPassword: 'uji12345' };
      ok(await signing.generateSelfSignedP12({ commonName: 'Penanda Uji', password: identity.certPassword, outputPath: identity.certPath, keyType: 'p256' }));
      const signed = ok(await signing.signPdfWithCertificate({ filePath: two, ...identity, outputPath: p('segel.pdf'), visibleSeal: { pageIndex: 0, ...at(0.2, 0.6, 0.5, 0.12) } })).outputPath;
      const s = await open(small);
      await s.call('sessionPages', { op: 'insertFile', at: 1, filePath: signed });
      assert.match(await s.text(1), /Penanda Uji/);
      await s.call('sessionExtract', { pages: [1], outputPath: p('segel-ekstrak.pdf') });
      await s.call('sessionSave', { outputPath: p('segel-jadi.pdf') });
      await s.close();
      for (const [name, pageIndex] of [['segel-ekstrak.pdf', 0], ['segel-jadi.pdf', 1]]) {
        const back = await open(p(name));
        assert.match(await back.text(pageIndex), /Halaman satu[\s\S]*Penanda Uji/, name);
        await back.close();
      }
    });

    await test('Komentar dan isian pada dokumen bertanda tangan tidak ikut menyimpan perbaikan bookmark atau pohon halaman', async () => {
      const signing = require('../src/main/pdf-digital-sign-engine');
      const identity = { certPath: p('penanda.p12'), certPassword: 'uji12345' };
      ok(await signing.generateSelfSignedP12({ commonName: 'Penanda Uji', password: identity.certPassword, outputPath: identity.certPath }));
      const withForm = ok(await forms.fillAndCreateFormFields({ filePath: makePdf('bab.pdf', [{ text: 'Satu' }, { text: 'Dua' }]), outputPath: p('bab-isian.pdf'), newFields: [{ kind: 'text', name: 'nama', value: 'Ani', pageIndex: 0, ...at(0.05, 0.3) }] })).outputPath;
      /** Bookmark tanpa /Parent dan dengan /Last yang keliru, seperti buatan sebagian aplikasi kantor; `count` = jumlah halaman yang tercatat. */
      const careless = (name, count = 2) => {
        const doc = mupdf.Document.openDocument(fs.readFileSync(withForm), 'application/pdf').asPDF();
        const root = doc.getTrailer().get('Root');
        const items = ['Satu', 'Dua'].map((title, i) => doc.addObject({ Title: doc.newString(title), Dest: [doc.findPage(i), 'Fit'] }));
        items[0].put('Next', items[1]);
        root.put('Outlines', doc.addObject({ Type: 'Outlines', First: items[0], Last: items[0], Count: 2 }));
        root.get('Pages').put('Count', count);
        fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
        doc.destroy();
        return p(name);
      };
      /** Ditandatangani apa adanya, tanpa dibetulkan lebih dulu. */
      const signAsIs = async (file, name) => {
        const { writeSignedRevision, newSignatureField, newSignatureDictionary, markSignaturesExist, buildCms, loadIdentity, localSigner } = signing._internal;
        const owner = loadIdentity(identity.certPath, identity.certPassword);
        const bytes = await writeSignedRevision(mupdf, {
          source: fs.readFileSync(file),
          password: '',
          size: 8192,
          build: (doc, { byteRange, size }) => {
            const field = newSignatureField(doc, { name: 'ttd', pageIndex: 0, rect: [0, 0, 0, 0], flags: 132 });
            markSignaturesExist(doc);
            const sig = doc.addObject(newSignatureDictionary(doc, { subFilter: 'adbe.pkcs7.detached', byteRange, size }));
            field.put('V', sig);
            return sig;
          },
          makeContents: async (digestOf) => (await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) })).assemble(),
        });
        fs.writeFileSync(p(name), bytes);
        return p(name);
      };
      const steps = {
        catatan: ['sessionAnnotate', { actions: [{ action: 'create', spec: { pageIndex: 0, type: 'note', contents: 'Setuju', ...at(0.5, 0.2, 0.03, 0.02) } }] }, ['annotation']],
        isian: ['sessionSetField', { pageIndex: 0, widgetIndex: 0, value: 'Budi' }, ['form-fill']],
      };
      const cases = [
        ['ditandatangani aplikasi ini', ok(await signing.signPdfWithCertificate({ filePath: careless('bab-1.pdf'), ...identity, outputPath: p('bab-ttd.pdf') })).outputPath],
        ['jumlah halaman tercatat keliru', await signAsIs(careless('bab-2.pdf', 1), 'bab-ttd-2.pdf')],
      ];
      for (const [label, signed] of cases) {
        for (const [step, [action, payload, kinds]] of Object.entries(steps)) {
          const { sessionId, outline } = ok(await session.sessionOpen({ filePath: signed }));
          assert.deepEqual(outline.map((o) => o.title), ['Satu', 'Dua'], label);
          ok(await session[action]({ sessionId, ...payload }));
          ok(await session.sessionSave({ sessionId, outputPath: p('bab-simpan.pdf') }));
          await session.sessionClose({ sessionId });
          const v = ok(await signing.verifyDigitalSignatures({ filePath: p('bab-simpan.pdf') }));
          assert.equal(v.signatures[0].status, 'valid-changed', `${label}, ${step}: ${v.statusText}`);
          assert.deepEqual(v.signatures[0].changesAfterSigning.map((c) => c.kind), kinds, `${label}, ${step}`);
        }
      }
    });

    await test('Formulir yang meminta digambar ulang tampil dengan label pilihannya tanpa dianggap berubah; yang bertanda tangan tidak disentuh', async () => {
      const signing = require('../src/main/pdf-digital-sign-engine');
      const doc = mupdf.Document.openDocument(fs.readFileSync(makePdf('negara-0.pdf', [{ text: 'Negara' }])), 'application/pdf').asPDF();
      const page = doc.findPage(0);
      const box = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Ch', Ff: 1 << 17, T: '(negara)', Opt: [['(MY)', '(Malaysia)'], ['(ID)', '(Indonesia)']], V: '(MY)', DA: '(/Helv 12 Tf 0 g)', Rect: [60, 600, 300, 620], F: 4, P: page });
      page.put('Annots', [box]);
      doc.getTrailer().get('Root').put('AcroForm', { Fields: [box], NeedAppearances: true, DA: '(/Helv 12 Tf 0 g)', DR: { Font: { Helv: page.get('Resources', 'Font', 'F1') } } });
      fs.writeFileSync(p('negara.pdf'), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
      doc.destroy();
      const shownIn = (id) => session.getSessionDocument(id).doc.loadPage(0).getWidgets()[0].toDisplayList().toStructuredText().asText().trim();
      const plain = ok(await session.sessionOpen({ filePath: p('negara.pdf') }));
      assert.equal(plain.dirty, false);
      assert.equal(shownIn(plain.sessionId), 'Malaysia');
      ok(await session.sessionSave({ sessionId: plain.sessionId, outputPath: p('negara-salin.pdf') }));
      await session.sessionClose({ sessionId: plain.sessionId });
      assert.deepEqual(fs.readFileSync(p('negara-salin.pdf')), fs.readFileSync(p('negara.pdf')), 'membuka saja tidak mengubah file');

      const identity = { certPath: p('negara.p12'), certPassword: 'uji12345' };
      ok(await signing.generateSelfSignedP12({ commonName: 'Penanda Uji', password: identity.certPassword, outputPath: identity.certPath }));
      const { writeSignedRevision, newSignatureField, newSignatureDictionary, markSignaturesExist, buildCms, loadIdentity, localSigner } = signing._internal;
      const owner = loadIdentity(identity.certPath, identity.certPassword);
      fs.writeFileSync(
        p('negara-ttd.pdf'),
        await writeSignedRevision(mupdf, {
          source: fs.readFileSync(p('negara.pdf')),
          password: '',
          size: 8192,
          build: (target, { byteRange, size }) => {
            const field = newSignatureField(target, { name: 'ttd', pageIndex: 0, rect: [0, 0, 0, 0], flags: 132 });
            markSignaturesExist(target);
            const sig = target.addObject(newSignatureDictionary(target, { subFilter: 'adbe.pkcs7.detached', byteRange, size }));
            field.put('V', sig);
            return sig;
          },
          makeContents: async (digestOf) => (await buildCms({ identity: owner, hash: 'sha256', contentDigest: digestOf('sha256'), signingTime: new Date(), cades: false, sign: localSigner(owner) })).assemble(),
        })
      );
      const signed = ok(await session.sessionOpen({ filePath: p('negara-ttd.pdf') }));
      ok(await session.sessionAnnotate({ sessionId: signed.sessionId, actions: [{ action: 'create', spec: { pageIndex: 0, type: 'note', contents: 'Setuju', ...at(0.5, 0.2, 0.03, 0.02) } }] }));
      ok(await session.sessionSave({ sessionId: signed.sessionId, outputPath: p('negara-catatan.pdf') }));
      await session.sessionClose({ sessionId: signed.sessionId });
      const v = ok(await signing.verifyDigitalSignatures({ filePath: p('negara-catatan.pdf') }));
      assert.deepEqual(v.signatures[0].changesAfterSigning.map((c) => c.kind), ['annotation'], v.statusText);
    });

    await test('Dokumen dengan halaman yang hilang dari filenya tetap terbuka dan kekurangannya disebutkan', async () => {
      const page = (n) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 4 0 R>>>>/Contents ${n} 0 R>>`;
      const stream = (s) => `<</Length ${s.length}>>stream\n${s}\nendstream`;
      const file = rawPdf('hilang.pdf', {
        1: '<</Type/Catalog/Pages 2 0 R>>',
        2: '<</Type/Pages/Kids[3 0 R 50 0 R 5 0 R]/Count 3>>',
        3: page(6),
        4: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
        5: page(7),
        6: stream('BT /F1 18 Tf 60 700 Td (Pertama) Tj ET'),
        7: stream('BT /F1 18 Tf 60 700 Td (Terakhir) Tj ET'),
      });
      const doc = await open(file);
      assert.equal(doc.info.pageCount, 2);
      assert.match(doc.info.warnings.join(' '), /1 halaman tercatat di dokumen ini tetapi tidak ada/);
      assert.equal(await doc.text(1), 'Terakhir');
      await doc.create({ type: 'note', ...at(0.4, 0.4), contents: 'di halaman terakhir', pageIndex: 1 });
      await doc.call('sessionUndo');
      assert.equal((await doc.comments(1)).length, 0);
      await doc.call('sessionSave');
      await doc.close();
      const again = await open(file);
      assert.equal(again.info.warnings, undefined, 'File yang sudah disimpan ulang tidak lagi dianggap rusak');
      assert.equal(again.info.pageCount, 2);
      await again.close();
    });

    await test('Memori habis: dokumen tidak disebut rusak, perubahan tetap ada, dan menyimpan lagi berhasil', async () => {
      const { error } = console;
      const { openDocument } = mupdf.Document;
      const { Pixmap } = mupdf;
      /** Jalankan `work` selagi pembukaan dokumen dan pembuatan gambar gagal `times` kali; mengembalikan hasil dan banyaknya percobaan. */
      const whileFull = async (times, work, message = 'realloc (3072744 bytes) failed') => {
        let tries = 0;
        const grab = () => {
          if (++tries <= times) throw new Error(message);
        };
        mupdf.Document.openDocument = (...args) => (grab(), openDocument.apply(mupdf.Document, args));
        mupdf.Pixmap = class extends Pixmap {
          constructor(...args) {
            grab();
            super(...args);
          }
        };
        console.error = () => {};
        try {
          return [await work(), tries];
        } finally {
          Object.assign(mupdf, { Pixmap });
          mupdf.Document.openDocument = openDocument;
          console.error = error;
        }
      };
      const refused = ([res, tries], expected) => {
        assert.deepEqual([res.ok, res.code, tries], [false, 'OUT_OF_MEMORY', expected], res.error);
        assert.match(res.error, /Memori tidak cukup.*Tutup dokumen lain/);
        assert.doesNotMatch(res.error, /rusak|alloc/);
      };

      refused(await whileFull(1, () => session.sessionOpen({ filePath: two })), 1); // belum ada yang bisa dilepas: tidak diulang percuma
      refused(await whileFull(1, () => session.probePdf({ filePath: two })), 1);
      const s = await open(two);
      await s.create({ type: 'note', contents: 'Belum disimpan', ...at(0.1, 0.1, 0.03, 0.02) });
      const target = p('memori-habis.pdf');
      refused(await whileFull(1, () => s.tryCall('sessionSave', { outputPath: target })), 1);
      assert.equal(fs.existsSync(target), false);
      const info = await s.call('sessionInfo');
      assert.deepEqual([info.dirty, info.canUndo, (await s.comments()).length], [true, true, 1], 'pekerjaannya masih utuh');
      await s.call('sessionUndo');
      assert.equal((await s.comments()).length, 0);
      await s.call('sessionRedo');
      assert.equal((await s.comments()).length, 1, 'urungkan dan ulangi tetap jalan sesudah simpan yang gagal');

      // Gambar halaman siap pakai bisa dilepas, jadi satu percobaan lagi berhasil: membuka, menggambar, dan menyimpan.
      const lively = async (work) => {
        await s.ink();
        const [res, tries] = await whileFull(1, work);
        assert.equal(res.ok, true, res.error);
        assert.ok(tries >= 2);
        return res;
      };
      await session.sessionClose({ sessionId: (await lively(() => session.sessionOpen({ filePath: small }))).sessionId });
      await lively(() => session.probePdf({ filePath: small }));
      const painted = await lively(() => s.tryCall('sessionRender', { pageIndex: 0, scale: 1 }));
      assert.ok(painted.data.some((v) => v < 128), 'halamannya tergambar, bukan kosong');
      await s.ink();
      refused(await whileFull(Infinity, () => s.tryCall('sessionThumbnails', { pageIndexes: [0, 1] })), 4); // tidak satu pun jadi: memorinya memang penuh
      await s.ink();
      const [huge] = await whileFull(2, () => s.tryCall('sessionThumbnails', { pageIndexes: [0, 1] }));
      assert.deepEqual(huge.items.map((i) => Boolean(i.error)), [true, false], 'satu halaman yang tidak muat tidak menahan gambar halaman lain');
      const [broken] = await whileFull(1, () => s.tryCall('sessionThumbnails', { pageIndexes: [0, 1] }), 'cannot draw page');
      assert.deepEqual(broken.items.map((i) => Boolean(i.error)), [true, false], 'halaman yang memang rusak tetap ditandai');

      await lively(() => s.tryCall('sessionSave', { outputPath: target }));
      await s.close();
      const saved = await open(target);
      assert.deepEqual((await saved.comments()).map((c) => c.contents), ['Belum disimpan']);
      await saved.close();
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian sesi dokumen lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
