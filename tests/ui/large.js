// Uji layar untuk dokumen besar, yang dibaca langsung dari filenya. Batas ukurannya dikecilkan supaya file kecil menempuh jalan yang
// sama: disimpan, diganti program lain selagi terbuka, dan filenya sempat tidak terjangkau.
//   npm run test:ui
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

process.env.PDFPRO_DISK_LIMIT = '0'; // diteruskan ke proses pembaca
const { makePdf, textsOf, notesOf } = require('./files');
const { start } = require('./app');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-besar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;

async function run() {
  const pagesOf = (word) => ['satu', 'dua', 'tiga'].map((n) => `${word} ${n}`);
  const file = await makePdf(at('besar.pdf'), pagesOf('Halaman'));
  const newer = await makePdf(at('baru.pdf'), pagesOf('Revisi'));
  const plain = await makePdf(at('awal.pdf'), pagesOf('Halaman'));
  const { win, page, until, killReader, step, sleep, finish } = await start();
  const addNote = (contents, pageIndex = 0) =>
    page(`return S.reader.change(S.reader.current(), 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: ${pageIndex}, xNorm: 0.5, yNorm: 0.3, wNorm: 0.04, hNorm: 0.03, author: 'Uji', contents: ${q(contents)} } }], label: 'Tambah catatan' })`);
  const toasts = () => page(`return document.getElementById('toast-container').textContent`);
  const clearToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  const shown = (pageIndex = 0) => page(`return (await S.reader.text(S.reader.current(), ${pageIndex})).map((l) => l.words.map((w) => w.t).join(' ')).join(' ')`);
  const readerPid = () => app.getAppMetrics().find((p) => /pembaca/.test(p.name || p.serviceName || ''))?.pid;
  const dirty = () => page(`return S.reader.current().info.dirty`);
  /** Program lain menyimpan di atas file yang sedang terbuka; ditunggu sampai pembacanya tidak lagi memegangnya. */
  async function replaceWith(source, target = file) {
    await sleep(700);
    const temp = at('program-lain.tmp');
    fs.writeFileSync(temp, fs.readFileSync(source));
    await moved(temp, target);
  }
  /** Sesudah menyimpan, proses pembacanya diganti dan membuka filenya lagi sebentar. Yang tidak pernah dilepas tetap ketahuan. */
  async function moved(from, to) {
    for (let left = 20; ; left--) {
      try {
        return fs.renameSync(from, to);
      } catch (err) {
        if (!left || err.code !== 'EPERM') throw err;
        await sleep(150);
      }
    }
  }

  await step('terbuka, diberi catatan, dan tersimpan di atas filenya sendiri', async () => {
    await page(`S.switchView('reader'); await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.state === 'open'`, 'dokumen terbuka');
    assert.equal(await shown(), 'Halaman satu');
    assert.equal((await addNote('catatan pertama')).ok, true);
    assert.equal(await page(`return S.reader.save()`), true);
    assert.deepEqual([await notesOf(file), await dirty()], [[['catatan pertama'], [], []], false]);
    assert.match(await toasts(), /"besar\.pdf" tersimpan/);
  });

  await step('diganti program lain sebelum disimpan: tidak ditimpa, isinya dibuka ulang, dan catatannya ikut', async () => {
    await clearToasts();
    assert.equal((await addNote('belum disimpan', 1)).ok, true);
    await replaceWith(newer);
    assert.equal(await page(`return S.reader.save()`), false, 'langsung disimpan tanpa sempat dilihat');
    assert.deepEqual(await textsOf(file), pagesOf('Revisi'), 'yang ditulis program lain tertimpa');
    const words = await toasts();
    assert.match(words, /"besar\.pdf" diubah program lain selagi terbuka, jadi dibuka ulang\..*perlu diperiksa/);
    assert.match(words, /perintah ini belum dijalankan/);
    assert.doesNotMatch(words, /Mesin PDF dimulai ulang/);
    assert.deepEqual([await shown(1), await dirty()], ['Revisi dua', true]);
    assert.equal(await page(`return S.reader.save()`), true, 'sesudah dilihat bisa disimpan');
    assert.deepEqual([await textsOf(file), await notesOf(file)], [pagesOf('Revisi'), [[], ['belum disimpan'], []]]);
  });

  await step('diganti program lain tanpa ada yang belum disimpan: dimuat ulang saat jendelanya dilihat lagi', async () => {
    await clearToasts();
    await replaceWith(plain);
    await page(`window.dispatchEvent(new Event('focus'))`);
    await until(`/dibuka ulang/.test(document.getElementById('toast-container').textContent)`, 'kabar bahwa isinya berganti');
    assert.deepEqual([await shown(2), await dirty()], ['Halaman tiga', false]);
  });

  await step('alat lain menulis file yang sedang diubah: perubahannya diterapkan ke hasil alat itu', async () => {
    await clearToasts();
    assert.equal((await addNote('di atas hasil alat')).ok, true);
    await replaceWith(newer);
    await page(`await S.refreshReaderIfOpen(${q(file)})`);
    assert.deepEqual([await shown(), await dirty(), (await page(`return document.querySelector('.rd-notices').textContent`)).includes('berubah di disk')], ['Revisi satu', true, false]);
    assert.equal(await page(`return S.reader.save()`), true);
    assert.deepEqual(await notesOf(file), [['di atas hasil alat'], [], []]);
  });

  await step('filenya sempat hilang: halamannya menjelaskan sebabnya, lalu semuanya kembali tanpa membuka ulang', async () => {
    assert.equal((await addNote('selagi hilang', 2)).ok, true);
    await sleep(700);
    await moved(file, at('dicabut.pdf'));
    await page(`S.reader.current().view.refresh('all')`);
    await until(`/tidak ada lagi di tempatnya.*Perubahan Anda tetap ada/.test(document.querySelector('#view-reader .dv-failure')?.textContent)`, 'penjelasan di halamannya');
    assert.equal(await page(`return S.reader.save()`), false);
    fs.renameSync(at('dicabut.pdf'), file);
    await sleep(600);
    await page(`document.querySelector('#view-reader .dv-failure .btn').click()`);
    await until(`!document.querySelector('#view-reader .dv-failure')`, 'semua halaman tergambar lagi');
    assert.deepEqual([await shown(2), await dirty()], ['Revisi tiga', true]);
    assert.equal(await page(`return S.reader.save()`), true);
    assert.deepEqual((await notesOf(file))[2], ['selagi hilang']);
  });

  await step('yang baru diketik selagi filenya hilang tidak terbuang: dikirim lagi sesudah file itu kembali', async () => {
    await sleep(700);
    await moved(file, at('dicabut.pdf'));
    await page(`window.sent = S.reader.change(S.reader.current(), 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'freetext', pageIndex: 0, xNorm: 0.1, yNorm: 0.5, wNorm: 0.4, hNorm: 0.05, author: 'Uji', contents: 'kalimat panjang yang baru diketik' } }] })`);
    const asks = `/belum masuk ke dokumen/i.test(document.querySelector('.dlg')?.textContent)`;
    await until(asks, 'pertanyaan sesudah gagal');
    const again = () => page(`[...document.querySelectorAll('.dlg button')].find((b) => b.textContent === 'Coba Lagi').click()`);
    await again();
    await until(asks, 'filenya belum kembali, jadi ditanya lagi');
    fs.renameSync(at('dicabut.pdf'), file);
    await sleep(600);
    await again();
    assert.equal(await page(`return (await window.sent).ok`), true);
    assert.equal(await page(`return S.reader.save()`), true);
    assert.deepEqual((await notesOf(file))[0], ['di atas hasil alat', 'kalimat panjang yang baru diketik']);
  });

  await step('bagian file yang tidak pernah bisa dibaca: hanya halamannya yang gagal, dan tidak digambar ulang tanpa henti', async () => {
    const partly = await makePdf(at('sebagian.pdf'), pagesOf('Lembar'), (mupdf, doc) => {
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 300, 400], false);
      crypto.randomFillSync(pixmap.getPixels());
      const second = doc.findPage(1);
      second.get('Resources').put('XObject', { Im1: doc.addImage(new mupdf.Image(pixmap.asPNG())) });
      second.put('Contents', doc.addStream('q 300 0 0 400 100 100 cm /Im1 Do Q', {}));
    });
    const bytes = fs.readFileSync(partly);
    const middle = Math.floor(bytes.length / 2);
    assert.ok(bytes.length > 300000 && !bytes.subarray(middle - 70000, middle + 70000).includes('endstream'), 'tengahnya seluruhnya gambar');
    const script = `$f = [IO.File]::Open($env:UJI_FILE, 'Open', 'Read', 'ReadWrite,Delete'); $f.Lock(${middle - 1000}, 2000); 'terkunci'; [void][Console]::In.ReadLine()`;
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, UJI_FILE: partly }, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      await page(`await S.reader.open(${q(partly)}); S.reader.current().view.setZoom?.(0.3)`);
      await until(`document.querySelector('#view-reader .dv-page .dv-failure')`, 'halaman kedua gagal');
      await sleep(500);
      const drawn = await page(`return S.reader.current().view.epoch`);
      await sleep(2000);
      assert.ok((await page(`return S.reader.current().view.epoch`)) - drawn <= 1, 'digambar ulang terus-menerus');
      assert.equal(await shown(0), 'Lembar satu');
    } finally {
      holder.stdin.end('\n');
      await page(`await S.reader.close(S.reader.current())`);
    }
  });

  await step('sesudah dokumen besar disimpan, proses pembacanya diganti tanpa kabar dan tanpa ada yang hilang', async () => {
    const other = await makePdf(at('lain.pdf'), pagesOf('Lembar'));
    await page(`await S.reader.open(${q(other)})`);
    await until(`S.reader.current()?.fileName === 'lain.pdf' && S.reader.current().state === 'open'`, 'tab kedua terbuka');
    assert.equal((await addNote('belum disimpan di tab lain')).ok, true);
    const id = await page(`const tab = S.reader.current(); return (await S.reader.call(tab, 'sessionComments')).items[0].id`);
    assert.equal(await page(`return (await S.reader.call(S.reader.current(), 'sessionCopyComment', { pageIndex: 0, id: ${q(id)} })).ok`), true);

    await page(`await S.reader.activate(S.reader.tabs.find((t) => t.fileName === 'besar.pdf'))`);
    assert.equal((await addNote('lalu disimpan', 1)).ok, true);
    await sleep(500);
    await clearToasts();
    const before = readerPid();
    assert.ok(before);
    assert.equal(await page(`return S.reader.save()`), true);
    for (let left = 60; [undefined, before].includes(readerPid()) && left; left--) await sleep(100);
    assert.notEqual(readerPid(), before, 'prosesnya tidak diganti, jadi memorinya tetap besar');

    assert.deepEqual([await shown(1), await dirty()], ['Revisi dua', false]);
    await page(`await S.reader.activate(S.reader.tabs.find((t) => t.fileName === 'lain.pdf'))`);
    assert.equal(await page(`return (await S.reader.call(S.reader.current(), 'sessionPasteComment', { pageIndex: 0 })).ok`), true, 'komentar yang disalin ikut pindah');
    assert.deepEqual([await shown(), await dirty(), await page(`return S.reader.current().info.canUndo`)], ['Lembar satu', true, true]);
    assert.equal(await page(`return S.reader.save()`), true);
    assert.deepEqual(await notesOf(other), [['belum disimpan di tab lain', 'belum disimpan di tab lain'], [], []]);
    assert.doesNotMatch(await toasts(), /dimulai ulang|dipulihkan/);
    await page(`await S.reader.close(S.reader.current())`);
  });

  await step('mesinnya mati dan filenya diganti sebelum sempat dibuka lagi: menyimpan menunggu isinya dilihat', async () => {
    await page(`await S.reader.activate(S.reader.tabs.find((t) => t.fileName === 'besar.pdf'))`);
    assert.equal((await addNote('sebelum mati')).ok, true);
    await sleep(1600); // sampai catatan pemulihannya tertulis
    await killReader();
    await replaceWith(plain);
    await clearToasts();
    assert.equal(await page(`return S.reader.save()`), false);
    assert.deepEqual(await textsOf(file), pagesOf('Halaman'), 'yang ditulis program lain tertimpa');
    assert.match(await toasts(), /diubah program lain selagi terbuka.*perintah ini belum dijalankan/);
    assert.deepEqual([await shown(), await dirty(), await page(`return S.reader.save()`)], ['Halaman satu', true, true]);
    assert.deepEqual((await notesOf(file))[0], ['sebelum mati']);
  });

  await step('Bandingkan: dokumen yang diganti dibuka ulang dan hasil lamanya tidak dipakai', async () => {
    await clearToasts();
    await page(`S.switchView('compare'); const { a, b } = S.tools.compare.tool; await a.open(${q(plain)}); await b.open(${q(file)})`);
    await until(`document.querySelectorAll('#view-compare .dv-page.ready').length >= 2`, 'kedua dokumen tergambar');
    await replaceWith(plain);
    await page(`S.tools.compare.tool.b.view.refresh('all')`);
    await until(`/"besar\\.pdf" diubah program lain, jadi dibuka ulang\\. Bandingkan lagi/.test(document.getElementById('toast-container').textContent)`, 'kabar di Bandingkan');
    const lines = await page(`const res = await S.tools.compare.tool.b.call('sessionTextLayer', { pageIndex: 0 }); return res.lines.map((l) => l.words.map((w) => w.t).join(' '))`);
    assert.deepEqual(lines, ['Halaman satu']);
  });

  await step('sesudah semua ditutup, filenya bebas dihapus', async () => {
    await page(`S.tools.compare.tool.a.close(); S.tools.compare.tool.b.close(); for (const tab of [...S.reader.tabs]) if (!tab.info?.dirty || (await S.reader.save(tab))) await S.reader.close(tab)`);
    await sleep(700);
    await moved(file, at('pindah.pdf'));
    fs.rmSync(at('pindah.pdf'));
    assert.ok(!win.isDestroyed());
  });

  await sleep(100);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
