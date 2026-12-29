// Log dan menu Bantuan: galat di jendela, proses utama, dan mesin sampai ke berkas log, dan info diagnostik bisa disalin.
const assert = require('node:assert/strict');
const electron = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, ROOT } = require('./app');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-log-'));
  const { page, until, step, finish, sleep, answers, asked, opened, clipboard, problems, win } = await start();
  const dir = path.join(electron.app.getPath('userData'), 'logs');
  const readLog = async () => {
    await sleep(700); // penulisannya sengaja ditunda dan digabung
    return fs.readFileSync(path.join(dir, 'aplikasi.log'), 'utf8');
  };
  /** Galat yang sengaja dipancing juga muncul di konsol; yang itu bukan kegagalan uji. */
  const expected = async (task) => {
    const before = problems.length;
    await task();
    await sleep(100);
    return problems.splice(before);
  };
  const help = (label) => electron.Menu.getApplicationMenu().items.at(-1).submenu.items.find((item) => item.label === label).click();
  const until2 = async (done, what) => {
    for (const end = Date.now() + 5000; !done(); await sleep(50)) if (Date.now() > end) throw new Error(`Terlalu lama menunggu: ${what}`);
  };

  await step('Setiap kali dibuka, versi aplikasi dan Windows dicatat', async () => {
    const { version } = require(path.join(ROOT, 'package.json'));
    assert.match(await readLog(), new RegExp(`INFO  Mulai: PDF Studio Pro ${version.replace(/\./g, '\\.')} .*Electron ${process.versions.electron}, .*Windows`));
  });

  await step('Galat di jendela dicatat beserta letaknya, tanpa nama file yang disebutnya', async () => {
    const seen = await expected(() =>
      page(`
        setTimeout(() => { null.width; });
        Promise.reject(new Error('gagal membuka "Rahasia Gaji.pdf" di C:\\\\Users\\\\Budi\\\\Rahasia Gaji.pdf'));
        S.logError(new TypeError('tombol tidak ada'), 'alat uji');
      `)
    );
    assert.ok(seen.length >= 2, 'galatnya tetap terlihat di konsol');
    const log = await readLog();
    assert.match(log, /GALAT \[jendela\] TypeError: Cannot read properties of null \(reading \.width\)/);
    assert.match(log, /GALAT \[jendela\] Error: gagal membuka …/);
    assert.match(log, /GALAT \[alat uji\] TypeError: tombol tidak ada/);
    assert.doesNotMatch(log, /Rahasia|Gaji|Budi/);
  });

  await step('Galat di balik panggilan dari jendela dan pekerjaan mesin yang gagal dicatat', async () => {
    const broken = path.join(tmp, 'Rahasia Gaji.pdf');
    fs.writeFileSync(broken, '%PDF-1.7 rusak, tanpa obj');
    await expected(() => page(`await window.pdfApi.copyImage({ width: 'x', height: 2, data: null }).catch(() => {}); return null`));
    const res = await page(`return window.pdfApi.compressPdf({ filePath: ${JSON.stringify(broken)}, level: 'balanced' })`);
    assert.equal(res.ok, false);
    const log = await readLog();
    assert.match(log, /GALAT \[clipboard:write-image\] TypeError/);
    assert.match(log, /GALAT \[job\] \[pdf-core\] Error: truncated object\n {4}at .*mupdf/);
    assert.match(log, /INFO  Pekerjaan gagal: compressPdf \(INVALID\)/);
    assert.doesNotMatch(log, /Rahasia|Gaji/);
  });

  await step('Galat yang tidak tertangani di proses utama dicatat, dan pengguna diberi tahu sekali saja', async () => {
    asked.length = 0;
    await expected(async () => {
      setTimeout(() => { throw new Error('lepas satu'); });
      setTimeout(() => { throw new Error('lepas dua'); }, 20);
      Promise.reject(new Error('janji gagal'));
      await sleep(150);
    });
    const log = await readLog();
    assert.match(log, /GALAT \[proses utama\] Error: lepas satu\n {4}at .*logs\.js/);
    assert.match(log, /GALAT \[proses utama\] Error: lepas dua/);
    assert.match(log, /GALAT \[proses utama, janji gagal\] Error: janji gagal/);
    assert.equal(asked.length, 1);
    assert.match(asked[0].detail, /Simpan pekerjaan Anda/);
  });

  await step('Bantuan > Salin Info Diagnostik: versi, memori, dan galat terakhir, dengan penjelasan bahwa tidak ada yang dikirim', async () => {
    asked.length = 0;
    help('Salin Info Diagnostik');
    await until2(() => asked.length, 'kotak pesan');
    assert.match(asked[0].detail, /Tidak ada yang dikirim otomatis/);
    const text = await clipboard.items[0].getType('text/plain').then((blob) => blob.text?.() ?? String(blob));
    assert.match(text, /^PDF Studio Pro \d+\.\d+\.\d+ .*Electron .*Windows .*memori \d+\.\d GB/);
    assert.match(text, /Memori kosong .*layar \d+x\d+/);
    assert.match(text, /Galat terakhir \(\d+\):[^]*lepas dua/);
    assert.doesNotMatch(text, new RegExp(`Rahasia|Gaji|${os.hostname()}`, 'i'));
    opened.length = 0;
    answers.message.push(1);
    help('Salin Info Diagnostik');
    await until2(() => opened.length, 'folder log');
    assert.deepEqual(opened, [dir]);
    const { writeText } = clipboard;
    clipboard.writeText = async () => {
      throw new Error('papan klip dikunci');
    };
    asked.length = 0;
    help('Salin Info Diagnostik');
    await until2(() => asked.length, 'penjelasan gagal menyalin');
    clipboard.writeText = writeText;
    assert.match(asked[0].message, /tidak bisa disalin/);
    assert.match(await readLog(), /GALAT \[info diagnostik\] Error: papan klip dikunci/);
  });

  await step('Bantuan > Buka Folder Log tetap bisa walau foldernya baru saja dihapus', async () => {
    opened.length = 0;
    fs.rmSync(dir, { recursive: true });
    help('Buka Folder Log');
    await until2(() => opened.length, 'folder log');
    assert.deepEqual(opened, [dir]);
    assert.ok(fs.statSync(dir).isDirectory());
  });

  await step('Jendela yang berhenti bekerja dicatat dengan alasannya, lalu dimuat ulang tanpa mengenai pekerjaan yang masih berjalan', async () => {
    const newJob = () => page(`await window.pdfApi.verifyPdf('tidak ada.pdf'); return window.pdfApi.lastJobId()`);
    const before = await newJob();
    const count = Number(before.match(/\d+$/)[0]);
    await expected(async () => {
      const ready = new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
      win.webContents.forcefullyCrashRenderer();
      await ready;
    });
    await until('window.pdfStudio?.run');
    assert.match(await readLog(), /GALAT \[jendela\] berhenti: (killed|crashed|abnormal-exit), kode -?\d+/);
    for (let i = 1; i < count; i++) await newJob();
    assert.notEqual(await newJob(), before, 'Batal untuk pekerjaan baru ikut menghentikan proses massal dari sebelum jendelanya berhenti');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
