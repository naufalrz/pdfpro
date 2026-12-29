// Uji layar untuk rupa aplikasi: ukuran tampilan, tema, kontras tinggi, dan alat yang tetap muat di jendela tersempit.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, nativeImage, nativeTheme } = require('electron');
const { start } = require('./app');
const { buildMenuTemplate } = require('../../src/main/app-menu');
const { makePdf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-rupa-'));
const q = JSON.stringify;

/** Kendali di tampilan yang sedang terbuka yang terpotong tepi jendela atau wadahnya, padahal tidak bisa digulir ke sana. */
const CUT_OFF = `
  const root = document.querySelector('.view-panel.active');
  const cut = [];
  for (const side of root.querySelectorAll('.tl-side')) if (side.scrollWidth > side.clientWidth) cut.push('kolom pilihan melebar');
  for (const text of root.querySelectorAll('.dg-wait')) if (text.scrollHeight > text.clientHeight || text.scrollWidth > text.clientWidth) cut.push(text.textContent);
  for (const node of root.querySelectorAll('button, input, select, textarea, summary')) {
    const r = node.getBoundingClientRect();
    if (!node.offsetParent || !r.width) continue;
    let box = node.parentElement;
    while (box !== document.body && !/auto|scroll/.test(getComputedStyle(box).overflow)) {
      const b = box.getBoundingClientRect();
      if (/hidden|clip/.test(getComputedStyle(box).overflow) && (r.right > b.right + 1 || r.left < b.left - 1 || r.bottom > b.bottom + 1 || r.top < b.top - 1)) {
        cut.push(node.title || node.textContent.trim() || node.type);
        break;
      }
      box = box.parentElement;
    }
  }
  return cut;`;

async function run() {
  const doc = await makePdf(path.join(tmp, 'Laporan Keuangan 2026.pdf'), Array.from({ length: 4 }, (_, i) => [`Halaman ${i + 1}`]));
  const other = await makePdf(path.join(tmp, 'Surat Perjanjian Sewa.pdf'), ['Satu', 'Dua']);
  const pictures = ['Foto Gudang.png', 'Bukti Transfer Januari 2026.png'].map((name) => path.join(tmp, name));
  for (const file of pictures) fs.writeFileSync(file, nativeImage.createFromBitmap(Buffer.alloc(30 * 40 * 4, 0x80), { width: 30, height: 40 }).toPNG());
  let firstColor = '';
  app.once('browser-window-created', (_event, window) => setImmediate(() => (firstColor = window.getBackgroundColor())));
  const { win, page, until, menu, press, step, sleep, finish, area, answers } = await start({ settings: { uiScale: 1.3, theme: 'dark' } });
  const reload = async () => {
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await until(`window.pdfStudio?.TOOLS`, 'jendela dimuat ulang');
  };
  /** Keadaan Windows yang ditiru lewat Chromium: { 'prefers-color-scheme': 'dark', 'forced-colors': 'active' }. */
  const windows = (state) => win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: Object.entries(state).map(([name, value]) => ({ name, value })) });
  const shownTheme = () => page(`return document.documentElement.dataset.theme`);
  const scale = () => page(`return window.pdfApi.getUiScale()`);
  const settings = () => page(`return window.pdfApi.getSettings()`);
  const click = (text) => page(`[...document.querySelectorAll('.modal .btn')].find((b) => b.textContent === ${q(text)}).click()`);
  const read = async (file) => {
    await page(`await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.filePath === ${q(file)} && document.querySelector('#view-reader.active .dv-page.ready')`, 'halaman di pembaca');
  };

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  // -------------------------------------------------------------------------
  // Ukuran tampilan
  // -------------------------------------------------------------------------
  await step('ukuran tampilan yang tersimpan berlaku sejak jendela dibuka', async () => {
    assert.equal(await scale(), 1.3);
    assert.equal(await page(`return Math.round(innerWidth * 1.3)`), win.getContentBounds().width);
  });

  await step('ukuran tampilan tidak mengubah ukuran sebenarnya dan ketajaman halaman', async () => {
    await read(doc);
    await page(`S.reader.current().view.setZoom(1)`);
    for (const n of [1.3, 1, 1.5]) {
      await page(`await window.pdfApi.setSettings({ uiScale: ${n} })`);
      await until(`window.pdfApi.getUiScale() === ${n}`, `ukuran ${n}`);
      const measure = `(() => { const p = S.reader.current().view.mounted.get(0); const css = p?.base.getBoundingClientRect().width || 0; return { css, sharp: Boolean(p?.baseKey) && Math.abs(p.base.width - css * devicePixelRatio) <= 1 }; })()`;
      await until(`${measure}.sharp`, `halaman tajam pada ${n}`);
      const { css } = await page(`return ${measure}`);
      assert.ok(Math.abs(css * n - (595 * 96) / 72) < 1.5, `lebar halaman ${css * n} pada ${n}`);
      assert.equal(await page(`return S.reader.current().view.shownZoom`), 1);
    }
  });

  await step('Preferensi menerapkan ukuran seketika, dan Batal mengembalikannya', async () => {
    await page(`await window.pdfApi.setSettings({ uiScale: 1.15 })`);
    const choose = async (n) => {
      menu('settings');
      await until(`document.querySelector('.modal')`, 'Preferensi');
      const options = await page(`const s = [...document.querySelectorAll('.modal .field')].find((f) => f.textContent.startsWith('Ukuran tampilan')).querySelector('select'); const list = [s.value, ...[...s.options].map((o) => o.textContent)]; s.value = ${n}; s.dispatchEvent(new Event('change')); return list`);
      assert.deepEqual(options, ['1.15', '100%', '115%', '130%', '150%']);
      await until(`window.pdfApi.getUiScale() === ${n}`, `ukuran ${n}`);
    };
    await choose(1.5);
    await click('Batal');
    await until(`window.pdfApi.getUiScale() === 1.15`, 'ukuran semula');
    await choose(1.3);
    await click('Simpan');
    await sleep(200);
    assert.deepEqual([await scale(), (await settings()).uiScale], [1.3, 1.3]);
    await reload();
    assert.equal(await scale(), 1.3);
  });

  await step('layar yang kecil membatasi ukuran tanpa mengubah pilihan pengguna', async () => {
    await page(`await window.pdfApi.setSettings({ uiScale: 1.5 })`);
    Object.assign(area, { width: 1093, height: 566 });
    win.setPosition(-5900, 0); // seperti pintasan Windows: jendelanya berpindah tanpa diseret
    await until(`window.pdfApi.getUiScale() === 1.3`, 'ukuran terbesar yang muat');
    assert.deepEqual(await page(`return window.pdfApi.getUiScales()`), { choices: [1, 1.15, 1.3], now: 1.3 });
    assert.equal((await settings()).uiScale, 1.5);
    Object.assign(area, { width: 1920, height: 1040 });
    win.setPosition(-6000, 0);
    await until(`window.pdfApi.getUiScale() === 1.5`, 'ukuran pilihan pengguna');
  });

  await step('gambar mini yang sedang dibaca saat ukuran berganti dibaca lagi dengan ketajaman yang baru', async () => {
    const asked = await page(`
      const asked = [];
      let give = null;
      const load = (list, edge) => new Promise((resolve) => {
        asked.push(edge / 100 / devicePixelRatio);
        give = () => resolve({ ok: true, items: list.map((pageIndex) => ({ pageIndex, node: S.ui.el('i', {}, String(edge)) })) });
      });
      const next = async (what) => { for (let i = 0; i < 100 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); };
      const grid = new S.PageGrid({ pages: () => [{ width: 100, height: 100 }], edge: () => 100, load });
      Object.assign(grid.root.style, { position: 'fixed', inset: '0 50% 50% 0' });
      document.body.append(grid.root);
      await next(() => give);
      const old = devicePixelRatio;
      await window.pdfApi.setSettings({ uiScale: 1 });
      await next(() => grid.cache.density !== old);
      give();
      await next(() => asked.length > 1);
      give();
      await next(() => grid.root.querySelector('i'));
      const shown = Number(grid.root.querySelector('i')?.textContent) / 100 / devicePixelRatio;
      grid.dead = true;
      grid.root.remove();
      return [...asked, shown].map((n) => Math.round(n * 100) / 100)`);
    await page(`await window.pdfApi.setSettings({ uiScale: 1.5 })`);
    assert.deepEqual(asked, [1, 1, 1]);
  });

  // -------------------------------------------------------------------------
  // Tema
  // -------------------------------------------------------------------------
  await step('tema yang tersimpan berlaku sebelum jendelanya terlihat', async () => {
    assert.equal(firstColor, '#0B1120');
    assert.equal(nativeTheme.themeSource, 'dark');
    assert.equal(await shownTheme(), 'dark');
    assert.equal(await page(`return getComputedStyle(document.documentElement).colorScheme`), 'dark');
  });

  await step('pilihan tema dari versi lama terbawa sekali, dan tidak menimpa pilihan yang baru', async () => {
    const start = async (theme, old) => {
      await page(`await window.pdfApi.setSettings({ theme: ${q(theme)} }); localStorage.setItem('pdf-unlocker-theme', ${q(old)})`);
      await reload();
      await until(`!localStorage.getItem('pdf-unlocker-theme')`, 'pilihan lama dipindahkan');
      return [(await settings()).theme, nativeTheme.themeSource, await shownTheme()];
    };
    assert.deepEqual(await start(null, 'light'), ['light', 'light', 'light']);
    assert.deepEqual(await start(null, 'dark'), ['dark', 'dark', 'dark']);
    assert.deepEqual(await start('light', 'dark'), ['light', 'light', 'light']);
  });

  await step('Ikuti Windows: tema berganti selagi aplikasi terbuka', async () => {
    await page(`await window.pdfApi.setSettings({ theme: null })`);
    assert.equal(nativeTheme.themeSource, 'system', 'pemasangan baru mengikuti Windows');
    for (const theme of ['dark', 'light', 'dark']) {
      await windows({ 'prefers-color-scheme': theme });
      await until(`document.documentElement.dataset.theme === ${q(theme)}`, theme);
    }
    await windows({});
  });

  await step('Preferensi mengganti tema seketika, dan Batal mengembalikannya', async () => {
    await page(`await window.pdfApi.setSettings({ theme: 'light' })`);
    const choose = async (name, theme) => {
      menu('settings');
      await until(`document.querySelector('.modal')`, 'Preferensi');
      await page(`[...document.querySelectorAll('.modal .seg-item')].find((b) => b.textContent === ${q(name)}).click()`);
      await until(`document.documentElement.dataset.theme === ${q(theme)}`, name);
    };
    await choose('Gelap', 'dark');
    assert.equal(win.getBackgroundColor(), '#0B1120');
    await click('Batal');
    await until(`document.documentElement.dataset.theme === 'light'`, 'tema semula');
    assert.equal((await settings()).theme, 'light');
    await choose('Gelap', 'dark');
    await click('Simpan');
    await sleep(200);
    assert.equal((await settings()).theme, 'dark');
    await page(`document.querySelector('#btn-theme-toggle').click()`);
    await until(`document.documentElement.dataset.theme === 'light'`, 'tombol tema');
    assert.equal((await settings()).theme, 'light');
  });

  await step('pilihan warna disebut dengan namanya', async () => {
    const names = await page(`
      const button = S.ui.colorButton({ label: 'Warna garis', value: '#facc15', allowNone: true });
      document.body.append(button);
      const list = [button.title];
      button.click();
      const grid = [...document.querySelectorAll('.color-grid .swatch')];
      list.push(...new Set(grid.map((n) => n.title === n.getAttribute('aria-label') && n.title)));
      grid.at(-1).click();
      list.push(button.getAttribute('aria-label'));
      for (const color of ['#0f766e', undefined]) button.set(color), list.push(button.title);
      button.remove();
      return list`);
    assert.deepEqual(names, ['Warna garis: Kuning', 'Kuning', 'Hijau muda', 'Biru langit', 'Merah muda', 'Jingga', 'Merah', 'Biru', 'Hijau', 'Ungu', 'Hitam', 'Abu-abu', 'Putih', 'Tanpa warna', 'Warna garis: Tanpa warna', 'Warna garis: Toska tua', 'Warna garis: Beragam']);
  });

  // -------------------------------------------------------------------------
  // Alat yang disematkan, dan dokumen yang ikut dibuka
  // -------------------------------------------------------------------------
  const nav = () => page(`return [...document.querySelector('.nav-list').children].map((n) => n.dataset.view || n.textContent.trim())`);
  const cards = () => page(`return [...document.querySelectorAll('.hub-section:not([hidden])')].map((s) => [...s.querySelectorAll('.hub-section-title, .hub-slot:not([hidden]) .hub-card-title')].map((n) => n.textContent))`);
  const names = (...views) => page(`return ${q(views)}.map((view) => S.toolInfo(view).name)`);
  const row = (view) => `document.querySelector('.nav-item[data-view="${view}"]')`;
  const choose = (view) => page(`${row(view)}.click()`);
  const pick = (label) => page(`[...document.querySelectorAll('.pop-menu .pop-item')].find((b) => b.textContent === ${q(label)}).click()`);
  const held = (view) => page(`const { tool } = S.tools[${q(view)}]; return [tool.state, tool.doc?.filePath || null]`);
  const holds = (view, file) => until(`S.tools[${q(view)}].tool.state === 'ready' && S.tools[${q(view)}].tool.doc.filePath === ${q(file)}`, `${view} memegang ${path.basename(file)}`);
  const offer = (view) => page(`const bar = document.querySelector('#view-${view} .tl-offer'); return bar.hidden ? '' : bar.querySelector('.btn').textContent`);

  await step('alat disematkan dengan tombol, klik kanan, dan papan ketik, lalu diingat', async () => {
    await page(`S.switchView('home')`);
    const [navBefore, cardsBefore] = [await nav(), await cards()];
    const [compress, ocr, merge] = await names('compress', 'ocr', 'merge');

    await page(`document.querySelector(${q(`.hub-slot [aria-label="Sematkan di atas: ${compress}"]`)}).click()`);
    const at = await page(`${row('ocr')}.scrollIntoView({ block: 'center' }); const r = ${row('ocr')}.getBoundingClientRect(); const n = window.pdfApi.getUiScale(); return { x: Math.round((r.left + 20) * n), y: Math.round((r.top + 10) * n) }`);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, button: 'right', clickCount: 1, ...at });
    await until(`document.querySelector('.pop-menu')`, 'menu klik kanan');
    await pick('Sematkan di atas');
    await page(`${row('merge')}.focus()`);
    await press('F10', ['shift']);
    await until(`document.querySelector('.pop-menu')`, 'menu dari papan ketik');
    await press('Down');
    await press('Down');
    await press('Enter');
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    await until(`S.pins.has('merge')`, 'disematkan dengan papan ketik');
    assert.equal(await page(`return document.activeElement === ${row('merge')}`), true, 'fokus tetap di alatnya');

    const expectPinned = async (what) => {
      const list = await nav();
      assert.deepEqual(list.slice(0, 6), ['home', 'reader', 'Disematkan', 'compress', 'ocr', 'merge'], what);
      assert.equal(new Set(list).size, list.length, 'tidak ada yang tampil dua kali');
      assert.deepEqual((await cards())[0], ['Disematkan', compress, ocr, merge], what);
    };
    await expectPinned('sesudah disematkan');
    assert.deepEqual((await settings()).pinnedTools, ['compress', 'ocr', 'merge']);
    await page(`await window.pdfApi.setSettings({ pinnedTools: ['compress', 'alat-lama', 'ocr', 'ocr', 'merge'] })`);
    await reload();
    await until(`document.querySelector('.nav-list').children[2].textContent === 'Disematkan'`, 'sematan sesudah dimuat ulang');
    await page(`S.switchView('home')`);
    await expectPinned('sesudah dimuat ulang');

    for (const name of [ocr, compress, merge]) await page(`document.querySelector(${q(`.hub-slot [aria-label="Lepas dari atas: ${name}"]`)}).click()`);
    assert.deepEqual(await nav(), navBefore);
    assert.deepEqual(await cards(), cardsBefore);
    assert.deepEqual((await settings()).pinnedTools, []);
  });

  await step('menu Lainnya memuat semua alat yang menerima PDF, yang disematkan paling atas', async () => {
    await page(`S.pins.toggle('protect')`);
    await read(doc);
    await page(`document.querySelector('#view-reader [title^="Lainnya"]').click()`);
    const groups = await page(`return [...document.querySelectorAll('.pop-menu .pop-group')].map((g) => [...g.children].map((n) => n.textContent))`);
    assert.deepEqual(groups[0], ['Disematkan', ...(await names('protect'))]);
    const every = await page(`return S.TOOLS.flatMap(([, list]) => list.map(([view, , name]) => [view, name]))`);
    const wanted = every.filter(([view]) => !['create', 'search'].includes(view)).map(([, name]) => name);
    assert.deepEqual(groups.flatMap(([, ...list]) => list).sort(), wanted.sort());
    await pick((await names('protect'))[0]);
    await holds('protect', doc);
    await page(`S.pins.toggle('protect')`);
  });

  await step('alat yang masih kosong langsung memakai dokumen yang sedang dibaca', async () => {
    await read(doc);
    await choose('compress');
    await holds('compress', doc);
    assert.equal(await offer('compress'), '');
    for (const view of ['merge', 'create', 'compare', 'search']) {
      await choose(view);
      await until(`document.querySelector('#view-${view}.active')`, view);
    }
    await sleep(200);
    assert.deepEqual(await page(`return [S.tools.merge.tool.files.items.length, S.tools.create.tool.files.items.length, S.tools.compare.tool.a.filePath || null]`), [0, 0, null], 'alat untuk banyak file tidak diisi sendiri');

    // File yang gagal dibuka tidak dianggap sedang dipegang.
    const broken = path.join(tmp, 'rusak.pdf');
    fs.writeFileSync(broken, 'bukan PDF');
    await page(`S.switchView('watermark'); await S.tools.watermark.tool.open(${q(broken)})`);
    assert.equal((await held('watermark'))[0], 'failed');
    await choose('watermark');
    await holds('watermark', doc);
  });

  await step('alat yang memegang file lain hanya menawarkan dokumen yang sedang dibaca', async () => {
    await read(other);
    await choose('compress');
    assert.equal(await offer('compress'), 'Pakai Surat Perjanjian Sewa.pdf yang sedang dibaca');
    assert.deepEqual(await held('compress'), ['ready', doc]);
    assert.ok(await page(`return [...document.querySelectorAll('#view-compress .tl-file button')].some((b) => /Ganti File/.test(b.title + b.textContent))`), 'Ganti File tetap satu klik');
    await page(`document.querySelector('#view-compress .tl-offer .tb').click()`);
    await choose('home');
    await choose('compress');
    assert.equal(await offer('compress'), '', 'tawaran yang ditolak tidak diulang');

    await choose('protect');
    await page(`document.querySelector('#view-protect .tl-offer .btn').click()`);
    await holds('protect', other);
    assert.equal(await offer('protect'), '');
    await choose('home');
    await choose('protect');
    assert.equal(await offer('protect'), '', 'file yang sama tidak ditawarkan');
  });

  await step('perubahan yang belum disimpan di pembaca ditanyakan sebelum alat memakainya', async () => {
    await read(other);
    await page(`await S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [0], delta: 90 })`);
    await choose('split');
    await until(`document.querySelector('.modal')?.textContent.includes('Simpan dulu?')`, 'pertanyaan');
    await click('Batal');
    await sleep(100);
    assert.deepEqual([await held('split'), await page(`return Boolean(document.querySelector('#view-reader.active'))`)], [['empty', null], true]);
    await choose('split');
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await click('Simpan');
    await holds('split', other);
    assert.equal(await page(`return S.tools.split.tool.doc.pages[0].rotation`), 90);
  });

  const rotate = `S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [0], delta: 90 })`;
  await step('klik ganda pada alat tidak menumpuk pertanyaannya, dan klik keduanya bukan jawaban', async () => {
    /** Satu klik tetikus lewat Chromium. `count` 2 = klik kedua dari klik ganda. */
    const click = async (node, count) => {
      const at = await page(`const n = ${node}; n.scrollIntoView({ block: 'center' }); const r = n.getBoundingClientRect(); const z = window.pdfApi.getUiScale(); return { x: Math.round((r.left + r.width / 2) * z), y: Math.round((r.top + r.height / 2) * z) }`);
      return () => ['mouseDown', 'mouseUp'].forEach((type) => win.webContents.sendInputEvent({ type, button: 'left', clickCount: count, ...at }));
    };
    const state = () => page(`return [document.querySelectorAll('.modal').length, S.reader.current().info.dirty]`);
    await read(other);
    const [first, second] = [await click(row('sign'), 1), await click(row('sign'), 2)];
    await page(`${rotate}; return null`); // perubahannya masih berjalan saat alatnya diklik
    first();
    second();
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await sleep(400);
    assert.deepEqual(await state(), [1, true], 'satu pertanyaan, dan tidak langsung tertutup');
    const save = `[...document.querySelectorAll('.modal .btn')].find((b) => b.textContent === 'Simpan')`;
    (await click(save, 2))();
    await sleep(400);
    assert.deepEqual(await state(), [1, true], 'klik kedua di atas tombol Simpan tidak menyimpan');
    (await click(save, 1))();
    await holds('sign', other);
    assert.deepEqual(await state(), [0, false]);
  });

  await step('file yang dipilih sendiri di sebuah alat juga ditanyakan bila perubahannya di pembaca belum disimpan', async () => {
    await read(other);
    await page(`await ${rotate}`);
    const asks = async (view, code) => {
      answers.open = [other];
      await page(`S.switchView(${q(view)}); await S.tools[${q(view)}].tool.clear?.(); ${code}; return null`);
      await until(`document.querySelector('.modal')?.textContent.includes('Simpan dulu?')`, `pertanyaan di ${view}`);
      await click('Batal');
      await sleep(150);
    };
    await asks('tidy-scan', `S.tools['tidy-scan'].tool.pick()`);
    assert.deepEqual(await held('tidy-scan'), ['empty', null]);
    for (const code of ['S.tools.batch.tool.pick()', 'S.tools.batch.tool.files.pickFolder()']) {
      if (/Folder/.test(code)) answers.open = [tmp];
      await asks('batch', code);
      assert.equal(await page(`return S.tools.batch.tool.files.items.some((i) => i.filePath === ${q(other)})`), false, code);
      await page(`S.tools.batch.tool.files.clear()`);
    }
    // Yang tidak diubah tidak ditanyakan, dan alatnya memakai isi yang baru saja disimpan.
    answers.open = [other];
    await page(`S.switchView('tidy-scan'); S.tools['tidy-scan'].tool.pick(); return null`);
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    const turned = await page(`return S.reader.current().info.pages[0].rotation`);
    await click('Simpan');
    await holds('tidy-scan', other);
    assert.equal(await page(`return S.tools['tidy-scan'].tool.doc.pages[0].rotation`), turned);
    answers.open = [other];
    await page(`await S.tools.batch.tool.pick()`);
    assert.deepEqual(await page(`return [Boolean(document.querySelector('.modal')), S.tools.batch.tool.files.items.length]`), [false, 1]);
    await page(`S.tools.batch.tool.files.clear()`);
  });

  await step('alat yang sedang bekerja atau punya pekerjaan sendiri dibuka tanpa pertanyaan', async () => {
    await read(other);
    await page(`await ${rotate}`);
    for (const state of ['busy', 'dirty']) {
      await page(`S.switchView('reader'); S.tools.sign.tool.${state} = true`);
      await choose('sign');
      await until(`document.querySelector('#view-sign.active') || document.querySelector('.modal')`, state);
      assert.equal(await page(`S.tools.sign.tool.${state} = false; return Boolean(document.querySelector('.modal'))`), false, state);
    }
    await page(`await S.reader.undo()`);
  });

  await step('dokumen lain untuk alat yang sedang bekerja: langsung diberi tahu, tidak diminta menyimpan dulu', async () => {
    await page(`S.switchView('protect'); await S.tools.protect.tool.open(${q(other)}, { force: true })`);
    await read(doc);
    await page(`await ${rotate}; S.tools.protect.tool.busy = true`);
    await choose('protect');
    assert.match(await offer('protect'), /Laporan Keuangan/);
    for (const ask of [`document.querySelector('#view-protect .tl-offer .btn').click()`, `S.switchView('reader'); S.openTool('protect')`]) {
      await page(`document.querySelector('#toast-container').replaceChildren(); ${ask}; return null`);
      await until(`document.querySelector('.modal') || /masih bekerja/.test(document.querySelector('#toast-container').textContent)`, 'jawaban');
      assert.deepEqual(await page(`return [Boolean(document.querySelector('.modal')), document.querySelector('.view-panel.active').id]`), [false, 'view-protect'], ask);
    }
    await page(`S.tools.protect.tool.busy = false`);
    assert.deepEqual(await held('protect'), ['ready', other]);
    await page(`S.switchView('reader'); await S.reader.undo()`);
  });

  await step('bilah pembaruan hanya berisi kalimat dan tombolnya', async () => {
    const show = async (status) => {
      win.webContents.send('updater:status', { currentVersion: '1.0.0', latestVersion: '9.9.9', message: '', ...status });
      await sleep(100);
      return page(`const bar = document.querySelector('#global-update-banner'); return bar.classList.contains('hidden') ? '' : [...bar.childNodes].filter((n) => n.nodeName !== 'svg').map((n) => n.textContent).join('|')`);
    };
    assert.equal(await show({ state: 'available' }), 'Versi 9.9.9 sudah tersedia.|Unduh|Nanti');
    assert.equal(await show({ state: 'downloading', percent: 40 }), 'Mengunduh versi 9.9.9: 40%|Nanti');
    assert.equal(await show({ state: 'downloaded' }), 'Versi 9.9.9 siap dipasang.|Pasang & Mulai Ulang|Nanti');
    // Tanpa pemeriksaan lebih dulu unduhannya langsung gagal, jadi uji ini tidak menyentuh internet.
    await show({ state: 'available' });
    await page(`document.querySelector('#toast-container').replaceChildren(); [...document.querySelectorAll('#global-update-banner .btn')].find((b) => b.textContent === 'Unduh').click()`);
    await until(`document.querySelector('#toast-container .toast')`, 'alasan unduhan gagal');
    assert.equal(await page(`return document.querySelector('#global-update-banner').classList.contains('hidden')`), true);
    assert.equal(await page(`return document.querySelector('#toast-container .toast').textContent.includes((await window.pdfApi.updaterGetState()).message)`), true);
    assert.equal(await show({ state: 'idle' }), '');
  });

  await step('menu aplikasi menyebut alat dengan nama yang sama, dan F1 memuat semua pintasannya', async () => {
    let sent = [];
    const nothing = () => {};
    const inside = (items) => items.flatMap((item) => (item.submenu ? inside(item.submenu) : item));
    const items = inside(buildMenuTemplate({ sendMenuAction: (...args) => (sent = args), showAbout: nothing, openLogFolder: nothing, copyDiagnostics: nothing })).filter((item) => item.click);
    const views = {};
    for (const item of items) {
      item.click();
      if (sent[0] === 'switch-view' && !['home', 'reader'].includes(sent[1])) views[sent[1]] = item.label;
    }
    const known = await page(`return Object.fromEntries(S.TOOLS.flatMap(([, list]) => list.map(([view, , name]) => [view, name])))`);
    assert.deepEqual(views, Object.fromEntries(Object.keys(views).map((view) => [view, known[view]])));

    menu('show-shortcuts');
    await until(`document.querySelector('.modal .keys')`, 'daftar pintasan');
    const listed = await page(`return [...document.querySelectorAll('.modal .keys kbd')].flatMap((k) => k.textContent.split(' / '))`);
    await click('Tutup');
    const keys = items.flatMap((item) => item.accelerator || []).map((key) => key.replace('CmdOrCtrl', 'Ctrl').replace('=', '+').replace(/^Ctrl\+(Home|End)$/, '$1'));
    assert.deepEqual(keys.filter((key) => !['F1', ...listed].includes(key)), []);
  });

  await step('kontras tinggi: yang aktif, terpilih, dan berjalan tetap terlihat', async () => {
    await read(doc);
    await until(`document.querySelectorAll('#view-reader .th').length > 1`, 'gambar kecil halaman');
    await page(`document.querySelectorAll('#view-reader .th')[1].classList.add('picked')`);
    await windows({ 'forced-colors': 'active', 'prefers-color-scheme': 'dark' });
    const same = await page(`
      const look = (node) => { const s = getComputedStyle(node); return [s.backgroundColor, s.outlineStyle, s.outlineColor, s.outlineWidth].join(' '); };
      const bar = S.ui.el('div.progress-track', {}, S.ui.el('div.progress-fill'));
      const color = S.ui.el('button.swatch', { style: { background: '#dc2626' } });
      document.body.append(bar, color);
      const root = document.querySelector('#view-reader');
      const pairs = {
        'alat di bilah kiri': [document.querySelector('.nav-item.active'), document.querySelector('.nav-item:not(.active)')],
        'tombol bilah alat': [root.querySelector('.tb.on'), root.querySelector('.tb:not(.on)')],
        'halaman terpilih': [root.querySelector('.th.picked .th-box'), root.querySelector('.th:not(.picked) .th-box')],
        'nomor halaman': [root.querySelector('.th.now .th-label'), root.querySelector('.th:not(.now) .th-label')],
        'kemajuan pekerjaan': [bar.firstChild, bar],
        'sisi yang dikerjakan': [root.querySelector('.rd-head-role.main'), root.querySelector('.rd-head-role:not(.main)')],
      };
      const same = Object.keys(pairs).filter((name) => look(pairs[name][0]) === look(pairs[name][1]));
      if (getComputedStyle(color).backgroundColor !== 'rgb(220, 38, 38)') same.push('contoh warna');
      bar.remove();
      color.remove();
      return same`);
    await windows({});
    assert.deepEqual(same, []);
  });

  await step('semua alat muat di jendela tersempit pada 150%', async () => {
    win.setSize(960, 660);
    await until(`innerWidth <= 640`, 'jendela tersempit');
    const views = await page(`return S.TOOLS.flatMap(([, list]) => list.map(([view]) => view))`);
    const bad = {};
    for (const view of ['home', 'reader', ...views, 'history']) {
      if (view === 'reader') await read(doc);
      await page(`S.switchView(${q(view)})`);
      const kind = await page(`return S.tools[${q(view)}]?.tool.kind || ''`);
      const tool = `S.tools[${q(view)}].tool`;
      if (kind === 'multi') {
        await page(`await ${tool}.take(${q(view === 'create' ? pictures : [doc, other])})`);
        assert.equal(await page(`return ${tool}.files.items.length`), 2, view);
        await until(`${tool}.files.items.every((i) => i.state !== 'reading')`, view);
        if (view === 'batch') await page(`${tool}.hook('prepare', ['watermark', 'header', 'compress', 'sign'])`); // langkahnya baru membawa isian dan tombol sesudah ditambahkan
      } else if (view === 'compare') await page(`await ${tool}.a.open(${q(doc)}); await ${tool}.b.open(${q(other)})`);
      else if (kind === 'single' && !['organize', 'review'].includes(view)) {
        await page(`await ${tool}.open(${q(doc)}, { force: true })`);
        await until(`${tool}.state === 'ready' && !${tool}.busy`, view);
      }
      const modes = await page(`return Object.keys(S.tools[${q(view)}]?.tool.config.modes || { '': 0 })`);
      for (const mode of modes) {
        if (mode) await page(`${tool}.setMode(${q(mode)})`);
        await sleep(150);
        const cut = await page(CUT_OFF);
        if (cut.length) bad[`${view} ${mode}`] = cut;
      }
    }
    assert.deepEqual(bad, {});
    // Tombol di baris yang sudah selesai tidak menyempitkan nama file dan hasilnya.
    const widths = await page(`
      S.switchView('batch');
      const { files } = S.tools.batch.tool;
      const width = () => files.items[0].node.querySelector('.fl-main').clientWidth;
      const before = width();
      files.setResult(files.items[0], { ok: true, text: 'Selesai: Laporan Keuangan 2026_hasil.pdf', outputPath: ${q(doc)} });
      return [before, width()]`);
    assert.equal(widths[1], widths[0], 'lebar nama file sebelum dan sesudah selesai');
  });

  await step('pembaca yang dibelah juga muat di sana, dengan bilah cari di sisi mana pun', async () => {
    await read(doc);
    await page(`S.reader.togglePanel(false)`);
    await sleep(100);
    menu('split-view');
    await until(`S.reader.side?.begun`, 'dua sisi');
    for (const side of ['.rd-pane:not(.rd-beside)', '.rd-beside']) {
      await page(`document.querySelector('${side} .dv:not([hidden])').focus()`);
      menu('find-text');
      await until(`document.activeElement.closest('${side} .rd-find')`, 'bilah cari');
      win.webContents.insertText('halaman');
      await until(`document.querySelector('.find-count').textContent === '1 / 4'`, 'jumlah temuan');
      if (process.env.UJI_GAMBAR) fs.writeFileSync(path.join(process.env.UJI_GAMBAR, `belah-${side.length}.png`), (await win.webContents.capturePage()).toPNG());
      assert.deepEqual(await page(CUT_OFF), [], side);
      const rows = await page(`const n = document.querySelector('.rd-find'); return [n.offsetHeight, n.querySelector('.find-count').scrollWidth - n.querySelector('.find-count').clientWidth]`);
      assert.ok(rows[0] < 80 && rows[1] <= 0, `tinggi bilah cari ${rows}`);
      await press('Escape');
    }
    menu('split-view');
    win.setSize(1320, 880);
    await page(`await window.pdfApi.setSettings({ uiScale: 1 })`);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
