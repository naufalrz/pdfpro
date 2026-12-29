// Menu klik kanan Windows: daftar file dari Explorer, antreannya, dan pendaftaran di menu utama Windows 11.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const JSZip = require('jszip');
const { pdfPathsFrom, combinePathsFrom, createInbox } = require('../src/main/launch-files');
const { createShellMenu, enableScript, disableScript, inSubmenu, PACKAGE_FAMILY, TYPES, THUMBPRINT } = require('../src/main/shell-menu');
const buildHelper = require('../build/menu/build.js');

const ROOT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-menu-'));
const at = (name) => path.join(dir, name);
const write = (name, content = 'x') => {
  fs.writeFileSync(at(name), content);
  return at(name);
};

let passed = 0;
let total = 0;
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

const list = (lines, name = `pdfpro-gabung-${crypto.randomBytes(16).toString('hex')}.txt`, folder = os.tmpdir()) => {
  const file = path.join(folder, name);
  fs.writeFileSync(file, lines.join('\r\n'));
  return file;
};

(async () => {
  await test('daftar dari klik kanan: urut menurut angka di namanya, tanpa yang hilang atau dobel, lalu daftarnya dihapus', () => {
    const files = ['Bab 10.pdf', 'Bab 2.pdf', 'foto é 中.png', 'Bab 1.docx'].map((name) => write(name));
    const file = list([...files, files[1].toUpperCase(), at('tidak ada.pdf'), dir]);
    assert.deepEqual(combinePathsFrom(['app.exe', `--gabungkan=${file}`]).map((p) => path.basename(p).toLowerCase()), ['bab 1.docx', 'bab 2.pdf', 'bab 10.pdf', 'foto é 中.png']);
    assert.ok(!fs.existsSync(file));
    assert.deepEqual(combinePathsFrom(['app.exe', `--gabungkan=${file}`]), []);
    assert.deepEqual(combinePathsFrom(['app.exe', write('biasa.pdf')]), []);
  });

  await test('daftar tetap dihapus bila Windows menulis folder sementara dengan nama pendek', () => {
    const before = process.env.TEMP;
    const long = path.join(dir, 'Folder Sementara Panjang');
    fs.mkdirSync(long);
    const short = process.platform === 'win32' ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long}').ShortPath`], { encoding: 'utf8', windowsHide: true }).trim() : long;
    process.env.TEMP = short;
    try {
      const file = list([write('d.pdf')], undefined, long);
      assert.equal(combinePathsFrom([`--gabungkan=${file}`]).length, 1);
      assert.ok(!fs.existsSync(file), `${file} di ${short}`);
    } finally {
      process.env.TEMP = before;
    }
  });

  await test('daftar yang tidak bisa dihapus karena dipegang program lain tetap terbaca', () => {
    const { rmSync } = fs;
    const file = list([write('e.pdf')]);
    fs.rmSync = () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    try {
      assert.deepEqual(combinePathsFrom([`--gabungkan=${file}`]), [at('e.pdf')]);
    } finally {
      fs.rmSync = rmSync;
      fs.rmSync(file, { force: true });
    }
  });

  await test('hanya daftar buatan menu di folder sementara yang dihapus', () => {
    const pdf = write('a.pdf');
    for (const file of [list([pdf], 'catatan.txt', dir), list([pdf], undefined, dir)]) {
      assert.deepEqual(combinePathsFrom([`--gabungkan=${file}`]), [pdf]);
      assert.ok(fs.existsSync(file), file);
    }
  });

  await test('klik dua kali tetap membuka PDF saja, dan daftar gabungan tidak dianggap PDF', () => {
    const pdf = write('b.pdf');
    assert.deepEqual(pdfPathsFrom(['app.exe', '--gabungkan=C:\\x.pdf', '"b.pdf"', at('tidak ada.pdf'), write('c.txt')], dir), [pdf]);
  });

  await test('file yang datang selagi jendela dimuat tidak ada yang hilang', () => {
    const sent = [];
    const inbox = createInbox((channel, value) => sent.push([channel, value]));
    inbox.receive({ open: ['a'] });
    inbox.receive({ open: ['b'], combine: ['c', 'd'] });
    assert.deepEqual(sent, []);
    assert.deepEqual(inbox.take(), { open: ['a', 'b'], combine: ['c', 'd'] });
    inbox.receive({ open: ['e', 'f'] });
    inbox.receive({ combine: ['g'] });
    assert.deepEqual(sent, [['app:open-pdf-file', 'e'], ['app:open-pdf-file', 'f'], ['app:combine-files', ['g']]]);
    inbox.pause();
    inbox.receive({ open: ['h'] });
    assert.equal(sent.length, 3);
    assert.deepEqual(inbox.take(), { open: ['h'], combine: [] });
  });

  const folder = path.join(dir, "Program's", 'menu');
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ['pdf-studio-menu.exe', 'PdfStudioMenu.msix', 'PdfStudioMenu.cer']) fs.writeFileSync(path.join(folder, name), 'x');
  /** Menu dengan Windows palsu: `codes` = kode keluar PowerShell berikutnya. */
  const fakeMenu = ({ codes = [], registered = false, inSubmenu = false, saved = {}, ...options } = {}) => {
    const scripts = [];
    const data = { ...saved };
    const menu = createShellMenu({
      folder,
      isPackaged: true,
      build: 26300,
      settings: { get: () => data, set: (patch) => Object.assign(data, patch) },
      inspect: async () => ({ registered, inSubmenu }),
      run: async (script) => {
        scripts.push(script);
        return { code: codes.shift() || 0, detail: '' };
      },
      ...options,
    });
    return { menu, scripts, data };
  };

  await test('menu utama hanya ditawarkan di Windows 11 pada aplikasi terpasang', async () => {
    assert.deepEqual(await fakeMenu().menu.status(), { installed: true, supported: true, enabled: false, inSubmenu: false });
    assert.deepEqual(await fakeMenu({ registered: true }).menu.status(), { installed: true, supported: true, enabled: true, inSubmenu: false });
    assert.deepEqual(await fakeMenu({ registered: true, inSubmenu: true }).menu.status(), { installed: true, supported: true, enabled: true, inSubmenu: true });
    assert.deepEqual(await fakeMenu({ build: 19045, registered: true }).menu.status(), { installed: true, supported: false, enabled: false, inSubmenu: false });
    for (const options of [{ isPackaged: false }, { folder: at('kosong') }]) {
      const { menu, scripts } = fakeMenu(options);
      assert.deepEqual(await menu.status(), { installed: false, supported: false, enabled: false, inSubmenu: false });
      assert.equal((await menu.enable()).ok, false);
      assert.equal(scripts.length, 0);
    }
  });

  await test('letak perintah dibaca dari pilihan menu di Windows: pilihan pengguna dulu, lalu bawaan Windows', () => {
    const root = 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ContextMenu';
    const key = (name, ...values) => [`${root}\\${name}`, ...values.map(([n, v]) => `    ${n}    REG_DWORD    0x${v}`), '', ''].join('\r\n');
    const other = `\r\n${key('DefaultState\\extensions\\Lain_8wekyb3d8bbwe', ['Enabled', 1])}${key('Preferences', ['CustomizeMenuTipSessionCount', 3])}${key('Preferences\\ShowMore', ['Enabled', 1])}`;
    const chosen = (value) => key(`Preferences\\extensions\\${PACKAGE_FAMILY}`, ['Enabled', value]);
    const byDefault = (value) => key(`DefaultState\\extensions\\${PACKAGE_FAMILY}`, ['Enabled', value]);
    assert.equal(inSubmenu(''), false, 'menu yang belum bisa diatur');
    assert.equal(inSubmenu(other), true, 'belum dinyalakan');
    assert.equal(inSubmenu(other + chosen(1)), false, 'dinyalakan pengguna');
    assert.equal(inSubmenu(other + byDefault(1)), false, 'dinyalakan Windows');
    assert.equal(inSubmenu(byDefault(1) + other + chosen(0)), true, 'dimatikan pengguna');
  });

  await test('izin yang ditolak dan paket yang gagal dijelaskan; menu lama tidak tertinggal tersembunyi', async () => {
    const error = console.error;
    console.error = () => {};
    try {
      const refused = fakeMenu({ codes: [41] });
      const no = await refused.menu.enable();
      assert.ok(no.declined && /Izin administrator tidak diberikan/.test(no.error));
      assert.deepEqual([refused.scripts.length, refused.data.shellMenuFolder], [1, undefined]);
      const failed = fakeMenu({ codes: [1] });
      assert.match((await failed.menu.enable()).error, /Windows menolak/);
      assert.equal(failed.scripts[1], disableScript());
      assert.equal(failed.data.shellMenuFolder, undefined);
    } finally {
      console.error = error;
    }
  });

  await test('aplikasi yang pindah folder mendaftarkan ulang menunya, selain itu tidak menjalankan apa pun', async () => {
    const moved = fakeMenu({ registered: true, saved: { shellMenuFolder: 'C:\\lama\\menu' } });
    assert.equal(await moved.menu.repair(), true);
    assert.deepEqual([moved.scripts.length, moved.data.shellMenuFolder], [1, folder]);
    for (const options of [{ registered: true, saved: { shellMenuFolder: folder } }, { registered: true }, { saved: { shellMenuFolder: 'C:\\lama\\menu' } }]) {
      const same = fakeMenu(options);
      assert.equal(await same.menu.repair(), false);
      assert.equal(same.scripts.length, 0);
    }
    const { menu, data } = fakeMenu({ saved: { shellMenuFolder: folder } });
    assert.ok((await menu.disable()).ok);
    assert.equal(data.shellMenuFolder, null);
  });

  await test('jenis file, CLSID, dan nama paket sama di installer, paket, program kecil, dan aplikasi', async () => {
    const read = (...name) => fs.readFileSync(path.join(ROOT, ...name), 'utf8').replace(/\r\n/g, '\n');
    const manifest = read('build', 'menu', 'AppxManifest.xml');
    const nsis = read('build', 'installer.nsh');
    const source = read('build', 'menu', 'PdfStudioMenu.cs');
    const all = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);
    assert.deepEqual(all(manifest, /ItemType Type="\.(\w+)"/g), TYPES);
    const listed = (macro) => all(nsis.match(new RegExp(`!macro ${macro} _DO\\n([^!]|!(?!macroend))*!macroend`))[0], /\$\{_DO\} "\.(\w+)"/g);
    assert.deepEqual(listed('eachMenuType'), TYPES);
    // Jenis di luar paket hanya ada di menu lama: ikut dipasang dan dicopot, tetapi tidak pernah disembunyikan.
    const oldOnly = listed('eachOldMenuType');
    assert.deepEqual(oldOnly, ['webp', 'heic', 'heif']);
    assert.deepEqual(all(nsis, /!insertmacro eachOldMenuType (\w+)/g), ['addMenuVerb', 'removeMenuVerb']);
    assert.ok(!oldOnly.some((type) => enableScript(folder).includes(`'${type}'`)));
    const clsid = nsis.match(/MENU_CLSID "\{([0-9A-F-]+)\}"/)[1];
    assert.deepEqual([...new Set([...all(manifest, /Clsid="([^"]+)"/g), ...all(manifest, /<com:Class Id="([^"]+)"/g)])], [clsid]);
    assert.ok(source.includes(clsid));
    const { OFFICE_EXTENSIONS, IMAGE_EXTENSIONS } = require('../src/main/create-service');
    const known = ['pdf', ...OFFICE_EXTENSIONS, ...IMAGE_EXTENSIONS].map((ext) => ext.replace('.', ''));
    assert.deepEqual([...TYPES, ...oldOnly].filter((type) => !known.includes(type)), [], 'jenis yang tidak bisa digabungkan aplikasi');

    // Paket yang dikirim harus dibuat dari manifes ini dan ditandatangani sertifikat yang dipercayakan pengguna.
    const pack = await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'build', 'menu', 'PdfStudioMenu.msix')));
    assert.equal((await pack.file('AppxManifest.xml').async('string')).replace(/\r\n/g, '\n'), manifest);
    const cer = fs.readFileSync(path.join(ROOT, 'build', 'menu', 'PdfStudioMenu.cer'));
    assert.equal(crypto.createHash('sha1').update(cer).digest('hex').toUpperCase(), THUMBPRINT);
    assert.ok((await pack.file('AppxSignature.p7x').async('nodebuffer')).includes(cer));
    const { keyUsage, ca } = new crypto.X509Certificate(cer);
    assert.deepEqual([keyUsage, ca], [['1.3.6.1.5.5.7.3.3'], false], 'hanya untuk tanda tangan kode, bukan penerbit sertifikat');
  });

  if (process.platform === 'win32') {
    await test('skrip pendaftaran sah menurut PowerShell, juga di folder yang namanya memuat petik', () => {
      for (const [i, script] of [enableScript(folder), disableScript()].entries()) {
        const file = write(`skrip-${i}.ps1`, `\ufeff${script}`);
        const check = `$e=$null; $null=[Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count`;
        assert.equal(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8', windowsHide: true }).trim(), '0');
      }
      assert.ok(enableScript(folder).includes("Program''s"));
    });

    await test('program kecil menu bisa dikompilasi', () => {
      assert.ok(fs.statSync(buildHelper(at('pdf-studio-menu.exe'))).size > 5000);
    });
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} dari ${total} uji menu klik kanan lolos.`);
})();
