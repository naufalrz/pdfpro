// Uji layar untuk menggabungkan file: kiriman dari klik kanan Windows, urutan file dan halaman yang diseret,
// serta bilah kiri dan dialog menu klik kanan. Tetikus digerakkan lewat Chromium, seperti tetikus pengguna.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start, ROOT } = require('./app');
const { makePdf, textsOf } = require('./files');
const signer = require(path.join(ROOT, 'src', 'main', 'pdf-digital-sign-engine.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-gabung-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;

async function run() {
  const one = await makePdf(at('Bab 1.pdf'), [1, 2, 3].map((i) => [`Satu ${i}`]));
  const two = await makePdf(at('Bab 2.pdf'), [1, 2].map((i) => [`Dua ${i}`]));
  const ten = await makePdf(at('Bab 10.pdf'), [['Sepuluh 1']]);
  const locked = await makePdf(at('Terkunci.pdf'), [['Rahasia 1']], null, 'encrypt=aes-256,user-password=buka,owner-password=buka');
  fs.writeFileSync(at('Foto.png'), electron.nativeImage.createFromBitmap(Buffer.alloc(40 * 20 * 4, 120), { width: 40, height: 20 }).toPNG());
  const { win, page, until, menu, type, press, step, finish, sleep, answers } = await start();
  const t = 'S.tools.merge.tool';

  const mouse = (kind, [x, y], extra = {}) => win.webContents.sendInputEvent({ type: kind, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, ...extra });
  const click = async (point, modifiers = []) => {
    mouse('mouseDown', point, { modifiers });
    mouse('mouseUp', point, { modifiers });
    await sleep(200);
  };
  const drag = async (from, to) => {
    mouse('mouseDown', from);
    for (let i = 1; i <= 8; i++) {
      await sleep(30);
      mouse('mouseMove', from.map((v, k) => v + ((to[k] - v) * i) / 8), { modifiers: ['leftButtonDown'] });
    }
    await sleep(80);
    mouse('mouseUp', to);
    await sleep(250);
  };
  /** Sentakan cepat: tombol dilepas sebelum layar sempat digambar di tempat tujuannya. */
  const flick = async (from, to) => {
    mouse('mouseDown', from);
    mouse('mouseMove', [from[0], from[1] + 9], { modifiers: ['leftButtonDown'] });
    await sleep(80);
    mouse('mouseMove', to, { modifiers: ['leftButtonDown'] });
    mouse('mouseUp', to);
    await sleep(250);
  };
  /** Titik di dalam elemen yang terlihat; x dan y berupa pecahan lebar dan tingginya. */
  const point = (selector, index = 0, x = 0.5, y = 0.5) =>
    page(`const r = [...document.querySelectorAll(${q(selector)})].filter((n) => n.offsetParent)[${index}].getBoundingClientRect(); return [r.x + r.width * ${x}, r.y + r.height * ${y}]`);
  const button = (text, within = 'body') => page(`const r = [...document.querySelectorAll(${q(`${within} button`)})].find((n) => n.offsetParent && n.textContent.trim() === ${q(text)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]`);
  const names = () => page(`return ${t}.files.items.map((i) => i.fileName.replace(/\\.\\w+$/, ''))`);
  const order = () => page(`return ${t}.board.order.map((b) => b.item.fileName.replace(/\\.\\w+$/, '') + (b.page === null ? '' : ':' + (b.page + 1)))`);
  const cell = (i, x = 0.5) => point('#view-merge .th', i, x);
  const row = (i, y = 0.5) => point('#view-merge .fl-row', i, 0.4, y);
  const ready = (count) => until(`document.querySelector('#view-merge.active') && ${t}.files.items.length === ${count} && ${t}.files.items.every((i) => i.state !== 'reading')`, `${count} file di daftar`);
  const dialogText = () => page(`return document.querySelector('.modal')?.innerText || ''`);
  const replace = (channel, fn) => {
    electron.ipcMain.removeHandler(channel);
    electron.ipcMain.handle(channel, fn);
  };
  /** Perlambat sebuah panggilan mesin, seperti file di jaringan atau halaman yang berat; hasilnya fungsi untuk mengembalikannya. */
  const slow = (channel, ms) => {
    const original = electron.ipcMain._invokeHandlers.get(channel);
    replace(channel, async (...args) => {
      await sleep(ms);
      return original(...args);
    });
    return () => replace(channel, original);
  };
  const fresh = async (files) => {
    await page(`${t}.hideResult(); ${t}.files.clear(); await ${t}.take(${q(files)})`);
    await until(`${t}.files.items.length === ${files.length} && ${t}.files.items.every((i) => i.state !== 'reading')`, 'daftar baru');
  };
  const pictures = (count) => until(`document.querySelectorAll('#view-merge .th-box canvas, #view-merge .th-box img').length === ${count}`, `${count} gambar halaman`);
  /** Sama seperti yang dikirim program kecil menu Windows. */
  const fromExplorer = (files) => {
    const list = path.join(os.tmpdir(), `pdfpro-gabung-${crypto.randomBytes(16).toString('hex')}.txt`);
    fs.writeFileSync(list, files.join('\r\n'));
    electron.app.emit('second-instance', {}, ['PDF Studio Pro.exe', `--gabungkan=${list}`], tmp);
    return list;
  };

  await step('klik kanan di Windows membuka daftar gabungan yang sudah urut', async () => {
    await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
    const list = fromExplorer([two, ten, one]);
    await ready(3);
    assert.deepEqual(await names(), ['Bab 1', 'Bab 2', 'Bab 10']);
    assert.ok(!fs.existsSync(list), 'daftar sementara belum dihapus');
  });

  await step('baris file diseret ke urutan yang diinginkan', async () => {
    await drag(await row(2), await row(0, 0.1));
    assert.deepEqual(await names(), ['Bab 10', 'Bab 1', 'Bab 2']);
    await drag(await row(0), await row(1, 0.9));
    assert.deepEqual(await names(), ['Bab 1', 'Bab 10', 'Bab 2']);
    await flick(await row(2), await row(0, 0.1));
    assert.deepEqual(await names(), ['Bab 2', 'Bab 1', 'Bab 10'], 'seretan yang cepat');
    await flick(await row(0), await row(2, 0.9));
    assert.deepEqual(await names(), ['Bab 1', 'Bab 10', 'Bab 2'], 'seretan yang cepat');
  });

  await step('kiriman berikutnya menanyakan daftar yang belum digabung', async () => {
    fromExplorer([at('Foto.png'), one]);
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await click(await button('Tambahkan', '.modal'));
    await ready(5);
    assert.deepEqual(await names(), ['Bab 1', 'Bab 10', 'Bab 2', 'Bab 1', 'Foto']);
    fromExplorer([two, one]);
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await click(await button('Daftar Baru', '.modal'));
    await ready(2);
    assert.deepEqual(await names(), ['Bab 1', 'Bab 2']);
  });

  await step('halaman antarfile diselang-seling, dikeluarkan, dan diurungkan', async () => {
    await click(await button('Per Halaman', '#view-merge'));
    await until(`document.querySelectorAll('#view-merge .th-box canvas').length === 5`, 'gambar halaman');
    await drag(await cell(3), await cell(1, 0.05));
    assert.deepEqual(await order(), ['Bab 1:1', 'Bab 2:1', 'Bab 1:2', 'Bab 1:3', 'Bab 2:2']);
    await click(await cell(2));
    await click(await cell(4), ['control']);
    await press('Delete');
    assert.deepEqual(await order(), ['Bab 1:1', 'Bab 2:1', 'Bab 1:3']);
    menu('undo');
    await until(`${t}.board.order.length === 5`, 'urungkan');
    menu('redo');
    await until(`${t}.board.order.length === 3`, 'ulangi');
    await flick(await cell(2), await cell(0, 0.05));
    assert.deepEqual(await order(), ['Bab 1:3', 'Bab 1:1', 'Bab 2:1'], 'seretan yang cepat');
    menu('undo');
    await until(`${t}.board.order[0].page === 0`, 'urungkan seretan');
  });

  await step('gambar dan PDF terkunci ikut di susunan halaman', async () => {
    await page(`await ${t}.take([${q(at('Foto.png'))}, ${q(locked)}])`);
    await until(`document.querySelector('#view-merge .mg-note.locked')`, 'catatan file terkunci');
    await until(`${t}.board.order.length === 4 && !${t}.board.loading`, 'foto di susunan');
    assert.deepEqual(await order(), ['Bab 1:1', 'Bab 2:1', 'Bab 1:3', 'Foto']);
    await click(await button('Isi Password', '#view-merge'));
    await until(`document.activeElement?.type === 'password'`, 'kolom password');
    await type('buka');
    await click(await button('Buka', '.modal'));
    await until(`${t}.board.order.length === 5 && !${t}.board.loading`, 'halaman file terkunci');
    await drag(await cell(4), await cell(0, 0.05));
    assert.deepEqual(await order(), ['Terkunci:1', 'Bab 1:1', 'Bab 2:1', 'Bab 1:3', 'Foto']);
  });

  await step('hasilnya mengikuti susunan halaman', async () => {
    answers.save.push(at('hasil.pdf'));
    await click(await button('Gabungkan', '#view-merge'));
    await until(`${t}.merged && !${t}.busy`, 'penggabungan');
    assert.deepEqual(await textsOf(at('hasil.pdf')), ['Rahasia 1', 'Satu 1', 'Dua 1', 'Satu 3', '']);
  });

  await step('kembali ke susunan per file bertanya dulu bila halamannya berselang-seling', async () => {
    await click(await button('Per File', '#view-merge'));
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    assert.match(await dialogText(), /berselang-seling/);
    await press('Escape');
    assert.equal(await page(`return ${t}.board.on`), true);
    await click(await button('Per File', '#view-merge'));
    await click(await button('Rapikan per File', '.modal'));
    await until(`!${t}.board.on`, 'daftar file');
    assert.deepEqual(await names(), ['Terkunci', 'Bab 1', 'Bab 2', 'Foto']);
    assert.deepEqual(await page(`return ${t}.files.items.map((i) => i.range || '')`), ['', '1, 3', '1', '']);
  });

  await step('kiriman setelah selesai digabung memulai daftar baru tanpa bertanya', async () => {
    await page(`${t}.merged = true`);
    fromExplorer([one, two]);
    await ready(2);
    assert.equal(await dialogText(), '');
  });

  await step('kiriman selagi menggabung masuk setelah selesai, dan hasil yang tadi tetap terbaca', async () => {
    const many = await makePdf(at('Tebal.pdf'), Array.from({ length: 900 }, (_, i) => [`Tebal ${i + 1}`]));
    await page(`await ${t}.take([${q(many)}, ${q(locked)}])`);
    await until(`${t}.files.items.at(-1).state === 'locked'`, 'file terkunci dikenali');
    await page(`const i = ${t}.files.items.at(-1); i.password = 'buka'; ${t}.files.check(i)`);
    await until(`${t}.files.items.length === 4 && ${t}.files.items.every((i) => i.state === 'ok')`, 'file siap');
    answers.save.push(at('hasil-2.pdf'));
    page(`await ${t}.execute()`).catch(() => {});
    await until(`${t}.busy`, 'penggabungan berjalan');
    fromExplorer([one, two]);
    await until(`!${t}.busy && ${t}.files.items.length === 2`, 'daftar baru');
    await sleep(400);
    assert.match(await page(`const r = document.querySelector('#view-merge .tl-result'); return r.hidden ? '' : r.innerText`), /hasil-2\.pdf[\s\S]*tidak diproteksi/);
  });

  await step('gambar halaman tetap dimuat walau tampilan atau alatnya ditinggalkan selagi dimuat', async () => {
    await fresh([one, two, ten]);
    const restore = slow('session:thumbnails', 350);
    try {
      await click(await button('Per Halaman', '#view-merge'));
      await sleep(250);
      await click(await button('Per File', '#view-merge'));
      await sleep(600); // gambar yang tadi diminta datang selagi susunannya sudah kosong
      await click(await button('Per Halaman', '#view-merge'));
      await pictures(6);
      await page(`${t}.board.grid.cache.clear(); ${t}.board.grid.rebuild()`);
      await sleep(150);
      await page(`S.switchView('home')`);
      await sleep(600);
      await page(`S.switchView('merge')`);
      await pictures(6);
      assert.equal(await page(`return document.querySelectorAll('#view-merge .th-bad').length`), 0);
    } finally {
      restore();
    }
  });

  await step('berpindah tampilan selagi file lambat dibuka tidak menggandakan halaman', async () => {
    await fresh([one, two]);
    const restore = slow('session:open', 900);
    try {
      for (const name of ['Per Halaman', 'Per File', 'Per Halaman']) await click(await button(name, '#view-merge'));
      await until(`${t}.board.order.length && !${t}.board.loading`, 'halaman siap');
      assert.deepEqual(await order(), ['Bab 1:1', 'Bab 1:2', 'Bab 1:3', 'Bab 2:1', 'Bab 2:2']);
    } finally {
      restore();
    }
  });

  await step('Urungkan tidak membuang file yang ditambahkan sesudahnya', async () => {
    await pictures(5);
    await drag(await cell(4), await cell(0, 0.05));
    await page(`await ${t}.take([${q(locked)}])`);
    await until(`document.querySelector('#view-merge .mg-note.locked')`, 'catatan file terkunci');
    menu('undo');
    await until(`${t}.board.order[0].item.fileName === 'Bab 1.pdf'`, 'urungkan');
    assert.deepEqual(await names(), ['Bab 1', 'Bab 2', 'Terkunci']);
    const restore = slow('session:open', 500);
    try {
      menu('redo');
      await page(`${t}.files.remove(${t}.files.items.at(-1)); await ${t}.take([${q(ten)}])`);
      menu('undo');
      menu('redo');
      await until(`${t}.board.order.length === 6 && !${t}.board.loading`, 'halaman file baru');
      assert.deepEqual(await names(), ['Bab 1', 'Bab 2', 'Bab 10']);
    } finally {
      restore();
    }
  });

  await step('gambar yang tergusur dari simpanan tampil lagi, dan file bisa dijatuhkan di antara halaman dari arah mana pun', async () => {
    await page(`await ${t}.take([${q(at('Foto.png'))}])`);
    await until(`${t}.board.order.length === 7 && !${t}.board.loading`, 'halaman gambar');
    await pictures(7);
    await page(`const { grid } = ${t}.board; grid.cache.delete(6); grid.rebuild()`);
    await pictures(7);
    assert.equal(await page(`return document.querySelectorAll('#view-merge .th-bad').length`), 0);
    const [x, y] = await cell(1);
    const reached = await page(`const { panel } = ${t}; panel.classList.add('dropping'); const hit = document.elementFromPoint(${x}, ${y}); hit.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })); return [Boolean(hit.closest('.th-list')), panel.classList.contains('dropping')]`);
    assert.deepEqual(reached, [true, false]);
  });

  await step('jawaban "Rapikan per File" yang terlambat tidak mengembalikan file lama ke daftar baru', async () => {
    await drag(await cell(4), await cell(2, 0.05));
    await click(await button('Per File', '#view-merge'));
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    fromExplorer([two, ten]);
    await until(`document.querySelectorAll('.modal').length === 2`, 'pertanyaan kedua');
    await click(await button('Daftar Baru', '.modal'));
    await ready(2);
    await click(await button('Rapikan per File', '.modal'));
    assert.deepEqual(await names(), ['Bab 2', 'Bab 10']);
  });

  await step('yang diubah selagi menggabung tidak dibuang tanpa bertanya', async () => {
    await fresh([one, two]);
    const restore = slow('pro:merge', 700);
    try {
      answers.save.push(at('hasil-3.pdf'));
      await click(await button('Gabungkan', '#view-merge'));
      await until(`${t}.busy`, 'penggabungan berjalan');
      await drag(await row(1), await row(0, 0.1));
      await until(`!${t}.busy`, 'penggabungan selesai');
    } finally {
      restore();
    }
    fromExplorer([ten]);
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await click(await button('Batal', '.modal'));
    assert.deepEqual(await names(), ['Bab 2', 'Bab 1']);
  });

  await step('file bertanda tangan ditandai di daftar, dan penggabungannya baru jalan setelah disetujui', async () => {
    const id = { certPath: at('andi.p12'), certPassword: 'uji12345' };
    assert.equal((await signer.generateSelfSignedP12({ commonName: 'Andi Wijaya', password: id.certPassword, outputPath: id.certPath })).ok, true);
    const signed = at('Kontrak ttd.pdf');
    assert.equal((await signer.signPdfWithCertificate({ filePath: two, ...id, outputPath: signed })).ok, true);
    const original = fs.readFileSync(signed);
    const marks = () => page(`return [...document.querySelectorAll('#view-merge .fl-row')].map((n) => /Bertanda tangan digital/.test(n.querySelector('.fl-info').textContent))`);
    await page(`${t}.board.on && ${t}.board.reset()`);
    await fresh([one, signed]);
    assert.deepEqual(await marks(), [false, true]);
    // Pertanyaannya sama di susunan per file dan per halaman. "Kembali" tidak membuat file dan tidak menanyakan tempat menyimpan.
    for (const arrange of ['Per File', 'Per Halaman']) {
      if (arrange === 'Per Halaman') {
        await click(await button(arrange, '#view-merge'));
        await until(`${t}.board.order.length === 5 && !${t}.board.loading`, 'halaman siap');
      }
      const out = at(`hasil ${arrange}.pdf`);
      answers.save.push(out);
      await click(await button('Gabungkan', '#view-merge'));
      await until(`document.querySelector('.modal')`, `pertanyaan (${arrange})`);
      const text = await dialogText();
      for (const part of [/Kontrak ttd\.pdf/, /tidak berlaku lagi/, /e-Meterai, BSrE/, /File aslinya tidak diubah/]) assert.match(text, part);
      assert.doesNotMatch(text, /Bab 1\.pdf/);
      await click(await button('Kembali', '.modal'));
      await until(`!${t}.busy`, 'kembali ke daftar');
      assert.deepEqual([answers.save.length, fs.existsSync(out), await names()], [1, false, ['Bab 1', 'Kontrak ttd']]);
      await click(await button('Gabungkan', '#view-merge'));
      await until(`document.querySelector('.modal')`, `pertanyaan lagi (${arrange})`);
      await click(await button('Tetap Gabungkan', '.modal'));
      await until(`${t}.merged && !${t}.busy`, 'penggabungan');
      assert.equal((await textsOf(out)).length, 5);
      assert.match(await page(`return document.querySelector('#view-merge .tl-result').innerText`), /tidak berlaku lagi di file gabungan/);
    }
    // Nama file aslinya sendiri dipilih sebagai tempat menyimpan: ditolak, juga bila huruf besar-kecilnya berbeda.
    answers.save.push(signed.toUpperCase());
    await click(await button('Gabungkan', '#view-merge'));
    await until(`document.querySelector('.modal')`, 'pertanyaan (nama file asli)');
    await click(await button('Tetap Gabungkan', '.modal'));
    await until(`!${t}.busy && /"Kontrak ttd\\.pdf" adalah file asli yang bertanda tangan digital, jadi tidak ditimpa/.test(document.querySelector('#view-merge .tl-result').innerText)`, 'penolakan');
    assert.ok(original.equals(fs.readFileSync(signed)), 'file aslinya berubah');
    await page(`${t}.board.reset()`);
    await fresh([one, ten]);
    answers.save.push(at('tanpa ttd.pdf'));
    await click(await button('Gabungkan', '#view-merge'));
    await until(`${t}.merged && !${t}.busy`, 'digabung tanpa pertanyaan');
  });

  await step('foto diseret lewat gambarnya, di daftar file dan di susunan halaman', async () => {
    // Gambar bawaannya bisa diseret Windows sendiri, dan itu menggagalkan seretan aplikasi. Di sini seretan Windows dicatat lalu dibatalkan.
    await page(`window.seretanWindows = []; window.addEventListener('dragstart', (e) => { window.seretanWindows.push(e.target.nodeName); e.preventDefault(); }, true)`);
    const native = () => page('return window.seretanWindows');
    await fresh([one, two, at('Foto.png')]);
    await until(`document.querySelector('#view-merge .fl-row img.fl-thumb, #view-merge .fl-row .fl-thumb img')?.naturalWidth`, 'gambar kecil foto');
    await drag(await point('#view-merge .fl-row img'), await row(0, 0.1));
    assert.deepEqual(await native(), []);
    assert.deepEqual(await names(), ['Foto', 'Bab 1', 'Bab 2']);
    await click(await button('Per Halaman', '#view-merge'));
    await until(`${t}.board.order.length === 6 && !${t}.board.loading`, 'halaman siap');
    await pictures(6);
    await drag(await point('#view-merge .th-box img'), await cell(2, 0.95));
    assert.deepEqual(await native(), []);
    assert.deepEqual(await order(), ['Bab 1:1', 'Bab 1:2', 'Foto', 'Bab 1:3', 'Bab 2:1', 'Bab 2:2']);
  });

  await step('file yang belum terbuka karena memori penuh bisa diperiksa lagi dari susunan halaman', async () => {
    await fresh([one]);
    await click(await button('Per Halaman', '#view-merge'));
    await until(`${t}.board.order.length === 3 && !${t}.board.loading`, 'halaman siap');
    for (const channel of ['pdf:probe', 'session:open']) {
      const original = electron.ipcMain._invokeHandlers.get(channel);
      replace(channel, () => ({ ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain yang terbuka, lalu coba lagi.' }));
      try {
        await page(`await ${t}.take([${q(two)}])`);
        await until(`/Bab 2\\.pdf: Memori tidak cukup/.test(document.querySelector('#view-merge .mg-note.error')?.textContent)`, `catatan memori penuh (${channel})`);
        assert.match(await page(`return ${t}.files.problem()`), /belum bisa diperiksa karena memori tidak cukup/);
      } finally {
        replace(channel, original);
      }
      await click(await button('Periksa Lagi', '#view-merge'));
      await until(`${t}.board.order.length === 5 && !${t}.board.loading`, `halamannya masuk susunan (${channel})`, 5000);
      assert.equal(await page(`return ${t}.files.problem()`), '');
      await page(`${t}.files.remove(${t}.files.items[1])`);
    }
  });

  await step('bilah kiri menciut hanya selagi ada PDF di pembaca', async () => {
    const slim = () => page(`return document.querySelector('.app-shell').classList.contains('nav-slim')`);
    await page(`S.switchView('reader')`);
    assert.equal(await slim(), false, 'pembaca kosong');
    await page(`await S.reader.open(${q(one)})`);
    assert.equal(await slim(), true, 'PDF terbuka');
    await page(`S.switchView('home')`);
    assert.equal(await slim(), false, 'beranda');
    await page(`S.switchView('reader')`);
    await page(`await S.reader.close(S.reader.active)`);
    assert.equal(await slim(), false, 'PDF ditutup');
  });

  await step('kiriman selagi presentasi menutup presentasinya, jadi pertanyaannya terlihat', async () => {
    replace('app:set-fullscreen', () => {}); // jendela uji tidak boleh pindah ke layar
    await fresh([two]);
    await page(`S.switchView('reader'); await S.reader.open(${q(one)})`);
    menu('presentation');
    await until(`document.querySelector('.present-count')?.textContent === '1 / 3'`, 'presentasi');
    await press('End');
    fromExplorer([ten]);
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    const [x, y] = await button('Tambahkan', '.modal');
    assert.equal(await page(`return document.elementFromPoint(${x}, ${y}).closest('button')?.textContent.trim()`), 'Tambahkan');
    await click([x, y]);
    await ready(2);
    await page(`S.switchView('reader')`);
    await until(`S.reader.current().view.current === 2`, 'halaman terakhir presentasi');
    await page(`await S.reader.close(S.reader.active)`);
  });

  await step('menu klik kanan dinyalakan dari Beranda: ditolak lalu diizinkan', async () => {
    const status = { installed: true, supported: true, enabled: false, inSubmenu: false };
    let opened = 0;
    const results = [{ ok: false, error: 'Izin administrator tidak diberikan, jadi belum ada yang diubah.' }, { ok: true }];
    replace('os:shell-menu-status', () => status);
    replace('os:shell-menu-set', (_event, on) => {
      const res = results.shift();
      if (res.ok) Object.assign(status, { enabled: on, inSubmenu: on });
      return res;
    });
    replace('os:open-menu-settings', () => opened++);
    const card = () => page(`const c = document.querySelector('.home-default'); return c.hidden ? '' : c.innerText`);
    await page(`S.switchView('home'); await S.syncHomeCard(); window.tombolSaran = document.querySelector('.home-default button'); window.dispatchEvent(new Event('focus'))`);
    await sleep(300);
    assert.equal(await page(`return window.tombolSaran.isConnected`), true, 'tombolnya tetap sama saat jendela kembali dipakai');
    await click(await button('Tampilkan', '.home-default'));
    await until(`document.querySelector('.modal')`, 'dialog');
    await click(await button('Tampilkan di Menu Utama', '.modal'));
    assert.match(await dialogText(), /Izin administrator tidak diberikan/);
    await click(await button('Tampilkan di Menu Utama', '.modal'));
    await until(`/App extensions/.test(document.querySelector('.modal')?.innerText)`, 'langkah berikutnya');
    assert.match(await card(), /klik kanan/);
    await click(await button('Buka Pengaturan Windows', '.modal'));
    assert.equal(opened, 1);
    status.inSubmenu = false; // pengguna menyalakannya di Pengaturan, lalu kembali ke aplikasi
    await page(`window.dispatchEvent(new Event('focus'))`);
    await until(`!/klik kanan/.test(document.querySelector('.home-default:not([hidden])')?.innerText || '')`, 'saran hilang');
    menu('shell-menu');
    await until(`document.querySelector('.modal')`, 'dialog');
    assert.match(await dialogText(), /sudah tampil di menu utama/);
    await press('Escape');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
