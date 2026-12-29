// ============================================================================
// KUNCI RILIS — membuat kunci dan menandatangani installer, di komputer pemilik aplikasi.
//
// Gunanya: siapa pun yang berhasil masuk ke akun GitHub bisa mengganti installer di halaman Releases.
// Dengan tanda tangan, aplikasi menolak installer yang tidak dibuat pemilik kuncinya. Belum dipakai
// selama src/main/update-keys.js masih kosong.
//
// SEKALI SAJA, UNTUK MENGAKTIFKAN
//   1. Buat dua kunci di dua tempat berbeda di LUAR folder proyek, misalnya dua flashdisk:
//        node build/kunci-rilis.js buat E:\kunci-utama.pem
//        node build/kunci-rilis.js buat F:\kunci-cadangan.pem
//      Catat kata sandinya. Tanpa berkas kunci dan kata sandinya, tidak ada yang bisa menandatangani.
//   2. Salin kedua baris kunci publik yang ditampilkan ke src/main/update-keys.js, lalu commit.
//   3. Terbitkan versi baru seperti biasa. Mulai versi itu, SETIAP rilis harus ditandatangani.
//
// SETIAP RILIS, SESUDAH AKTIF
//   1. Jalankan npm run release:patch seperti biasa. GitHub membuat rilisnya sebagai draf, belum terbit.
//   2. Dari draf itu unduh PDF-Studio-Pro-Setup.exe dan latest.yml ke satu folder.
//   3. node build/kunci-rilis.js tanda C:\Unduhan\PDF-Studio-Pro-Setup.exe --kunci E:\kunci-utama.pem
//   4. Unggah PDF-Studio-Pro-Setup.exe.sig yang dihasilkannya ke draf yang sama, lalu tekan "Publish release".
//   Tandatangani hanya draf dari rilis yang baru saja Anda jalankan sendiri.
//
// BILA KUNCI UTAMA HILANG ATAU DICURI: tandatangani dengan kunci cadangan sebuah rilis yang mengganti
// kunci utama di update-keys.js dengan yang baru. Bila keduanya hilang, aplikasi yang sudah terpasang
// tidak bisa lagi memperbarui sendiri, dan pengguna harus memasang versi baru secara manual.
//
// PERINTAH LAIN
//   node build/kunci-rilis.js periksa <installer.exe>   cocokkan installer dengan .sig di sampingnya
//   node build/kunci-rilis.js aktif                     "ya" bila kunci publik sudah diisi (dipakai release.yml)
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PUBLIC_KEYS } = require('../src/main/update-keys');
const { SIGNATURE_EXTENSION, createSignature, readSignature, publicKeyText, isActive, matches, measureFile } = require('../src/main/update-signature');
const { checkInstaller, parseLatestYml } = require('../src/main/updater');

const PROJECT = path.resolve(__dirname, '..');
const MIN_PASSPHRASE = 12;

/** Berhenti dengan kalimat yang bisa ditindaklanjuti, tanpa jejak program. */
class Stop extends Error {}

function isInProject(filePath) {
  // Folder tujuannya bisa berupa pintasan ke dalam proyek, jadi letak sebenarnya yang dibandingkan.
  const inside = path.relative(fs.realpathSync(PROJECT), path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath)));
  return !inside.startsWith('..') && !path.isAbsolute(inside);
}

/** Buat sepasang kunci. Kunci rahasianya disimpan terkunci dengan kata sandi; yang dikembalikan kunci publiknya. */
function createKey(filePath, passphrase) {
  const target = path.resolve(filePath);
  if (!fs.existsSync(path.dirname(target))) throw new Stop(`Folder ${path.dirname(target)} tidak ada. Buat dulu, atau pilih tempat lain.`);
  if (isInProject(target)) throw new Stop('Kunci rahasia tidak boleh disimpan di folder proyek, karena bisa ikut terunggah ke GitHub. Pilih tempat lain, misalnya flashdisk.');
  if (passphrase.length < MIN_PASSPHRASE) throw new Stop(`Kata sandinya terlalu pendek. Pakai paling sedikit ${MIN_PASSPHRASE} huruf.`);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  try {
    fs.writeFileSync(target, pem, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    throw new Stop(err.code === 'EEXIST' ? `${target} sudah ada dan tidak ditimpa. Pakai nama lain.` : `Kunci tidak bisa disimpan di ${target}: ${err.message}`);
  }
  return publicKeyText(privateKey);
}

function readPrivateKey(keyFile, passphrase) {
  if (!fs.existsSync(keyFile)) throw new Stop(`Berkas kunci ${keyFile} tidak ditemukan.`);
  try {
    const key = crypto.createPrivateKey({ key: fs.readFileSync(keyFile), passphrase });
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch {
    throw new Stop('Kunci tidak bisa dibuka. Periksa kata sandinya.');
  }
  throw new Stop('Berkas ini bukan kunci yang dibuat oleh kunci-rilis.js.');
}

/** Versi yang akan ditandatangani: dari latest.yml yang dibuat bersama installer-nya, atau yang disebut sendiri. */
function versionFor(installer, asked) {
  const beside = path.join(path.dirname(installer), 'latest.yml');
  const meta = fs.existsSync(beside) ? parseLatestYml(fs.readFileSync(beside, 'utf8')) : null;
  const known = meta?.installerFile === path.basename(installer) ? meta.version : null;
  const version = String(asked || known || '').replace(/^v/i, '');
  if (!version) throw new Stop('Versinya belum diketahui. Letakkan latest.yml dari rilis yang sama di samping installer, atau tambahkan --versi 3.2.0.');
  if (known && known !== version) throw new Stop(`latest.yml di samping installer menyebut versi ${known}, bukan ${version}.`);
  return version;
}

/** Tulis `<installer>.sig`. */
async function signInstaller({ installer, keyFile, passphrase, version: asked = null, publicKeys = PUBLIC_KEYS }) {
  const problem = checkInstaller(installer); // termasuk mencocokkannya dengan latest.yml
  if (problem) throw new Stop(problem);
  const version = versionFor(installer, asked);
  const key = readPrivateKey(keyFile, passphrase);
  const own = publicKeyText(key);
  if (isActive(publicKeys) && !publicKeys.includes(own)) throw new Stop('Kunci ini tidak ada di src/main/update-keys.js, jadi tanda tangannya akan ditolak aplikasi. Pakai kunci yang benar.');
  const content = createSignature({ version, ...(await measureFile(installer)) }, key);
  if (!readSignature(content, [own])) throw new Stop(`Versi "${version}" tidak bisa ditandatangani. Tulis seperti 3.2.0.`);
  const filePath = installer + SIGNATURE_EXTENSION;
  fs.writeFileSync(filePath, content);
  return { filePath, version };
}

async function checkSignature(installer, publicKeys = PUBLIC_KEYS) {
  if (!isActive(publicKeys)) throw new Stop('Kunci publik di src/main/update-keys.js masih kosong, jadi belum ada yang bisa dicocokkan.');
  for (const filePath of [installer, installer + SIGNATURE_EXTENSION]) if (!fs.existsSync(filePath)) throw new Stop(`${filePath} tidak ditemukan.`);
  const facts = readSignature(fs.readFileSync(installer + SIGNATURE_EXTENSION, 'utf8'), publicKeys);
  if (!facts || !matches(facts, await measureFile(installer))) throw new Stop('TIDAK COCOK. Jangan terbitkan installer ini.');
  return facts;
}

// ==================== BARIS PERINTAH ====================
/** Kata sandi diketik tanpa terlihat. KUNCI_RILIS_SANDI hanya untuk pengujian. */
function askPassphrase(question) {
  if (process.env.KUNCI_RILIS_SANDI !== undefined) return Promise.resolve(process.env.KUNCI_RILIS_SANDI);
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Stop('Kata sandi harus diketik langsung di jendela Terminal atau PowerShell.');
  return new Promise((resolve, reject) => {
    let text = '';
    const end = (finish, value) => {
      stdin.off('data', onData).setRawMode(false).pause();
      stdout.write('\n');
      finish(value);
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return end(resolve, text);
        if (char === '\u0003') return end(reject, new Stop('Dibatalkan.'));
        if (char === '\b' || char === '\u007f') text = text.slice(0, -1);
        else if (char >= ' ') text += char;
      }
      return undefined;
    };
    stdout.write(question);
    stdin.setRawMode(true).setEncoding('utf8').resume().on('data', onData);
  });
}

const COMMANDS = {
  async buat([filePath]) {
    if (!filePath) throw new Stop('Sebutkan tempat menyimpan kuncinya, misalnya: node build/kunci-rilis.js buat E:\\kunci-utama.pem');
    const passphrase = await askPassphrase(`Kata sandi untuk kunci ini (paling sedikit ${MIN_PASSPHRASE} huruf): `);
    if ((await askPassphrase('Ketik sekali lagi: ')) !== passphrase) throw new Stop('Kedua kata sandi tidak sama. Ulangi perintahnya.');
    const publicKey = createKey(filePath, passphrase);
    console.log(`Kunci rahasia disimpan di ${path.resolve(filePath)}. Jangan dibagikan dan jangan disalin ke folder proyek.`);
    console.log(`Kunci publik untuk src/main/update-keys.js:\n\n  '${publicKey}',\n`);
  },
  async tanda([installer], options) {
    if (!installer || !options.kunci) throw new Stop('Contoh: node build/kunci-rilis.js tanda C:\\Unduhan\\PDF-Studio-Pro-Setup.exe --kunci E:\\kunci-utama.pem');
    const done = await signInstaller({ installer: path.resolve(installer), keyFile: options.kunci, passphrase: await askPassphrase('Kata sandi kunci: '), version: options.versi });
    console.log(`Versi ${done.version} sudah ditandatangani: ${done.filePath}\nUnggah berkas itu ke draf rilis v${done.version}, lalu tekan "Publish release".`);
    if (!isActive(PUBLIC_KEYS)) console.log('Catatan: src/main/update-keys.js masih kosong, jadi aplikasi belum memeriksa tanda tangan ini.');
  },
  async periksa([installer]) {
    if (!installer) throw new Stop('Contoh: node build/kunci-rilis.js periksa C:\\Unduhan\\PDF-Studio-Pro-Setup.exe');
    console.log(`Cocok: versi ${(await checkSignature(path.resolve(installer))).version}, ditandatangani dengan kunci di update-keys.js.`);
  },
  async aktif() {
    console.log(isActive(PUBLIC_KEYS) ? 'ya' : 'tidak');
  },
};

async function main() {
  const { parseArgs } = require('node:util');
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { kunci: { type: 'string' }, versi: { type: 'string' } } });
  const [name, ...rest] = positionals;
  if (!Object.hasOwn(COMMANDS, name ?? '')) throw new Stop('Perintah yang ada: buat, tanda, periksa, aktif. Penjelasannya di awal build/kunci-rilis.js.');
  await COMMANDS[name](rest, values);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Stop || err.code?.startsWith('ERR_PARSE_ARGS') ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { createKey, signInstaller, checkSignature };
