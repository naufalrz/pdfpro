// Uji layar: dua sisi dengan dokumen besar, yang dibaca langsung dari filenya. Filenya hilang lalu kembali, diganti program lain,
// proses pembacanya diganti atau dimulai ulang. Yang belum disimpan, riwayat urungkan, tempat membaca, dan pembagian sisinya harus tetap.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

process.env.PDFPRO_DISK_LIMIT = '0'; // setiap file dianggap besar; diteruskan ke proses pembaca
const { makePdf, textsOf, notesOf } = require('./files');
const { start } = require('./app');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-samping-besar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const flag = at('macet');
process.env.UJI_MACET = flag;
const pagesOf = (title, count = 10) => Array.from({ length: count }, (_, i) => `${title} ${i + 1}`);

async function run() {
  const left = await makePdf(at('kiri.pdf'), pagesOf('Kiri'));
  const right = await makePdf(at('kanan.pdf'), pagesOf('Kanan'));
  const revised = await makePdf(at('revisi.pdf'), pagesOf('Revisi'));
  const shorter = await makePdf(at('pendek.pdf'), pagesOf('Pendek', 6));
  const app = await start({ fork: (_file, args, options) => electron.utilityProcess.fork(path.join(__dirname, 'bagian', 'macet.js'), args, options) });
  const { page, until, killReader, step, sleep, finish } = app;
  const R = 'S.reader';
  const main = `${R}.current()`;
  const peek = `${R}.side.peek`;
  const tabOf = (file) => `${R}.tabs.find((t) => t.filePath === ${q(file)})`;
  const readerPid = () => electron.app.getAppMetrics().find((p) => p.name === 'PDF Studio Pro (pembaca)')?.pid;
  const toasts = () => page(`return document.getElementById('toast-container').innerText.replace(/\\s+/g, ' ')`);
  const quietToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  const note = (tab, contents, pageIndex = 0) =>
    page(`return (await ${R}.change(${tab}, 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: ${pageIndex}, xNorm: 0.5, yNorm: 0.3, wNorm: 0.04, hNorm: 0.03, author: 'Uji', contents: ${q(contents)} } }], label: 'Tambah catatan' })).ok`);
  const drawn = (look, what = 'tergambar') => until(`${look} && ${look}.view.mounted.get(${look}.view.current)?.baseKey === ${look}.view.baseJob(${look}.view.current).key && !${look}.view.root.querySelector('.dv-failure')`, `${look} ${what}`);
  const both = async () => {
    await until(`${main} && ${R}.side?.begun && ${R}.side.shown && ${R}.side.tab.state === 'open'`, 'kedua sisi terbuka');
    await drawn(main);
    await drawn(peek);
  };
  /** Yang harus tetap sama di setiap gangguan: isi, urungan, dan tempat membaca di kedua sisi. */
  const state = () =>
    page(`return [${main}, ${peek}].map((look) => {
      const { page, y } = look.view.position();
      const { dirty, canUndo, undoLabel, pageCount } = look.info;
      return { file: look.fileName, page, y: Math.round(y * 50) / 50, zoom: Math.round(look.view.shownZoom * 100), dirty, canUndo, undoLabel, pageCount };
    })`);
  const place = (look, i, y) => page(`${look}.view.goTo(${i}); ${look}.view.root.scrollTop += ${look}.view.bh[${i}] * ${y}`);
  const failures = () => page(`return [...document.querySelectorAll('.rd-stage > .rd-pane')].map((pane) => pane.querySelector('.dv:not([hidden]) .dv-failure span')?.textContent || pane.querySelector('.rd-card h2, .rd-wait')?.textContent || null)`);
  const retry = (pane) => page(`document.querySelector('${pane} .dv:not([hidden]) .dv-failure .btn, ${pane} .rd-card .btn-primary').click()`);
  const MAIN = '.rd-pane:not(.rd-beside)';
  const SIDE = '.rd-beside';

  /** Pindahkan sebuah file, juga bila proses pembacanya baru saja membukanya lagi. */
  async function moved(from, to) {
    for (let tries = 30; ; tries--) {
      try {
        return fs.renameSync(from, to);
      } catch (err) {
        if (!tries || err.code !== 'EPERM') throw err;
        await sleep(150);
      }
    }
  }
  async function replaceWith(source, target) {
    await sleep(700);
    fs.copyFileSync(source, at('program-lain.tmp'));
    await moved(at('program-lain.tmp'), target);
  }
  const pull = async (file) => {
    await sleep(700);
    await moved(file, `${file}.dicabut`);
  };
  const plug = async (file) => {
    fs.renameSync(`${file}.dicabut`, file);
    await sleep(600);
  };
  const redraw = () => page(`${main}.view.refresh('all'); ${peek}.view.refresh('all')`);

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  await page(`await ${R}.open(${q(left)}); await ${R}.open(${q(right)}, { activate: false }); await ${R}.openSide(${tabOf(right)})`);
  await both();

  for (const twice of [false, true]) {
    const what = twice ? 'satu dokumen di dua sisi' : 'dua dokumen';
    const other = twice ? left : right;

    await step(`${what}: file yang sempat hilang menjelaskan sebabnya di setiap sisi, lalu keduanya kembali`, async () => {
      if (twice) {
        await page(`await ${R}.openSide(${main})`);
        await both();
      }
      assert.ok(await note(main, 'kiri belum disimpan'));
      if (!twice) assert.ok(await note(tabOf(right), 'kanan belum disimpan', 1));
      await place(main, 3, 0.3);
      await place(peek, 7, 0.4);
      await both();
      const before = await state();
      assert.deepEqual(before.map((s) => [s.page, s.dirty]), [[3, true], [7, true]]);
      await pull(other);
      await redraw();
      await until(`document.querySelector('${SIDE} .dv-failure')${twice ? ` && document.querySelector('${MAIN} .dv:not([hidden]) .dv-failure')` : ''}`, 'penjelasan');
      const [mainSays, sideSays] = await failures();
      assert.match(sideSays, /tidak ada lagi di tempatnya.*Perubahan Anda tetap ada/);
      if (twice) assert.equal(mainSays, sideSays);
      else assert.equal(mainSays, null, 'dokumen yang lain ikut gagal');
      await plug(other);
      await retry(SIDE); // satu tombol cukup untuk semua halamannya
      await both();
      assert.deepEqual(await state(), before);
      await page(`${main}.view.root.focus()`);
    });

    await step(`${what}: proses pembacanya mati selagi filenya hilang; Coba Lagi di satu sisi mengembalikan semuanya`, async () => {
      const before = await state();
      await sleep(1600); // sampai catatan pemulihannya tertulis
      await pull(other);
      await killReader();
      await sleep(300);
      await redraw();
      await until(`document.querySelector('${twice ? MAIN : SIDE} .rd-card h2')`, 'kartu dokumen yang belum bisa dibuka');
      const [mainSays, sideSays] = await failures();
      assert.match(twice ? mainSays : sideSays, /belum bisa dibuka|gagal dibuka/);
      if (twice) assert.match(sideSays, /Menunggu dokumen ini terbuka lagi di sebelah/);
      await plug(other);
      await quietToasts();
      await page(`document.querySelector('${twice ? MAIN : SIDE} .rd-card .btn-primary').focus()`);
      await retry(twice ? MAIN : SIDE);
      await both();
      assert.deepEqual(await state(), before.map((s) => ({ ...s, canUndo: true })));
      assert.equal(await page(`return document.activeElement === ${twice ? main : peek}.view.root`), true, 'fokusnya hilang bersama kartunya');
      await page(`${main}.view.root.focus()`);
    });

    await step(`${what}: urungkan bekerja di dokumennya sesudah semua itu`, async () => {
      await page(`await ${R}.undo()`);
      const [now, side] = await state();
      assert.deepEqual([now.dirty, side.dirty, side.canUndo], twice ? [false, false, false] : [false, true, true]);
      await page(`await ${R}.redo()`);
      assert.equal((await state())[0].dirty, true);
    });

    await step(`${what}: diganti program lain selagi ada yang belum disimpan; tempat membaca dan perubahannya ikut`, async () => {
      await quietToasts();
      const before = await state();
      await replaceWith(revised, other);
      await page(`window.dispatchEvent(new Event('focus'))`);
      await until(`/dibuka ulang/.test(document.getElementById('toast-container').textContent)`, 'kabar bahwa isinya berganti');
      await both();
      const now = await state();
      const same = ({ file, page: i, y, zoom, dirty, pageCount }) => ({ file, page: i, y, zoom, dirty, pageCount });
      assert.deepEqual(now.map(same), before.map(same));
      const text = await page(`return (await ${R}.text(${peek}, 7))[0].words.map((w) => w.t).join(' ')`);
      assert.equal(text, 'Revisi 8');
      assert.equal((await toasts()).split('dibuka ulang').length - 1, 1, 'dikabarkan lebih dari sekali');
      await until(`/Revisi 8/.test(document.querySelector('${SIDE} .dv-page[data-page="7"] .dv-words')?.textContent)`, 'teks untuk pembaca layar');
      assert.ok(await page(`return ${R}.save(${twice ? main : tabOf(right)})`));
      assert.deepEqual((await textsOf(other))[7], 'Revisi 8');
    });

    await step(`${what}: disimpan, prosesnya diganti diam-diam, dan sisi yang lain tidak kehilangan apa pun`, async () => {
      if (twice) assert.ok(await note(main, 'satu lagi', 2));
      const before = await state();
      const pid = readerPid();
      assert.ok(await page(`return ${R}.save(${main})`));
      for (let tries = 60; [undefined, pid].includes(readerPid()) && tries; tries--) await sleep(100);
      assert.notEqual(readerPid(), pid, 'prosesnya tidak diganti');
      await quietToasts();
      await both();
      const now = await state();
      const places = (list) => list.map(({ file, page: i, y, zoom }) => ({ file, page: i, y, zoom }));
      assert.deepEqual(places(now), places(before));
      assert.equal(now[0].dirty, false);
      assert.equal(now[1].dirty, twice ? false : before[1].dirty);
      assert.equal(await toasts(), '');
      assert.ok((await notesOf(left)).flat().includes(twice ? 'satu lagi' : 'kiri belum disimpan'));
    });

    await step(`${what}: "Mulai Ulang Pembaca" selagi sisi samping macet`, async () => {
      assert.ok(await note(main, 'sebelum macet', 1));
      if (!twice) assert.ok(await note(tabOf(right), 'di samping sebelum macet', 1));
      await place(main, 2, 0.2);
      await place(peek, 5, 0.3);
      await both();
      const before = await state();
      await sleep(1600);
      await quietToasts();
      fs.writeFileSync(flag, '9');
      await page(`${peek}.view.goTo(9)`);
      await until(`document.querySelector('.job-stuck')`, 'pertanyaan', 60000);
      await page(`[...document.querySelectorAll('.job-stuck .btn')].find((b) => b.textContent === 'Mulai Ulang Pembaca').click()`);
      await until(`document.querySelector('${SIDE} .dv-page[data-page="9"] .dv-failure')`, 'halaman yang ditahan');
      fs.rmSync(flag);
      await drawn(main);
      const now = await state();
      assert.deepEqual(now[0], { ...before[0], canUndo: true });
      assert.deepEqual([now[1].page, now[1].dirty, now[1].pageCount], [9, true, 10]);
      await page(`document.querySelector('${SIDE} .dv-page[data-page="9"] .dv-failure .btn').click()`);
      await drawn(peek, 'sesudah dicoba lagi');
      await page(`await ${R}.undo()`);
      assert.equal((await state())[0].dirty, false);
      await place(peek, 5, 0.3);
    });

    await step(`${what}: isinya diganti dengan yang lebih pendek; kedua sisi tetap di halaman yang ada`, async () => {
      await page(`for (const tab of ${R}.tabs) if (tab.info?.dirty) await ${R}.save(tab)`);
      await sleep(600);
      await quietToasts();
      await place(main, 3, 0.2);
      await place(peek, 8, 0.2);
      const before = await state();
      await replaceWith(shorter, other);
      await page(`window.dispatchEvent(new Event('focus'))`);
      await until(`/dibuka ulang/.test(document.getElementById('toast-container').textContent)`, 'kabar bahwa isinya berganti');
      await both();
      const now = await state();
      assert.deepEqual([now[1].page, now[1].pageCount], [5, 6]);
      assert.deepEqual([now[0].page, now[0].y, now[0].pageCount], [3, before[0].y, twice ? 6 : 10]);
      assert.equal(await page(`return document.querySelector('${SIDE} .dv-page').getAttribute('aria-label').replace(/\\d+/, 'n')`), 'Halaman n dari 6');
    });
  }

  await step('tab yang gagal dibuka lagi ditutup: kartunya menyebut perubahannya, dan perubahan itu ditawarkan begitu dokumennya dibuka', async () => {
    await page(`await ${R}.openSide(${tabOf(right)})`);
    await both();
    assert.ok(await note(tabOf(right), 'jangan hilang', 1));
    await sleep(1600); // sampai catatan pemulihannya tertulis
    await pull(right);
    await killReader();
    await sleep(300);
    await redraw();
    await until(`document.querySelector('${SIDE} .rd-card h2')`, 'kartu dokumen yang gagal dibuka');
    assert.match(await page(`return document.querySelector('${SIDE} .rd-card').textContent`), /Perubahan yang belum disimpan tetap tercatat/);
    await page(`await ${R}.close(${tabOf(right)})`);
    await plug(right);
    await page(`await ${R}.open(${q(right)})`);
    await until(`/1 perubahan .* belum dipulihkan/.test(document.querySelector('.rd-notices').innerText)`, 'tawaran di atas dokumennya');
    await page(`[...document.querySelectorAll('.rd-notices .btn')].find((b) => b.textContent === 'Pulihkan').click()`);
    await until(`${main}?.info.dirty`, 'dipulihkan');
    assert.ok(await page(`return ${R}.save(${main})`));
    assert.ok((await notesOf(right)).flat().includes('jangan hilang'));
  });

  fs.rmSync(flag, { force: true });
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  fs.rmSync(flag, { force: true });
  console.error(err);
  electron.app.exit(1);
});
