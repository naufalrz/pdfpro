// Uji layar untuk folder yang besar dan tempat yang lambat: server yang mati tidak menahan beranda atau dokumen lain, folder
// dibaca sambil menghitung dan bisa dibatalkan, dan folder berisi banyak PDF ditanyakan dulu. Servernya ditiru.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { makePdf } = require('./files');

// Dipasang sebelum aplikasi dimuat. Selama `silent`, server itu tidak menjawab; sesudahnya langsung menolak, seperti jaringan yang putus.
const DEAD = '\\\\pdfpro-server-mati\\arsip\\Surat lama.pdf';
const isDead = (target) => /^\\\\pdfpro-server-mati/i.test(String(target));
const server = { silent: true, release: [], stopped: [] };
const refuse = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const { stat, readdir } = fs.promises;
fs.promises.stat = (target, ...rest) => {
  if (!isDead(target)) return stat(target, ...rest);
  return server.silent ? new Promise((_, reject) => server.release.push(() => reject(refuse()))) : Promise.reject(refuse());
};
for (const name of ['statSync', 'existsSync', 'readdirSync']) {
  const real = fs[name];
  fs[name] = (target, ...rest) => {
    if (isDead(target)) server.stopped.push(name);
    return real(isDead(target) ? 'C:\\tidak-ada' : target, ...rest);
  };
}
// Folder yang lambat dibuka satu per satu dari tes.
const slow = { on: false, waiting: [] };
fs.promises.readdir = async (...args) => {
  if (slow.on) await new Promise((resolve) => slow.waiting.push(resolve));
  return readdir(...args);
};

const { start } = require('./app');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-disk-'));
const at = (...name) => path.join(tmp, ...name);
const q = JSON.stringify;

async function run() {
  const near = await makePdf(at('dekat.pdf'), ['Halaman satu', 'Halaman dua']);
  const other = await makePdf(at('lain.pdf'), ['Halaman lain']);
  const page1 = fs.readFileSync(near);
  /** Nama file menurut urutan yang diharapkan: angka berurutan, dan folder dibaca di tempat namanya berada. */
  const fill = (folder, names) =>
    names.map((name) => {
      fs.mkdirSync(path.dirname(at(folder, name)), { recursive: true });
      fs.writeFileSync(at(folder, name), page1);
      return at(folder, name);
    });
  const few = fill('sedikit', ['1.pdf', '2/a.pdf', '2/b.pdf', '3.pdf', '10.pdf']).map(path.normalize);
  const many = fill('banyak', Array.from({ length: 25 }, (_, i) => `${i + 1}.pdf`));

  const openedAt = new Date().toISOString();
  const recent = [DEAD, near].map((p) => ({ path: p, openedAt, pinned: false, size: 5 }));
  const { win, page, until, step, sleep, finish, answers } = await start({ settings: { recent, openTabs: [{ path: DEAD, page: 0 }, { path: near, page: 1 }], activeTab: DEAD } });
  const toast = (words) => until(`${words}.test(document.getElementById('toast-container').textContent)`, `pesan ${words}`);
  const rows = () => page(`return [...document.querySelectorAll('#view-home .recent')].map((n) => [n.querySelector('.recent-name').textContent, n.querySelector('.recent-size').textContent, n.classList.contains('gone')])`);
  const press = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  async function drop(files) {
    for (const type of ['dragEnter', 'dragOver', 'drop']) await win.webContents.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 700, y: 400, data: { items: [], files, dragOperationsMask: 1 } });
  }

  await step('server yang mati tidak menahan beranda: filenya tetap di daftar dan disebut tidak terjangkau', async () => {
    await until(`document.querySelectorAll('#view-home .recent').length === 2`, 'file terakhir', 4000);
    const [dead, alive] = await rows();
    assert.deepEqual(dead, ['Surat lama.pdf', 'Tidak terjangkau', true]);
    assert.deepEqual([alive[0], alive[2]], ['dekat.pdf', false]);
    assert.equal(await page(`const n = document.querySelector('#view-home .recent-size'); return n.scrollWidth <= n.clientWidth`), true, 'tulisannya terpotong');
  });

  await step('dokumen lain langsung terbuka, dan tab dokumen di server itu tidak dibuang', async () => {
    await page(`S.switchView('reader')`);
    await until(`S.reader.current()?.state === 'open' && S.reader.current().filePath === ${q(near)}`, 'dokumen yang terjangkau', 4000);
    assert.deepEqual(await page(`return S.reader.tabs.map((t) => [t.fileName, t.state])`), [['Surat lama.pdf', 'asleep'], ['dekat.pdf', 'open']]);
    assert.equal(await page(`return S.reader.current().view.current`), 1, 'halaman terakhir');
    await page(`await S.reader.open(${q(other)})`);
    assert.equal(await page(`return S.reader.current().state`), 'open');
  });

  await step('perubahan yang belum disimpan di drive yang lambat ditawarkan di atas dokumennya, bukan dilewatkan', async () => {
    const channel = 'session:recovery-list';
    const original = electron.ipcMain._invokeHandlers.get(channel);
    const answer = (fn) => {
      electron.ipcMain.removeHandler(channel);
      electron.ipcMain.handle(channel, fn);
    };
    await page(`await S.reader.open(${q(near)})`);
    answer(() => ({ ok: true, items: [{ id: 'jauh.json', filePath: near, fileName: 'dekat.pdf', savedAt: openedAt, changes: 3, needsPassword: false, away: true }] }));
    try {
      await page(`S.reader.start().then(S.reader.renderNotices)`);
      await until(`/3 perubahan dari .* belum dipulihkan/.test(document.querySelector('.rd-notices').textContent)`, 'pemberitahuan di atas dokumen', 5000);
    } finally {
      answer(original);
    }
    assert.equal(await page(`return Boolean(document.querySelector('.modal.dlg'))`), false, 'ditanyakan padahal filenya belum tentu bisa dibuka');
    await page(`[...document.querySelectorAll('.rd-notices .btn')].find((b) => b.textContent === 'Buang').click()`);
  });

  await step('dokumen di server yang putus dijelaskan, bisa dicoba lagi, dan tidak hilang dari daftar', async () => {
    server.silent = false;
    server.release.forEach((answer) => answer());
    await page(`await S.reader.open(${q(DEAD)})`);
    const card = await page(`return document.querySelector('.rd-card').textContent`);
    assert.match(card, /Dokumen belum bisa dibuka.*tidak terjangkau.*Coba Lagi/);
    await sleep(600);
    assert.ok((await page(`return (await window.pdfApi.getSettings()).openTabs.map((t) => t.path)`)).includes(DEAD), 'tabnya tidak ikut diingat');
    await page(`S.switchView('home')`);
    await until(`document.querySelector('#view-home .recent.gone .recent-open')`, 'baris yang redup');
    await page(`document.querySelector('#view-home .recent.gone .recent-open').click()`);
    await toast('/Surat lama\\.pdf" belum bisa dibuka\\. Lokasinya sedang tidak terjangkau/');
    assert.equal(await page(`return Boolean(document.querySelector('.modal.dlg'))`), false, 'ditawari menghapusnya dari daftar');
    assert.deepEqual(server.stopped, [], 'proses utama menunggu jawaban server');
  });

  await step('folder berisi banyak PDF ditanyakan dulu, dan bisa dialihkan ke Proses Banyak File', async () => {
    const before = await page(`return S.reader.tabs.length`);
    await page(`S.switchView('home')`);
    await drop([at('banyak')]);
    await until(`/Buka 25 PDF sekaligus/.test(document.querySelector('.modal.dlg')?.textContent)`, 'pertanyaan');
    await press('Batal');
    await sleep(200);
    assert.deepEqual(await page(`return [S.reader.tabs.length, Boolean(document.querySelector('#view-home.active'))]`), [before, true]);
    await drop([at('banyak')]);
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan');
    await press('Proses Banyak File');
    await until(`document.querySelector('#view-batch.active') && S.tools.batch.tool.files.items.length === 25`, 'daftar proses massal');
    assert.deepEqual(await page(`return S.tools.batch.tool.files.items.map((i) => i.filePath)`), many);
    assert.equal(await page(`return S.reader.tabs.length`), before);
    await page(`S.switchView('home')`);
    await drop([at('sedikit')]);
    await until(`S.reader.tabs.length === ${before + 5} && S.reader.current()?.filePath === ${q(few.at(-1))}`, 'lima dokumen langsung terbuka');
  });

  await step('mencari PDF di folder yang lambat: jumlahnya terlihat, hasilnya belum bisa diproses, dan bisa dibatalkan', async () => {
    const files = 'S.tools.merge.tool.files';
    const names = () => page(`return ${files}.items.map((i) => i.filePath)`);
    await page(`S.switchView('merge'); await ${files}.add([${q(near)}, ${q(other)}])`);
    await until(`!S.tools.merge.tool.problem`, 'dua file siap digabungkan');
    slow.on = true;
    await page(`window.adding = ${files}.add([${q(at('sedikit'))}])`);
    await until(`/Mencari PDF di folder/.test(document.querySelector('.jobs')?.textContent)`, 'bilah pekerjaan');
    assert.equal(await page(`return S.tools.merge.tool.problem`), 'Mencari PDF di folder');
    slow.waiting.shift()();
    await until(`/\\d+ PDF ditemukan/.test(document.querySelector('.jobs').textContent)`, 'jumlah yang ditemukan');
    await page(`document.querySelector('.jobs button').click(); await window.adding`);
    assert.deepEqual(await names(), [near, other]);
    assert.equal(await page(`return S.tools.merge.tool.problem`), '');
    slow.on = false;
    slow.waiting.forEach((go) => go());
    await page(`await ${files}.add([${q(at('sedikit'))}])`);
    assert.deepEqual(await names(), [near, other, ...few]);
  });

  await step('Tambah Folder memasukkan isinya menurut urutan, dan folder tanpa PDF dijelaskan', async () => {
    const files = 'S.tools.merge.tool.files';
    const pick = () => page(`await ${files}.pickFolder()`);
    await page(`${files}.clear()`);
    answers.open.push(at('sedikit'));
    await pick();
    assert.deepEqual(await page(`return ${files}.items.map((i) => i.filePath)`), few);
    fs.mkdirSync(at('kosong'));
    answers.open.push(at('kosong'));
    await pick();
    await toast('/Tidak ada file PDF yang bisa diambil dari folder itu/');
    await pick(); // dialognya dibatalkan
    await page(`document.getElementById('toast-container').replaceChildren(); await ${files}.add([${q(path.dirname(DEAD))}])`);
    assert.deepEqual(await page(`return [...document.getElementById('toast-container').children].map((n) => n.textContent)`), [`${path.dirname(DEAD)}: Lokasinya sedang tidak terjangkau. Periksa jaringan atau drive-nya, lalu coba lagi.`]);
    assert.equal(await page(`return ${files}.items.length`), few.length);
  });

  await sleep(100);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
