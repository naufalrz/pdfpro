// Perintah "Gabungkan di PDF Studio Pro" di menu klik kanan Windows.
//
// Installer selalu memasangnya di menu lama (Windows 10, dan "Show more options" di Windows 11). Menu utama Windows 11
// hanya menerima perintah dari paket bertanda tangan yang dipercaya komputer ini, jadi pengguna menyalakannya dari sini
// dengan satu kali izin administrator. Paketnya (build/menu) hanya berisi identitas dan ikon. Kunci yang menandatanganinya
// sudah dihapus, sehingga sertifikat yang dipercaya itu tidak bisa dipakai untuk program lain.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { reportError } = require('./error-report');

const PACKAGE = 'PDFStudioPro.Menu';
const PACKAGE_FAMILY = `${PACKAGE}_x77x46ryg8w4y`;
const THUMBPRINT = '4AE4C603936C8431802BA37D74D6870A80B9C8EA';
const PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
// Sejak pembaruan Oktober 2026 pengguna memilih sendiri perintah aplikasi mana yang tampil di menu utama (Pengaturan >
// Personalisasi > Menu konteks). Yang belum dinyalakan ada di dalam submenu "App extensions".
const MENU_CHOICES = 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ContextMenu';
const FIRST_WINDOWS_11 = 22000;
// Sama dengan daftar di build/menu/AppxManifest.xml dan build/installer.nsh. WebP dan HEIC tidak ada di paketnya, jadi hanya
// dipasang installer di menu lama dan tidak pernah disembunyikan dari sini.
const TYPES = ['pdf', 'doc', 'docx', 'rtf', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'];

const DECLINED = 41;
const NOT_TRUSTED = 42;

const quote = (text) => `'${String(text).replace(/['\u2018-\u201b]/g, '$&$&')}'`;

/** Perintah di menu lama disembunyikan selama yang di menu utama menyala, supaya tidak tampil dua kali. */
const syncOldMenu = (hidden) => `
foreach ($t in ${TYPES.map(quote).join(',')}) {
  $k = "Software\\Classes\\SystemFileAssociations\\.$t\\shell\\PDFStudioPro.Combine"
  ${
    hidden
      ? `$r = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($k); $r.SetValue('LegacyDisable', ''); $r.Close()`
      : `$r = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($k, $true)
  if ($r) { $r.DeleteValue('LegacyDisable', $false); $empty = -not $r.ValueCount -and -not $r.SubKeyCount; $r.Close(); if ($empty) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($k) } }`
  }
}`;

const removePackage = `Get-AppxPackage ${PACKAGE} | Remove-AppxPackage`;

const enableScript = (folder) => `
$trusted = { Test-Path 'Cert:\\LocalMachine\\TrustedPeople\\${THUMBPRINT}' }
if (-not (& $trusted)) {
  $cer = ${quote(path.join(folder, 'PdfStudioMenu.cer'))}
  if ((New-Object Security.Cryptography.X509Certificates.X509Certificate2 $cer).Thumbprint -ne '${THUMBPRINT}') { exit ${NOT_TRUSTED} }
  try { Start-Process -FilePath "$env:SystemRoot\\System32\\certutil.exe" -ArgumentList ('-f -addstore TrustedPeople "' + $cer + '"') -Verb RunAs -WindowStyle Hidden -Wait } catch { exit ${DECLINED} }
  if (-not (& $trusted)) { exit ${NOT_TRUSTED} }
}
${removePackage}
Add-AppxPackage -Path ${quote(path.join(folder, 'PdfStudioMenu.msix'))} -ExternalLocation ${quote(folder)}
${syncOldMenu(true)}`;

const disableScript = () => `${removePackage}${syncOldMenu(false)}`;

function runPowerShell(script) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const full = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8\ntry {${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return new Promise((resolve) => {
    execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', full], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, detail: String(stderr || err?.message || '').trim() }));
  });
}

const regQuery = (...args) => new Promise((resolve) => execFile('reg.exe', ['query', ...args], { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout))));

/**
 * Apakah perintah kita masih di dalam submenu, menurut catatan pilihan menu milik pengguna (keluaran reg query).
 * Catatan itu baru dibuat Explorer setelah menu yang bisa diatur tampil. Pilihan pengguna mendahului bawaan Windows.
 */
function inSubmenu(choices) {
  const enabled = (branch) => {
    const key = `\\contextmenu\\${branch}\\extensions\\${PACKAGE_FAMILY}`.toLowerCase();
    const block = choices.split(/\r?\n\s*\r?\n/).find((b) => b.trim().split(/\r?\n/)[0].toLowerCase().endsWith(key));
    const value = /^\s+Enabled\s+REG_DWORD\s+0x([0-9a-f]+)/im.exec(block || '');
    return value && parseInt(value[1], 16) !== 0;
  };
  return Boolean(choices.trim()) && !(enabled('preferences') ?? enabled('defaultstate'));
}

/** Yang tercatat di Windows: paketnya terdaftar atau tidak, dan apakah perintahnya masih di dalam submenu. */
async function readWindows() {
  const registered = (await regQuery(PACKAGES_KEY, '/k', '/f', `${PACKAGE}_`)).includes(`\\${PACKAGE}_`);
  return { registered, inSubmenu: registered && inSubmenu(await regQuery(MENU_CHOICES, '/s')) };
}

/**
 * @param folder  tempat program kecil, paket, dan sertifikatnya di aplikasi terpasang
 * @param settings mengingat folder itu saat didaftarkan, supaya bisa didaftarkan ulang bila aplikasi dipindah
 */
function createShellMenu({ folder, isPackaged, settings, build = Number(os.release().split('.')[2]) || 0, run = runPowerShell, inspect = readWindows }) {
  const installed = isPackaged && process.platform === 'win32' && ['pdf-studio-menu.exe', 'PdfStudioMenu.msix', 'PdfStudioMenu.cer'].every((name) => fs.existsSync(path.join(folder, name)));
  const supported = installed && build >= FIRST_WINDOWS_11;

  const status = async () => {
    const { registered, inSubmenu } = supported ? await inspect() : {};
    return { installed, supported, enabled: Boolean(registered), inSubmenu: Boolean(registered && inSubmenu) };
  };
  const fail = (error) => ({ ok: false, error });

  async function enable() {
    if (!supported) return fail('Menu utama ini hanya ada di Windows 11, pada aplikasi yang dipasang lewat installer.');
    const { code, detail } = await run(enableScript(folder));
    if (code === DECLINED) return { ...fail('Izin administrator tidak diberikan, jadi belum ada yang diubah.'), declined: true };
    if (code === NOT_TRUSTED) return fail('Windows tidak menerima sertifikat menu ini. Di komputer kantor, pengaturan admin bisa melarangnya.');
    if (code) {
      reportError('menu klik kanan', detail);
      await run(disableScript()); // jangan sampai perintah di menu lama tetap tersembunyi padahal yang baru tidak jadi terpasang
      return fail('Windows menolak memasang perintah ini. Di komputer kantor, pengaturan admin bisa melarangnya.');
    }
    settings.set({ shellMenuFolder: folder });
    return { ok: true };
  }

  async function disable() {
    const { code, detail } = await run(disableScript());
    if (code) {
      reportError('menu klik kanan', detail);
      return fail('Perintah di menu utama tidak bisa dicopot. Coba lagi setelah komputer dinyalakan ulang.');
    }
    settings.set({ shellMenuFolder: null });
    return { ok: true };
  }

  /** Aplikasi dipasang ulang di folder lain: pendaftaran lama menunjuk program yang sudah tidak ada. Izin tidak diminta lagi. */
  async function repair() {
    const before = settings.get().shellMenuFolder;
    if (!supported || !before || before === folder || !(await inspect()).registered) return false;
    return (await enable()).ok;
  }

  return { status, enable, disable, repair };
}

module.exports = { createShellMenu, enableScript, disableScript, inSubmenu, PACKAGE_FAMILY, TYPES, THUMBPRINT };
