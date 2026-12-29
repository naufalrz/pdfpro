// Uji layar: dua sisi yang terbuka saat aplikasinya berhenti mendadak atau ditutup. Pemulihan mengembalikan kedua dokumen, perubahannya,
// tempat membacanya, dan pembagian sisinya; menutup dengan perubahan di kedua sisi tidak kehilangan satu pun. Cetak, kode QR, F3, dan
// fokus sesudah Batal juga dilihat dari sisi samping.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

const { makePdf, textsOf } = require('./files');
const { start } = require('./app');
const { jobsFor } = require('./bagian/pekerjaan');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-samping-pulih-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const pagesOf = (title, count = 10) => Array.from({ length: count }, (_, i) => `${title} ${i + 1}`);

async function run() {
  const left = await makePdf(at('kiri.pdf'), pagesOf('Kiri'));
  const right = await makePdf(at('kanan.pdf'), pagesOf('Kanan'));
  const third = await makePdf(at('ketiga.pdf'), pagesOf('Ketiga', 4));
  const app = await start();
  const { win, page, until, menu, press, crash, step, sleep, finish, answers, asked } = app;
  const R = 'S.reader';
  const main = `${R}.current()`;
  const peek = `${R}.side.peek`;
  const tabOf = (file) => `${R}.tabs.find((t) => t.filePath === ${q(file)})`;
  const toasts = () => page(`return document.getElementById('toast-container').innerText.replace(/\\s+/g, ' ')`);
  const quietToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  const rotate = (tab, index) => page(`return (await ${R}.change(${tab}, 'sessionPages', { op: 'rotate', pages: [${index}], delta: 180 })).ok`);
  /** Yang tampil di kedua sisi: [file, halaman, belum disimpan]. */
  const sides = () => page(`return [${main}, ${R}.side?.shown && ${R}.side.begun ? ${peek} : null].map((look) => look && [look.fileName, look.view.current, look.info.dirty])`);
  const both = () => until(`${main} && ${R}.side?.begun && ${R}.side.shown && ${R}.side.tab.state === 'open' && [${main}, ${peek}].every((look) => look.view.mounted.get(look.view.current)?.baseKey)`, 'kedua sisi terbuka');
  const setUp = async (beside, places) => {
    await page(`await ${R}.open(${q(left)}); await ${R}.openSide(${tabOf(beside)}); ${main}.view.goTo(${places[0]}); ${peek}.view.goTo(${places[1]})`);
    await both();
    await page(`${R}.saveReading()`);
    await sleep(1600); // catatan pemulihan ditulis sesaat sesudah perubahan terakhir
  };
  const dialog = async () => {
    await until(`document.querySelector('.modal.dlg')`, 'dialog');
    return page(`return document.querySelector('.modal.dlg').innerText`);
  };
  const answer = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const savedSettings = () => JSON.parse(fs.readFileSync(path.join(electron.app.getPath('userData'), 'settings.json'), 'utf8'));
  const holds = (look) => page(`return document.activeElement === ${look}.view.root`);

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('tampilannya rusak dengan perubahan di ketiga tab: Pulihkan mengembalikan kedua sisi seperti semula', async () => {
    await page(`await ${R}.open(${q(left)}); for (const file of [${q(right)}, ${q(third)}]) await ${R}.open(file)`);
    for (const [file, index] of [[left, 0], [right, 1], [third, 2]]) assert.ok(await rotate(tabOf(file), index));
    await setUp(right, [3, 6]);
    await crash();
    const offered = await dialog();
    for (const name of ['kiri.pdf', 'kanan.pdf', 'ketiga.pdf']) assert.ok(offered.includes(name), offered);
    await answer('Pulihkan');
    await both();
    assert.deepEqual(await sides(), [['kiri.pdf', 3, true], ['kanan.pdf', 6, true]]);
    assert.deepEqual(await page(`return [...document.querySelectorAll('.rd-head .rd-tab-dot')].map((n) => n.getBoundingClientRect()).map((r) => r.width === r.height && r.width > 0)`), [true, true], 'tanda belum disimpan terpotong');
    assert.equal(await page(`return ${tabOf(third)}.info.dirty`), true, 'tab yang tidak tampil juga pulih');
    await page(`${R}.saveReading()`);
    await sleep(300);
    assert.deepEqual(savedSettings().sideTab, { path: right, page: 6 });
    await page(`await ${R}.save(${tabOf(third)}); await ${R}.close(${tabOf(third)})`);
  });

  await step('hanya dokumen di samping yang belum disimpan: ia kembali di samping, bukan mengambil tempat dokumen utama', async () => {
    await page(`await ${R}.save(${main})`);
    await setUp(right, [4, 2]);
    await crash();
    assert.doesNotMatch(await dialog(), /kiri\.pdf/);
    await answer('Pulihkan');
    await both();
    assert.deepEqual(await sides(), [['kiri.pdf', 4, false], ['kanan.pdf', 2, true]]);
  });

  await step('satu dokumen di kedua sisi, dan pekerjaan di alat: keduanya kembali dan alatnya yang tampil', async () => {
    await page(`await ${R}.save(${tabOf(right)})`);
    assert.ok(await rotate(main, 5));
    const { redact } = jobsFor(app, tmp);
    const file = at('sensor.pdf');
    await redact.source(file);
    await setUp(left, [1, 8]);
    await redact.work(file);
    await until(`(() => { const t = S.tools.redact.tool; return S.drafts.covers(t) && !t.draft.since && !t.draft.writing; })()`, 'draf tertulis');
    await crash();
    assert.match(await dialog(), /sensor\.pdf/);
    await answer('Pulihkan');
    await until(`(() => { const t = S.tools.redact.tool; return !t.restoring && t.state === 'ready' && ${redact.back}; })()`, 'pekerjaan di alat');
    assert.equal(await page(`return document.querySelector('.view-panel.active').id`), 'view-redact');
    await page(`S.tools.redact.tool.setDirty(false); await S.tools.redact.tool.clear(); S.switchView('reader')`);
    await both();
    assert.deepEqual(await sides(), [['kiri.pdf', 1, true], ['kiri.pdf', 8, true]]);
    assert.equal(await page(`return ${R}.tabs.filter((t) => t.sessionId).length`), 1);
  });

  await step('"Nanti": kedua sisi tetap kembali, dan perubahannya masih bisa dipulihkan tanpa menutup sisi samping', async () => {
    await setUp(right, [2, 5]);
    await crash();
    await dialog();
    await answer('Nanti');
    await sleep(300);
    await page(`S.switchView('reader')`);
    await both();
    assert.deepEqual(await sides(), [['kiri.pdf', 2, false], ['kanan.pdf', 5, false]]);
    await until(`/1 perubahan .* belum dipulihkan/.test(document.querySelector('.rd-notices').innerText)`, 'tawaran di atas dokumennya');
    await page(`[...document.querySelectorAll('.rd-notices .btn')].find((b) => b.textContent === 'Pulihkan').click()`);
    await until(`${main}?.info.dirty`, 'dipulihkan');
    await both();
    assert.deepEqual(await sides(), [['kiri.pdf', 2, true], ['kanan.pdf', 5, false]]);
  });

  await step('dokumen utamanya tidak ada lagi: yang di samping tampil sendirian, tidak di kedua sisi', async () => {
    await page(`await ${R}.save(${main})`);
    assert.ok(await rotate(tabOf(right), 0));
    await setUp(right, [2, 5]);
    fs.renameSync(left, at('dipindah.pdf'));
    await crash();
    await dialog();
    await answer('Pulihkan');
    await until(`${main}?.info.dirty`, 'dipulihkan');
    await sleep(400);
    assert.deepEqual(await sides(), [['kanan.pdf', 5, true], null]);
    fs.renameSync(at('dipindah.pdf'), left);
    await page(`await ${R}.save(${main})`);
  });

  await step('F3 dan Shift+F3 menelusuri temuan di sisi yang sedang dilihat, tanpa memindahkan fokus', async () => {
    await page(`await ${R}.open(${q(left)}); await ${R}.openSide(${tabOf(right)}); ${main}.view.goTo(0); ${peek}.view.goTo(0); ${main}.view.root.focus()`);
    await both();
    const found = (look) => page(`return ${look}.find && [${look}.find.query, ${look}.find.at, ${look}.view.current]`);
    await press('F3'); // belum ada yang dicari: bilahnya dibuka
    await until(`document.activeElement?.matches('.rd-find input')`, 'kolom cari');
    await app.type('Ki');
    await until(`${main}.find?.query === 'Ki'`, 'temuan');
    assert.deepEqual(await found(main), ['Ki', 0, 0]);
    // Baris pertama halaman pertama: tidak bisa digulir keluar dari bawah bilah carinya.
    const uncovered = (look) => page(`const r = ${look}.view.root.querySelector('.dv-marks .now').getBoundingClientRect(); const bar = document.querySelector('.rd-find').getBoundingClientRect(); return r.top >= bar.bottom && ${look}.view.root.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))`);
    await sleep(200);
    assert.ok(await uncovered(main), 'temuannya tertutup bilah cari');
    await press('F3'); // juga selagi kolomnya dipegang
    await until(`${main}.find.at === 1`, 'temuan berikutnya');
    await press('F3', ['shift']);
    await press('F3', ['shift']);
    await until(`${main}.find.at === 9 && ${main}.view.current === 9`, 'berputar ke temuan terakhir');

    await page(`document.querySelector('.rd-find input').value = 'Kanan'; ${peek}.view.root.focus()`);
    await press('F3');
    await until(`${peek}.find?.query === 'Kanan'`, 'dicari di samping');
    await sleep(200);
    assert.ok(await uncovered(peek), 'temuan di samping tertutup bilah cari');
    await press('F3');
    await until(`${peek}.find.at === 1 && ${peek}.view.current === 1`, 'temuan berikutnya di samping');
    assert.ok(await holds(peek), 'fokusnya berpindah');
    assert.deepEqual(await found(main), ['Ki', 9, 9], 'sisi yang dikerjakan ikut bergeser');

    // Bilahnya sudah ditutup: kata terakhir dicari lagi dari halaman ini.
    await page(`document.querySelector('.rd-find input').focus()`);
    await press('Escape');
    assert.equal(await found(peek), null);
    await page(`${peek}.view.goTo(4); ${peek}.view.root.focus()`);
    await press('F3', ['shift']);
    await until(`${peek}.find?.at === 3 && ${peek}.view.current === 3`, 'temuan sebelum halaman ini');
    assert.equal(await page(`return document.querySelector('.rd-find .find-count').textContent`), '4 / 10');
    await page(`document.querySelector('.rd-find input').focus()`);
    await press('Escape');
  });

  await step('cetak dan kode QR dari sisi samping: halaman yang dilihat, dan tidak ada alat yang menyala di dokumen sebelahnya', async () => {
    await page(`window.realPrint = S.openPrintDialog; S.openPrintDialog = (job) => (window.printJob = job)`);
    const printed = async () => {
      await page(`window.printJob = null`);
      menu('print-pdf');
      await until(`window.printJob`, 'dialog cetak');
      return page(`return [window.printJob.fileName, window.printJob.currentPage]`);
    };
    await page(`await ${R}.openSide(${tabOf(right)}); ${main}.view.goTo(1); ${peek}.view.goTo(6); ${peek}.view.root.focus()`);
    assert.deepEqual(await printed(), ['kiri.pdf', 2], 'dokumen lain di samping: yang dicetak tetap yang dikerjakan');
    await page(`await ${R}.openSide(${main}); ${peek}.view.goTo(6); ${peek}.view.root.focus()`);
    assert.deepEqual(await printed(), ['kiri.pdf', 7], 'satu dokumen di kedua sisi: halaman yang sedang dilihat');
    await page(`${main}.view.root.focus()`);
    assert.deepEqual(await printed(), ['kiri.pdf', 2]);
    await page(`S.openPrintDialog = window.realPrint; ${peek}.view.root.focus()`);

    await quietToasts();
    menu('read-qr-area');
    await sleep(300);
    assert.match(await toasts(), /Kode QR hanya bisa dibaca di sisi yang dikerjakan.*tekan "Kerjakan yang ini" dulu/);
    assert.equal(await page(`return ${R}.tool`), 'select');
    await page(`${main}.view.root.focus()`);
    menu('read-qr-area');
    await until(`${R}.tool === 'qr'`, 'alatnya menyala di sisi yang dikerjakan');
    await press('Escape');
    await quietToasts();
  });

  await step('Batal di pertanyaan tutup: fokusnya kembali ke tempat semula, di samping maupun di bilah tab', async () => {
    await page(`await ${R}.open(${q(left)}); await ${R}.openSide(${tabOf(right)})`);
    await both();
    assert.ok(await rotate(main, 1));
    assert.ok(await rotate(tabOf(right), 2));
    const before = await sides();
    await page(`${peek}.view.root.focus()`);
    menu('close-tab'); // menutup dokumen utama
    assert.match(await dialog(), /kiri\.pdf/);
    await answer('Batal');
    await sleep(150);
    assert.ok(await holds(peek), 'dari sisi samping');

    await page(`await ${R}.open(${q(third)}, { activate: false }); await ${R}.loadTab(${tabOf(third)})`);
    assert.ok(await rotate(tabOf(third), 0));
    await page(`document.querySelector('.rd-tab[data-tab="' + ${tabOf(third)}.id + '"]').focus()`);
    await press('Delete');
    assert.match(await dialog(), /ketiga\.pdf/);
    await press('Escape');
    await sleep(150);
    assert.equal(await page(`return document.activeElement.matches('.rd-tab') && document.activeElement.title`), third, 'dari bilah tab');
    assert.equal(await page(`return ${R}.side.tab.fileName`), 'kanan.pdf');
    await page(`await ${R}.undo(); await ${R}.close(${tabOf(third)}); await ${R}.activate(${tabOf(left)})`);
    if (!(await page(`return Boolean(${R}.side)`))) await page(`await ${R}.openSide(${tabOf(right)})`);
    assert.deepEqual((await sides()).map(([file, , dirty]) => [file, dirty]), before.map(([file, , dirty]) => [file, dirty]));
  });

  await step('menutup aplikasi dengan perubahan di kedua sisi: Batal tidak mengubah apa pun, Simpan menyimpan keduanya', async () => {
    await page(`${main}.view.goTo(3); ${peek}.view.goTo(5); ${peek}.view.root.focus()`);
    await both();
    const before = await sides();
    assert.deepEqual(before, [['kiri.pdf', 3, true], ['kanan.pdf', 5, true]]);
    const wait = async (done, what) => {
      for (const end = Date.now() + 15000; !done(); await sleep(50)) if (Date.now() > end) throw new Error(`Terlalu lama menunggu: ${what}`);
    };
    asked.length = 0;
    answers.message.push(2);
    win.close();
    await wait(() => asked.length, 'pertanyaan');
    assert.ok(['kiri.pdf', 'kanan.pdf'].every((name) => asked[0].detail.includes(name)), asked[0].detail);
    await sleep(300);
    assert.deepEqual(await sides(), before);
    assert.ok(await holds(peek), 'fokusnya hilang sesudah Batal');

    electron.app.once('will-quit', (event) => event.preventDefault()); // pemeriksaannya masih perlu berjalan
    answers.message.push(0);
    win.close();
    await wait(() => win.isDestroyed(), 'jendela tertutup');
    assert.equal(asked.length, 2);
    const { activeTab, sideTab } = savedSettings();
    assert.deepEqual([activeTab, sideTab], [left, { path: right, page: 5 }]);
    const mupdf = await require('../../src/main/pdf-core').getMuPDF();
    const turned = (file) => {
      const doc = new mupdf.PDFDocument(fs.readFileSync(file));
      const list = Array.from({ length: doc.countPages() }, (_, i) => doc.findPage(i).get('Rotate').asNumber());
      doc.destroy();
      return list.flatMap((angle, i) => (angle ? [i] : []));
    };
    assert.deepEqual([turned(left).includes(1), turned(right).includes(2)], [true, true]);
    assert.deepEqual([(await textsOf(left)).length, (await textsOf(right)).length], [10, 10]);
    const recovery = path.join(electron.app.getPath('userData'), 'recovery');
    assert.deepEqual(fs.readdirSync(recovery).filter((name) => name.endsWith('.json')), [], 'catatan pemulihan tertinggal');
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  electron.app.exit(1);
});
