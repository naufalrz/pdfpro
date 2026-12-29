// ============================================================================
// FILE YANG DIKELUARKAN DARI DOKUMEN UNDUHAN
// Windows menandai file dari internet di aliran NTFS "Zone.Identifier"; tanda itulah yang membuat Word membuka file di
// Protected View dan SmartScreen memeriksa program. Lampiran PDF adalah file baru, jadi tanda PDF-nya disalin ke sana.
//
// PDF buatan "Halaman Web" sengaja tidak ditandai: isinya digambar oleh aplikasi ini sendiri, dan sejak Oktober 2025
// File Explorer menolak pratinjau semua file bertanda dengan peringatan bahwa file itu bisa membahayakan komputer.
// ============================================================================
const fs = require('node:fs');

const streamOf = (filePath) => `${filePath}:Zone.Identifier`;

/** Tanda "dari internet" milik sebuah file, siap ditulis ke file lain; null bila tidak ada atau disknya tidak mengenal tanda ini. */
function readMark(filePath) {
  if (process.platform !== 'win32') return null;
  try {
    const text = fs.readFileSync(streamOf(filePath), 'latin1');
    const zone = /^\s*ZoneId\s*=\s*([34])\s*$/im.exec(text)?.[1]; // 3 = internet, 4 = situs terlarang; selebihnya tepercaya
    const source = /^\s*HostUrl\s*=\s*([\x21-\x7e]{1,2048})\s*$/im.exec(text)?.[1];
    return zone ? `[ZoneTransfer]\r\nZoneId=${zone}\r\n${source ? `HostUrl=${source}\r\n` : ''}` : null;
  } catch {
    return null;
  }
}

/** Tidak pernah menggagalkan penyimpanan: flashdisk FAT dan sebagian folder jaringan tidak bisa menyimpan tanda ini. */
function writeMark(filePath, mark) {
  if (!mark || process.platform !== 'win32') return;
  try {
    fs.writeFileSync(streamOf(filePath), mark, 'latin1');
  } catch {
    // filenya sendiri sudah tersimpan
  }
}

/** Jenis file yang menjalankan sesuatu begitu diklik dua kali di Windows, termasuk pintasan dan cakram berisi program. */
const PROGRAMS = new Set(
  (
    'exe com scr pif bat cmd cpl dll msi msix msixbundle msp mst msu appx appxbundle appinstaller application appref-ms gadget ' +
    'js jse vbs vbe wsf wsh wsc sct ps1 ps1xml psc1 psm1 hta jar jnlp py pyc pyw pyz pyzw xll wll xla xlam ppam ade adp mde accde vsto ' +
    'lnk url website scf library-ms search-ms searchconnector-ms settingcontent-ms theme themepack deskthemepack reg inf msc chm hlp shb shs diagcab ' +
    'iso img vhd vhdx'
  ).split(' ')
);
const DOCUMENT_LOOK = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf|txt|csv|html?|jpe?g|png|gif|bmp|tiff?|webp|zip|rar|7z|mp3|mp4)[\s._-]*\.[^.]*$/i;
/** Huruf yang tidak terlihat atau membalik arah tulisan: "gaji<202E>fdp.exe" tampil sebagai "gajiexe.pdf". */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const seen = (name) => String(name ?? '').replace(UNSEEN, '').replace(/[\s.]+$/, ''); // Windows membuang titik dan spasi di akhir nama

/** Akhiran nama file bila jenisnya menjalankan program, selain itu ''. */
function programType(name) {
  for (const part of String(name ?? '').split(':')) { // "a.exe::$DATA" adalah a.exe juga
    const type = /\.\s*([^.]+)$/.exec(seen(part))?.[1].toLowerCase();
    if (PROGRAMS.has(type)) return type;
  }
  return '';
}

/** Nama yang terbaca di layar: tanpa huruf tersembunyi, dan kalau panjang dipotong di tengah supaya akhirannya tetap tampak. */
function readable(name) {
  const text = seen(name).replace(/\s+/g, ' ');
  return text.length > 70 ? `${text.slice(0, 45)}…${text.slice(-22)}` : text;
}

/** Penjelasan sebelum menyimpan lampiran yang bisa menjalankan program; null bila semuanya file biasa. */
function programWarning(names) {
  const found = names.filter(programType);
  if (!found.length) return null;
  const list = found.slice(0, 3).map((name) => `"${readable(name)}"`).join(', ') + (found.length > 3 ? `, dan ${found.length - 3} lainnya` : '');
  const types = [...new Set(found.map((name) => `.${programType(name)}`))].join(', ');
  const disguised = found.some((name) => DOCUMENT_LOOK.test(seen(name)) || /\s{3}/.test(name) || String(name).search(UNSEEN) >= 0);
  return `${list} bukan dokumen biasa. File jenis ${types} bisa langsung menjalankan program di komputer Anda saat dibuka.${disguised ? ' Namanya dibuat mirip dokumen, padahal bukan.' : ''} Simpan hanya kalau Anda mengenal pengirimnya dan memang menunggu file ini.`;
}

module.exports = { readMark, writeMark, programType, programWarning };
