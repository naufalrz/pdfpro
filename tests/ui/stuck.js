// Uji layar: mesin pembaca benar-benar terkunci di satu halaman. Pengguna ditanya, bisa menunggu, atau memulai ulang pembacanya tanpa
// kehilangan perubahan; halaman yang macet baru diminta lagi bila tombolnya ditekan.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start } = require('./app');
const { makePdf, textsOf } = require('./files');

const q = JSON.stringify;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-macet-'));
const flag = path.join(tmp, 'macet');
process.env.UJI_MACET = flag;
const jam = (page) => fs.writeFileSync(flag, String(page));
const free = () => fs.rmSync(flag, { force: true });
const asked = () => (fs.existsSync(`${flag}.tanya`) ? fs.readFileSync(`${flag}.tanya`, 'utf8').trim().split('\n') : []);

async function run() {
  const report = await makePdf(path.join(tmp, 'laporan.pdf'), ['Halaman satu', 'Halaman dua', 'Halaman tiga', 'Halaman empat']);
  const letter = await makePdf(path.join(tmp, 'surat.pdf'), ['Isi surat', 'Lampiran surat']);
  const app = await start({ fork: (_file, args, options) => electron.utilityProcess.fork(path.join(__dirname, 'bagian', 'macet.js'), args, options) });
  const { page, until, step, finish, sleep, win } = app;
  const note = () => page(`return document.querySelector('.job-stuck')?.innerText.replace(/\\s+/g, ' ') || null`);
  const press = (label) => page(`[...document.querySelectorAll('.job-stuck .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const failure = (view, i) => page(`return document.querySelector('#view-${view} .dv:not([hidden]) .dv-page[data-page="${i}"] .dv-failure')?.innerText.replace(/\\s+/g, ' ') || null`);
  const again = (view, i) => page(`document.querySelector('#view-${view} .dv:not([hidden]) .dv-page[data-page="${i}"] .dv-failure .btn').click()`);
  const painted = (i) => until(`S.reader.current().view.mounted.get(${i})?.baseKey === S.reader.current().view.baseJob(${i}).key`, `halaman ${i + 1} tergambar`);
  const rotate = (i) => page(`await S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [${i}], delta: 90 })`);
  const E = 'S.tools.editor.tool';

  /** Tunggu pertanyaannya muncul; mengembalikan lamanya dalam detik sejak `since`. */
  async function noticed(since) {
    await until(`document.querySelector('.job-stuck')`, 'pertanyaan', 60000);
    return (Date.now() - since) / 1000;
  }

  await step('halaman yang lama diproses ditanyakan sesudah sekitar 25 detik, dan "Tunggu" membiarkannya selesai', async () => {
    await page(`S.switchView('reader'); await S.reader.open(${q(letter)}); await S.reader.open(${q(report)})`);
    await painted(0);
    await page(`S.reader.activate(S.reader.tabs[0])`);
    await painted(0);
    await rotate(1);
    await page(`await S.reader.activate(S.reader.tabs[1])`);
    await rotate(0);
    await painted(0);
    await page(`S.reader.current().view.setZoomMode('page')`);
    jam(2);
    const since = Date.now();
    await page(`S.reader.current().view.goTo(2)`);
    await sleep(15000);
    assert.equal(await note(), null, 'terlalu cepat bertanya');
    const seconds = await noticed(since);
    assert.ok(seconds > 20 && seconds < 45, `${seconds} detik`);
    assert.match(await note(), /^Halaman ini lama sekali diproses Halaman 3, laporan\.pdf .*belum disimpan\. Tunggu Mulai Ulang Pembaca$/);
    if (process.env.UJI_GAMBAR) fs.writeFileSync(path.join(process.env.UJI_GAMBAR, 'macet-1.png'), (await win.webContents.capturePage()).toPNG());
    await press('Tunggu');
    await sleep(1500);
    assert.equal(await note(), null);
    free();
    await painted(2);
    assert.equal(await note(), null);
    assert.equal(await failure('reader', 2), null);
  });

  await step('"Mulai Ulang Pembaca": semua tab kembali dengan perubahannya, dan halaman yang macet tidak diminta lagi sendiri', async () => {
    fs.rmSync(`${flag}.tanya`);
    jam(3);
    await page(`const { view } = S.reader.current(); view.goTo(3); view.setZoomMode('width')`); // halaman berikutnya biasanya sudah tergambar lebih dulu
    await noticed(Date.now());
    await press('Mulai Ulang Pembaca');
    await until(`/1 perubahan di "laporan\\.pdf" dipulihkan/.test(document.getElementById('toast-container').innerText)`, 'kabar pemulihan');
    await until(`!document.querySelector('.job-stuck')`, 'pertanyaannya hilang');
    await until(`document.querySelector('#view-reader .dv:not([hidden]) .dv-page[data-page="3"] .dv-failure')`, 'tulisan di halaman');
    assert.match(await failure('reader', 3), /^Halaman ini belum ditampilkan .*lama sekali diproses.* Coba lagi$/);
    if (process.env.UJI_GAMBAR) fs.writeFileSync(path.join(process.env.UJI_GAMBAR, 'macet-2.png'), (await win.webContents.capturePage()).toPNG());

    const before = asked().length;
    assert.ok(before > 0);
    await page(`S.reader.current().view.goTo(0)`);
    await painted(0);
    assert.deepEqual(await page(`const { info } = S.reader.current(); return [info.dirty, info.pages.map((p) => p.rotation)]`), [true, [90, 0, 0, 0]]);
    await page(`S.reader.current().view.goTo(3)`);
    await until(`document.querySelector('#view-reader .dv:not([hidden]) .dv-page[data-page="3"] .dv-failure')`, 'tulisan di halaman');
    await page(`await S.reader.text(S.reader.current(), 3)`);
    assert.deepEqual(await page(`return (await S.reader.call(S.reader.current(), 'sessionSearch', { query: 'Halaman' })).matches.map((m) => m.pageIndex)`), [0, 1, 2]);
    await sleep(500);
    assert.equal(asked().length, before, `halamannya diminta lagi: ${asked().slice(before)}`);
    const tries = await page(`const { view } = S.reader.current(); const { render } = view; let n = 0;
      view.render = (request) => { n += request.pageIndex === 3; return render(request); };
      view.setZoom(6);
      await new Promise((resolve) => setTimeout(resolve, 700));
      view.render = render; view.setZoomMode('width'); view.goTo(3);
      return n`);
    assert.ok(tries > 0 && tries < 4, `halaman yang ditolak diminta ${tries} kali sesudah diperbesar`);

    await page(`await S.reader.activate(S.reader.tabs[0])`);
    await painted(0);
    await until(`S.reader.current().info.dirty && S.reader.current().info.pages[1].rotation === 90`, 'perubahan di tab lain');
    assert.equal(await note(), null);
  });

  await step('alat lain juga tidak meminta halaman itu; "Coba lagi" menampilkannya di sana dan di pembaca', async () => {
    const before = asked().length;
    await page(`S.switchView('editor'); await ${E}.open(${q(report)}, { force: true, pageIndex: 3 })`);
    await until(`document.querySelector('#view-editor .dv-page[data-page="3"] .dv-failure')`, 'tulisan di halaman');
    await until(`${E}.read.get(3)?.error`, 'keterangan di samping');
    assert.equal(asked().length, before, `halamannya diminta alat: ${asked().slice(before)}`);

    await page(`S.switchView('reader'); await S.reader.activate(S.reader.tabs[1]); S.reader.current().view.goTo(3)`);
    await until(`document.querySelector('#view-reader .dv:not([hidden]) .dv-page[data-page="3"] .dv-failure')`, 'tulisan di halaman');
    free();
    await again('reader', 3);
    await painted(3);
    assert.equal(await failure('reader', 3), null);
    assert.match(await page(`return (await S.reader.text(S.reader.current(), 3)).flatMap((line) => line.words.map((w) => w.t)).join(' ')`), /Halaman empat/);

    await page(`S.switchView('editor'); ${E}.viewer.goTo(3)`);
    await until(`${E}.viewer.mounted.get(3)?.baseKey && ${E}.read.get(3)?.list.length && !${E}.read.get(3).error`, 'halaman dan tulisannya di Edit PDF');
    assert.equal(await failure('editor', 3), null);
  });

  await step('halaman yang macet di Edit PDF: suntingan yang belum disimpan tetap ada, dan halamannya bisa dicoba lagi di sana', async () => {
    await page(`const t = ${E}; t.viewer.goTo(0)`);
    await until(`${E}.read.get(0)?.list.length`, 'halaman pertama terbaca');
    await page(`const t = ${E}; const b = t.read.get(0).list.find((x) => x.runs); t.boxes.update([b.id], { runs: [{ ...b.runs[0], text: 'Halaman pertama' }] })`);
    jam(2);
    await page(`const { viewer } = ${E}; viewer.goTo(2); viewer.setZoomMode('page')`);
    await noticed(Date.now());
    assert.match(await note(), /Halaman 3, laporan\.pdf/);
    await press('Mulai Ulang Pembaca');
    await until(`document.querySelector('#view-editor .dv-page[data-page="2"] .dv-failure')`, 'tulisan di halaman');
    free();
    await again('editor', 2);
    await until(`${E}.viewer.mounted.get(2)?.baseKey === ${E}.viewer.baseJob(2).key && ${E}.read.get(2)?.list.length`, 'halaman dan tulisannya');
    assert.equal(await failure('editor', 2), null);
    await page(`window.saving = ${E}.execute(); return null`);
    await until(`document.querySelector('.modal.dlg')`, 'pilihan tujuan');
    await page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === 'Timpa File Lama').click(); return (await window.saving).ok`);
    assert.deepEqual(await textsOf(report), ['Halaman pertama', 'Halaman dua', 'Halaman tiga', 'Halaman empat']);
    assert.equal(await note(), null);
  });

  await step('gambar mini di Gabungkan File terbuka lagi sesudah pembacanya berganti proses', async () => {
    await page(`S.switchView('merge'); await S.tools.merge.tool.take(${q([report, letter])})`);
    await until(`S.tools.merge.tool.files.items.length === 2 && S.tools.merge.tool.files.items.every((i) => i.state === 'ok')`, 'kedua file siap');
    const items = await page(`const { board, files } = S.tools.merge.tool; await board.session(files.items[0]);
      board.sessions.set(files.items[0], Promise.resolve({ ok: true, sessionId: 'milik-proses-lama' }));
      return (await board.thumbsOf(files.items[0], { pageIndexes: [0, 1], maxEdge: 60 })).items.map((t) => [t.pageIndex, t.width > 0])`);
    assert.deepEqual(items, [[0, true], [1, true]]);
  });

  free();
  finish();
}

run().catch((err) => {
  free();
  console.error(err);
  electron.app.exit(1);
});
