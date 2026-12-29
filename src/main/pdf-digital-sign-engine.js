// ============================================================================
// PDF DIGITAL SIGN ENGINE — tanda tangan digital bersertifikat (PKCS#7 / CAdES).
//
// Prinsip:
//  - Menandatangani selalu berupa pembaruan inkremental: byte file sumber tidak disentuh,
//    sehingga tanda tangan terdahulu dan enkripsi dokumen tetap utuh.
//  - Stempel digambar sebagai tampilan (appearance) kolom tanda tangan, bukan di isi halaman.
//  - Verifikasi menjawab tiga pertanyaan secara terpisah: apakah byte yang ditandatangani utuh,
//    apa yang berubah sesudahnya, dan apakah identitas penanda tangan bisa dipercaya.
//
// Kriptografi memakai node:crypto (OpenSSL di Node, BoringSSL di Electron). Hanya RC2 pada .p12
// lama yang meminjam node-forge karena kedua pustaka itu tidak menyediakannya lagi.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tls = require('node:tls');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const core = require('./pdf-core');
const { settleAppearances } = require('./pdf-forms-engine');

const { getMuPDF, destroyQuietly, finiteOr, normOr, clamp, num, failure } = core;
const generateKeyPair = promisify(crypto.generateKeyPair);

/** Galat yang pesannya sudah layak dibaca pengguna; `code` dipakai UI untuk mengambil tindakan, `cause` = sebab aslinya untuk log. */
class SignError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SignError';
    this.code = code;
  }
}

/**
 * Kehabisan memori bukan bukti bahwa dokumen rusak atau berubah. Blok catch yang menyimpulkan sesuatu tentang isi dokumen
 * meneruskan galat ini lebih dulu. Akses di luar memori WASM ikut dihitung: tanda tangan tidak boleh divonis dari MuPDF yang sudah kacau.
 */
const isOutOfMemory = (err) => core.isOutOfMemory(err) || /memory access out of bounds/i.test(err?.message || '');
const passOutOfMemory = (err) => {
  if (isOutOfMemory(err)) throw err;
};

/** Satu nilai atau daftar nilai dari pemanggil, selalu sebagai daftar. */
const asList = (value) => [].concat(value ?? []);

/** Baca berkas pilihan pengguna. Berkas terkunci atau drive terputus bukan bukti bahwa isinya rusak. */
function readUserFile(filePath, label, code) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    passOutOfMemory(err);
    if (err?.code === 'ERR_FS_FILE_TOO_LARGE') throw new SignError('TOO_LARGE', `${label} ini lebih besar dari 2 GB, jadi tidak bisa diproses.`);
    throw new SignError(code, `${label} tidak bisa dibaca. Pastikan drive-nya tersambung dan file itu tidak sedang dikunci program lain.`, err);
  }
}
const readPdfFile = (filePath) => readUserFile(filePath, 'File PDF', 'INVALID');

/** Simpan hasil dan kembalikan keterangannya. Nama tidak sah atau drive terputus bukan kesalahan dokumennya. */
function saveResult(outputPath, fallbackPath, bytes) {
  let target = outputPath || fallbackPath;
  try {
    target = core.resolveSavePath(outputPath, fallbackPath);
    core.writeFileAtomically(target, bytes);
  } catch (err) {
    if (err?.keptPath) throw err; // pesannya menyebut letak hasil yang selamat
    throw new SignError('WRITE_FAILED', describeWriteProblem(target, err), err);
  }
  return { outputPath: target, outputFileName: path.basename(target), outputSize: bytes.length };
}

function describeWriteProblem(target, err) {
  if (/penyimpanan penuh/i.test(err?.message || '')) return err.message;
  let existing = null;
  try {
    existing = fs.statSync(target);
  } catch {
    // belum ada file dengan nama itu
  }
  const name = path.basename(target);
  if (existing?.isDirectory()) return `Sudah ada folder bernama "${name}" di tempat itu. Simpan dengan nama lain.`;
  if (existing && /tidak bisa ditulis karena/.test(err?.message || '')) return err.message;
  return `Hasil tidak bisa disimpan di "${path.dirname(target)}". Pastikan drive-nya tersambung, foldernya boleh ditulisi, dan nama filenya sah serta tidak terlalu panjang.`;
}

// ============================================================================
// 1. ASN.1 — penulis DER dan pembaca DER/BER
// ============================================================================
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};

const der = {
  seq: (...parts) => tlv(0x30, ...parts),
  /** SET OF: DER mewajibkan anggotanya terurut. */
  setOf: (...parts) => tlv(0x31, ...[...parts].sort(Buffer.compare)),
  ctx: (n, ...parts) => tlv(0xa0 | n, ...parts),
  int: (value) => {
    const hex = Buffer.isBuffer(value) ? '' : value.toString(16);
    let b = Buffer.isBuffer(value) ? value : Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    b = b.subarray(i);
    return tlv(2, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
  },
  bool: (v) => Buffer.from([1, 1, v ? 0xff : 0]),
  null: () => Buffer.from([5, 0]),
  oid: (text) => {
    const [a, b, ...rest] = text.split('.').map(Number);
    const out = [];
    for (const n of [a * 40 + b, ...rest]) {
      const chunk = [n % 128];
      for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v % 128) | 0x80);
      out.push(...chunk);
    }
    return tlv(6, Buffer.from(out));
  },
  octets: (b) => tlv(4, b),
  bits: (b, unused = 0) => tlv(3, Buffer.from([unused]), b),
  utf8: (s) => tlv(12, Buffer.from(String(s), 'utf8')),
  printable: (s) => tlv(19, Buffer.from(String(s), 'latin1')),
  ia5: (s) => tlv(22, Buffer.from(String(s), 'latin1')),
  bmp: (s) => tlv(30, bmpBytes(s)),
  /** Time X.509: UTCTime sampai 2049, GeneralizedTime sesudahnya. */
  time: (date) => {
    const s = date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    return date.getUTCFullYear() < 2050 ? tlv(23, Buffer.from(`${s.slice(2)}Z`, 'latin1')) : tlv(24, Buffer.from(`${s}Z`, 'latin1'));
  },
  alg: (oid, params = null) => der.seq(der.oid(oid), ...(params ? [params] : [])),
};

function bmpBytes(text) {
  const b = Buffer.from(String(text), 'utf16le');
  return b.swap16();
}

class Asn1Node {
  constructor(buf, first, number, start, bodyStart, bodyEnd, end, children) {
    this.buf = buf;
    this.first = first;
    this.number = number;
    this.start = start;
    this.bodyStart = bodyStart;
    this.bodyEnd = bodyEnd;
    this.end = end;
    this._children = children;
  }

  get constructed() {
    return (this.first & 0x20) !== 0;
  }

  /** Byte lengkap termasuk tag dan panjang. */
  get raw() {
    return this.buf.subarray(this.start, this.end);
  }

  get body() {
    return this.buf.subarray(this.bodyStart, this.bodyEnd);
  }

  get children() {
    if (!this._children) {
      this._children = [];
      if (this.constructed) {
        for (let p = this.bodyStart; p < this.bodyEnd; ) {
          const c = readAsn1(this.buf, p, this.bodyEnd);
          this._children.push(c);
          p = c.end;
        }
      }
    }
    return this._children;
  }

  isUniversal(number) {
    return this.first >> 6 === 0 && this.number === number;
  }

  isCtx(number) {
    return this.first >> 6 === 2 && this.number === number;
  }

  /** Isi OCTET STRING; bentuk BER yang terpecah-pecah digabung kembali. */
  octets() {
    return this.constructed ? Buffer.concat(this.children.map((c) => c.octets())) : this.body;
  }

  oid() {
    const b = this.body;
    if (!this.isUniversal(6) || b.length === 0) throw new Error('ASN.1: OID diharapkan');
    const out = [];
    let v = 0;
    for (const x of b) {
      v = v * 128 + (x & 0x7f);
      if (!(x & 0x80)) {
        if (out.length === 0) {
          const a = Math.min(2, Math.floor(v / 40));
          out.push(a, v - a * 40);
        } else out.push(v);
        v = 0;
      }
    }
    return out.join('.');
  }

  hex() {
    return this.body.toString('hex');
  }

  int() {
    if (this.body.length > 6) throw new Error('ASN.1: bilangan terlalu besar');
    return this.body.length ? parseInt(this.hex(), 16) : 0;
  }

  text() {
    const b = this.octets();
    if (this.number === 30) return Buffer.from(b.subarray(0, b.length & ~1)).swap16().toString('utf16le');
    if (this.number === 28) {
      let s = '';
      for (let i = 0; i + 3 < b.length; i += 4) s += String.fromCodePoint(Math.min(0x10ffff, b.readUInt32BE(i)));
      return s;
    }
    const utf8 = b.toString('utf8');
    return utf8.includes('\ufffd') ? b.toString('latin1') : utf8;
  }

  time() {
    const s = this.body.toString('latin1');
    const m = this.number === 23
      ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?(Z|[+-]\d{4})?$/.exec(s)
      : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})?(\d{2})?(?:[.,]\d+)?(Z|[+-]\d{4})?$/.exec(s);
    if (!m) throw new Error('ASN.1: waktu tidak valid');
    const year = this.number === 23 ? (+m[1] < 50 ? 2000 + +m[1] : 1900 + +m[1]) : +m[1];
    let t = Date.UTC(year, +m[2] - 1, +m[3], +m[4], +(m[5] || 0), +(m[6] || 0));
    if (m[7] && m[7] !== 'Z') t -= (m[7][0] === '-' ? -1 : 1) * (+m[7].slice(1, 3) * 60 + +m[7].slice(3)) * 60000;
    return new Date(t);
  }
}

function readAsn1(buf, pos = 0, limit = buf.length, depth = 0) {
  const fail = () => {
    throw new Error('ASN.1: data terpotong atau rusak');
  };
  if (pos + 2 > limit || depth > 60) fail();
  const first = buf[pos];
  let p = pos + 1;
  let number = first & 0x1f;
  if (number === 0x1f) {
    number = 0;
    let b;
    do {
      if (p >= limit) fail();
      b = buf[p++];
      number = number * 128 + (b & 0x7f);
    } while (b & 0x80);
  }
  if (p >= limit) fail();
  let len = buf[p++];
  if (len === 0x80) {
    // BER tanpa panjang pasti: anggota dibaca sampai penanda akhir 00 00.
    if (!(first & 0x20)) fail();
    const children = [];
    let q = p;
    for (;;) {
      if (q + 2 > limit) fail();
      if (buf[q] === 0 && buf[q + 1] === 0) break;
      const c = readAsn1(buf, q, limit, depth + 1);
      children.push(c);
      q = c.end;
    }
    return new Asn1Node(buf, first, number, pos, p, q, q + 2, children);
  }
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 6 || p + n > limit) fail();
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
  }
  if (p + len > limit) fail();
  return new Asn1Node(buf, first, number, pos, p, p + len, p + len, null);
}

/** Tulis ulang sebuah simpul BER menjadi DER (dipakai saat atribut bertanda tangan ber-panjang tak pasti). */
function toDer(node) {
  if (!node.constructed) return tlv(node.first, node.body);
  if (node.first === 0x24) return tlv(4, node.octets());
  return tlv(node.first, ...node.children.map(toDer));
}

// ============================================================================
// 2. ALGORITMA TANDA TANGAN
// ============================================================================
const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  encryptedData: '1.2.840.113549.1.7.6',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  timeStampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  rsa: '1.2.840.113549.1.1.1',
  rsaPss: '1.2.840.113549.1.1.10',
  ecPublicKey: '1.2.840.10045.2.1',
  pbes2: '1.2.840.113549.1.5.13',
  pbkdf2: '1.2.840.113549.1.5.12',
  pbmac1: '1.2.840.113549.1.5.14',
  scrypt: '1.3.6.1.4.1.11591.4.11',
  friendlyName: '1.2.840.113549.1.9.20',
  localKeyId: '1.2.840.113549.1.9.21',
  x509Certificate: '1.2.840.113549.1.9.22.1',
};

const DIGEST_BY_OID = {
  '1.2.840.113549.2.5': 'md5',
  '1.3.14.3.2.26': 'sha1',
  '1.3.36.3.2.1': 'ripemd160',
  '2.16.840.1.101.3.4.2.4': 'sha224',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
  '2.16.840.1.101.3.4.2.6': 'sha512-256',
  '2.16.840.1.101.3.4.2.7': 'sha3-224',
  '2.16.840.1.101.3.4.2.8': 'sha3-256',
  '2.16.840.1.101.3.4.2.9': 'sha3-384',
  '2.16.840.1.101.3.4.2.10': 'sha3-512',
};
const DIGEST_OID = Object.fromEntries(Object.entries(DIGEST_BY_OID).map(([oid, name]) => [name, oid]));

const SIGNATURE_BY_OID = {
  '1.2.840.113549.1.1.4': ['rsa', 'md5'],
  '1.2.840.113549.1.1.5': ['rsa', 'sha1'],
  '1.3.14.3.2.29': ['rsa', 'sha1'],
  '1.2.840.113549.1.1.14': ['rsa', 'sha224'],
  '1.2.840.113549.1.1.11': ['rsa', 'sha256'],
  '1.2.840.113549.1.1.12': ['rsa', 'sha384'],
  '1.2.840.113549.1.1.13': ['rsa', 'sha512'],
  '1.2.840.113549.1.1.16': ['rsa', 'sha512-256'],
  '2.16.840.1.101.3.4.3.13': ['rsa', 'sha3-224'],
  '2.16.840.1.101.3.4.3.14': ['rsa', 'sha3-256'],
  '2.16.840.1.101.3.4.3.15': ['rsa', 'sha3-384'],
  '2.16.840.1.101.3.4.3.16': ['rsa', 'sha3-512'],
  '1.2.840.10045.4.1': ['ecdsa', 'sha1'],
  '1.2.840.10045.4.3.1': ['ecdsa', 'sha224'],
  '1.2.840.10045.4.3.2': ['ecdsa', 'sha256'],
  '1.2.840.10045.4.3.3': ['ecdsa', 'sha384'],
  '1.2.840.10045.4.3.4': ['ecdsa', 'sha512'],
  '2.16.840.1.101.3.4.3.9': ['ecdsa', 'sha3-224'],
  '2.16.840.1.101.3.4.3.10': ['ecdsa', 'sha3-256'],
  '2.16.840.1.101.3.4.3.11': ['ecdsa', 'sha3-384'],
  '2.16.840.1.101.3.4.3.12': ['ecdsa', 'sha3-512'],
  '1.2.840.10040.4.3': ['dsa', 'sha1'],
  '2.16.840.1.101.3.4.3.1': ['dsa', 'sha224'],
  '2.16.840.1.101.3.4.3.2': ['dsa', 'sha256'],
  '1.3.101.112': ['eddsa', null],
  '1.3.101.113': ['eddsa', null],
};

/** Nama sidik jari dari OID-nya. Sebagian pembuat keliru menulis OID tanda tangan (mis. sha256WithRSA) di tempat ini. */
const digestNameOf = (oid) => DIGEST_BY_OID[oid] || SIGNATURE_BY_OID[oid]?.[1] || null;
const DIGEST_LABEL = (name) => String(name || '').toUpperCase().replace(/^SHA(\d{3})$/, 'SHA-$1').replace(/^SHA1$/, 'SHA-1');
const WEAK_DIGESTS = new Set(['md5', 'sha1', 'ripemd160']);

class UnsupportedAlgorithm extends Error {}

function readAlgorithm(node) {
  const [oid, params] = node.children;
  return { oid: oid.oid(), params: params || null };
}

function createHash(name) {
  try {
    return crypto.createHash(name);
  } catch {
    throw new UnsupportedAlgorithm(`Algoritme sidik jari ${DIGEST_LABEL(name)} tidak didukung di komputer ini.`);
  }
}

const hashOf = (name, ...parts) => {
  const h = createHash(name);
  for (const p of parts) h.update(p);
  return h.digest();
};

/** Kunci publik dari SubjectPublicKeyInfo. Kunci bertanda RSASSA-PSS dibaca sebagai RSA biasa (BoringSSL menolaknya). */
function publicKeyFromSpki(spki) {
  const node = readAsn1(spki);
  const alg = readAlgorithm(node.children[0]);
  if (alg.oid === OID.rsaPss) {
    spki = der.seq(der.alg(OID.rsa, der.null()), node.children[1].raw);
  }
  try {
    return { key: crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), pssOnly: alg.oid === OID.rsaPss };
  } catch {
    throw new UnsupportedAlgorithm('Jenis kunci sertifikat ini tidak didukung di komputer ini.');
  }
}

/** Uraikan AlgorithmIdentifier tanda tangan. `digestName` dipakai bila OID-nya tidak menyebut sidik jari. */
function describeSignatureAlgorithm({ oid, params }, digestName) {
  if (oid === OID.rsaPss) {
    let hash = 'sha1';
    let mgfHash = null;
    let saltLength = 20;
    for (const c of params ? params.children : []) {
      const inner = c.children[0];
      if (c.isCtx(0)) hash = DIGEST_BY_OID[readAlgorithm(inner).oid];
      if (c.isCtx(1)) mgfHash = DIGEST_BY_OID[readAlgorithm(readAlgorithm(inner).params).oid];
      if (c.isCtx(2)) saltLength = inner.int();
    }
    if (!hash || (mgfHash || 'sha1') !== hash) throw new UnsupportedAlgorithm('Parameter RSASSA-PSS pada tanda tangan ini tidak didukung.');
    return { family: 'rsa-pss', digest: hash, saltLength };
  }
  if (SIGNATURE_BY_OID[oid]) return { family: SIGNATURE_BY_OID[oid][0], digest: SIGNATURE_BY_OID[oid][1] };
  if (oid === OID.rsa) return { family: 'rsa', digest: digestName };
  if (oid === OID.ecPublicKey) return { family: 'ecdsa', digest: digestName };
  if (oid === '1.2.840.10040.4.1') return { family: 'dsa', digest: digestName };
  throw new UnsupportedAlgorithm(`Algoritme tanda tangan ${oid} tidak didukung.`);
}

const algorithmLabel = ({ family, digest }) =>
  ({ rsa: 'RSA', 'rsa-pss': 'RSA-PSS', ecdsa: 'ECDSA', dsa: 'DSA', eddsa: 'EdDSA' })[family] + (digest ? ` ${DIGEST_LABEL(digest)}` : '');

/** Periksa nilai tanda tangan atas gabungan `parts`. */
function verifySignatureValue({ spki, algorithm, digestName, parts, signature }) {
  const alg = describeSignatureAlgorithm(algorithm, digestName);
  const { key } = publicKeyFromSpki(spki);
  if (alg.family === 'eddsa') return crypto.verify(null, Buffer.concat(parts), key, signature);
  let verifier;
  try {
    verifier = crypto.createVerify(alg.digest);
  } catch {
    throw new UnsupportedAlgorithm(`Algoritme tanda tangan ${algorithmLabel(alg)} tidak didukung di komputer ini.`);
  }
  for (const p of parts) verifier.update(p);
  try {
    return alg.family === 'rsa-pss'
      ? verifier.verify({ key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: alg.saltLength }, signature)
      : verifier.verify(key, signature);
  } catch {
    return false; // panjang atau bentuk nilai tanda tangan tidak cocok dengan kunci
  }
}

// ============================================================================
// 3. SERTIFIKAT X.509
// ============================================================================
const DN_SHORT = {
  '2.5.4.3': 'CN',
  '2.5.4.4': 'SN',
  '2.5.4.5': 'SERIALNUMBER',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.9': 'STREET',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.4.12': 'T',
  '2.5.4.42': 'GN',
  '2.5.4.97': 'organizationIdentifier',
  '1.2.840.113549.1.9.1': 'E',
  '0.9.2342.19200300.100.1.1': 'UID',
  '0.9.2342.19200300.100.1.25': 'DC',
};
const KEY_USAGE_BITS = ['digitalSignature', 'nonRepudiation', 'keyEncipherment', 'dataEncipherment', 'keyAgreement', 'keyCertSign', 'cRLSign', 'encipherOnly', 'decipherOnly'];
const EKU_NAMES = {
  '1.3.6.1.5.5.7.3.1': 'serverAuth',
  '1.3.6.1.5.5.7.3.2': 'clientAuth',
  '1.3.6.1.5.5.7.3.3': 'codeSigning',
  '1.3.6.1.5.5.7.3.4': 'emailProtection',
  '1.3.6.1.5.5.7.3.8': 'timeStamping',
  '1.3.6.1.5.5.7.3.9': 'OCSPSigning',
  '1.3.6.1.5.5.7.3.36': 'documentSigning',
  '1.3.6.1.4.1.311.10.3.12': 'documentSigning',
  '1.2.840.113583.1.1.5': 'adobePdfSigning',
  '2.5.29.37.0': 'any',
};

function readName(node) {
  const attrs = [];
  for (const rdn of node.children) {
    for (const pair of rdn.children) {
      const oid = pair.children[0].oid();
      attrs.push({ key: DN_SHORT[oid] || oid, value: pair.children[1].text().trim() });
    }
  }
  return attrs;
}

const dnText = (attrs) => attrs.map((a) => `${a.key}=${a.value}`).join(', ');
const dnValue = (attrs, key) => attrs.find((a) => a.key === key)?.value || '';

function parseCertificate(bytes) {
  const root = readAsn1(bytes);
  const [tbs, sigAlg, sig] = root.children;
  let i = tbs.children[0].isCtx(0) ? 1 : 0;
  const [serial, , issuer, validity, subject, spki] = tbs.children.slice(i, i + 6);
  i += 6;
  const ext = new Map();
  for (const extra of tbs.children.slice(i)) {
    if (!extra.isCtx(3)) continue;
    for (const e of extra.children[0].children) {
      const value = e.children[e.children.length - 1].octets();
      ext.set(e.children[0].oid(), value);
    }
  }
  const readExt = (oid, fn, fallback) => {
    if (!ext.has(oid)) return fallback;
    try {
      return fn(readAsn1(ext.get(oid)));
    } catch {
      return fallback;
    }
  };
  const basic = readExt(
    '2.5.29.19',
    (n) => ({
      ca: n.children[0]?.isUniversal(1) ? n.children[0].body[0] !== 0 : false,
      pathLength: n.children.find((c) => c.isUniversal(2))?.int() ?? Infinity,
    }),
    null
  );
  const cert = {
    der: Buffer.from(root.raw),
    tbs: tbs.raw,
    serial: serial.body,
    issuerRaw: issuer.raw,
    subjectRaw: subject.raw,
    issuer: readName(issuer),
    subject: readName(subject),
    notBefore: validity.children[0].time(),
    notAfter: validity.children[1].time(),
    spki: spki.raw,
    signatureAlgorithm: readAlgorithm(sigAlg),
    signature: sig.body.subarray(1),
    isCA: Boolean(basic?.ca),
    pathLength: basic?.pathLength ?? Infinity,
    keyUsage: readExt('2.5.29.15', (n) => {
      const bytesOf = n.body.subarray(1);
      return KEY_USAGE_BITS.filter((_, bit) => (bytesOf[bit >> 3] ?? 0) & (0x80 >> (bit & 7)));
    }, null),
    extKeyUsage: readExt('2.5.29.37', (n) => n.children.map((c) => EKU_NAMES[c.oid()] || c.oid()), null),
    ski: readExt('2.5.29.14', (n) => n.octets().toString('hex'), ''),
    aki: readExt('2.5.29.35', (n) => n.children.find((c) => c.isCtx(0))?.body.toString('hex') || '', ''),
    altEmail: readExt('2.5.29.17', (n) => n.children.find((c) => c.isCtx(1))?.body.toString('latin1') || '', ''),
  };
  cert.selfIssued = cert.issuerRaw.equals(cert.subjectRaw);
  return cert;
}

function tryParseCertificate(bytes) {
  try {
    return parseCertificate(bytes);
  } catch {
    return null;
  }
}

function keyLabel(spki) {
  try {
    const { key } = publicKeyFromSpki(spki);
    const d = key.asymmetricKeyDetails || {};
    if (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') return `RSA ${d.modulusLength} bit`;
    if (key.asymmetricKeyType === 'ec') return `ECDSA ${({ prime256v1: 'P-256', secp384r1: 'P-384', secp521r1: 'P-521' })[d.namedCurve] || d.namedCurve}`;
    return String(key.asymmetricKeyType || '').toUpperCase();
  } catch {
    return 'tidak dikenal';
  }
}

const isSignedBy = (cert, issuer) => {
  try {
    return verifySignatureValue({ spki: issuer.spki, algorithm: cert.signatureAlgorithm, parts: [cert.tbs], signature: cert.signature });
  } catch {
    return false;
  }
};

const isSelfSigned = (cert) => cert.selfIssued && isSignedBy(cert, cert);
const isValidAt = (cert, at) => at >= cert.notBefore && at <= cert.notAfter;
const canSignDocuments = (cert) => !cert.keyUsage || cert.keyUsage.includes('digitalSignature') || cert.keyUsage.includes('nonRepudiation');
/** Sertifikat khusus situs web, stempel waktu, atau OCSP bukan identitas penanda tangan dokumen. */
const isMeantForDocuments = ({ extKeyUsage }) =>
  !extKeyUsage ||
  extKeyUsage.some((u) => ['emailProtection', 'codeSigning', 'documentSigning', 'adobePdfSigning', 'any'].includes(u)) ||
  !extKeyUsage.some((u) => ['serverAuth', 'timeStamping', 'OCSPSigning'].includes(u));
const colonHex = (hex) => hex.toUpperCase().match(/.{2}/g).join(':');

/** Ringkasan sertifikat untuk UI. Kunci lama (subjectCN … fingerprintSha256) dipertahankan. */
function certificateInfo(cert) {
  const now = new Date();
  const selfSigned = isSelfSigned(cert);
  return {
    subjectCN: dnValue(cert.subject, 'CN') || dnValue(cert.subject, 'O') || '(Tanpa Nama)',
    organization: dnValue(cert.subject, 'O'),
    organizationalUnit: dnValue(cert.subject, 'OU'),
    country: dnValue(cert.subject, 'C'),
    email: dnValue(cert.subject, 'E') || cert.altEmail,
    issuerCN: dnValue(cert.issuer, 'CN') || dnValue(cert.issuer, 'O') || (selfSigned ? 'Self-Signed' : '(Tanpa Nama)'),
    serialNumber: cert.serial.toString('hex'),
    validFrom: cert.notBefore.toISOString(),
    validTo: cert.notAfter.toISOString(),
    isExpired: !isValidAt(cert, now),
    fingerprintSha256: colonHex(hashOf('sha256', cert.der).toString('hex')),
    fingerprintSha1: colonHex(hashOf('sha1', cert.der).toString('hex')),
    subjectDN: dnText(cert.subject),
    issuerDN: dnText(cert.issuer),
    keyAlgorithm: keyLabel(cert.spki),
    keyUsage: cert.keyUsage,
    extendedKeyUsage: cert.extKeyUsage,
    isSelfSigned: selfSigned,
    isCA: cert.isCA,
    canSign: canSignDocuments(cert),
  };
}

/**
 * Susun rantai dari sertifikat `leaf` ke atas memakai kumpulan sertifikat `pool`. Otoritas yang
 * ditandatangani silang punya lebih dari satu jalur; yang dipilih adalah jalur yang berakhir di
 * jangkar kepercayaan, atau yang terpanjang bila tidak ada.
 */
function buildChain(leaf, pool, isAnchor = () => false) {
  let best = [leaf];
  let budget = 64;
  const walk = (chain) => {
    const top = chain[chain.length - 1];
    if (chain.length > best.length) best = chain;
    if (isAnchor(top)) {
      best = chain;
      return true;
    }
    if (chain.length >= 12 || isSelfSigned(top)) return false;
    const issuers = pool
      .filter((c) => c.subjectRaw.equals(top.issuerRaw) && !chain.some((x) => x.der.equals(c.der)))
      .sort((a, b) => Number(b.ski === top.aki) - Number(a.ski === top.aki));
    for (const issuer of issuers) {
      if (budget-- <= 0) return false;
      if (isSignedBy(top, issuer) && walk([...chain, issuer])) return true;
    }
    return false;
  };
  walk([leaf]);
  return best;
}

// ---------------------------------------------------------------------------
// Kepercayaan: penyimpanan sertifikat Windows bila tersedia, daftar bawaan Node, dan PSrE Induk Indonesia.
// ---------------------------------------------------------------------------
let systemRoots = null;

function loadSystemRoots() {
  if (!systemRoots) {
    const pems = new Set(tls.rootCertificates);
    try {
      for (const pem of tls.getCACertificates?.('system') || []) pems.add(pem);
    } catch {
      // Penyimpanan Windows tidak terbaca: cukup daftar bawaan.
    }
    systemRoots = [...pems].flatMap(certificatesFromPem);
  }
  return systemRoots;
}

let nationalSource = require('./psre-indonesia');
let national = null;

/**
 * Sertifikat induk Indonesia dan penerbit di bawahnya: { roots, issuers: [{ cert, label }], withdrawn: nomor seri → tanggal }.
 * Hanya `roots` yang menjadi jangkar. Sertifikat yang sidik jarinya tidak cocok dengan daftarnya dianggap tidak ada.
 */
function nationalAuthorities() {
  if (!national) {
    const load = ({ pem, sha256, label = '' }) => certificatesFromPem(pem).filter((cert) => fingerprintOf(cert) === sha256).map((cert) => ({ cert, label }));
    national = {
      roots: load(nationalSource.root).map(({ cert }) => cert),
      issuers: nationalSource.issuers.flatMap(load),
      withdrawn: new Map(nationalSource.withdrawn.map(({ serial, since }) => [plainSerial(serial), new Date(since)])),
    };
  }
  return national;
}

/** Ganti daftar bawaan dengan induk dan penerbit buatan sendiri; hanya untuk pengujian. */
function useNationalSource(source) {
  nationalSource = source || require('./psre-indonesia');
  national = null;
}

const plainSerial = (hex) => hex.toLowerCase().replace(/^(00)+(?=..)/, '');
const knownRoots = () => [...loadSystemRoots(), ...nationalAuthorities().roots];
/** Penerbit yang hanya menyambung rantai bila dokumen atau penyimpanan sertifikatnya tidak lengkap; tidak dipercaya dengan sendirinya. */
const linkingIssuers = () => nationalAuthorities().issuers.map(({ cert }) => cert);
/** Kapan PSrE Induk Indonesia mencabut penerbit ini, atau undefined. */
function withdrawnSince({ issuerRaw, serial }) {
  const { roots, withdrawn } = nationalAuthorities();
  return roots.some((root) => root.subjectRaw.equals(issuerRaw)) ? withdrawn.get(plainSerial(serial.toString('hex'))) : undefined;
}

function certificatesFromPem(text) {
  const out = [];
  for (const m of String(text).matchAll(/-----BEGIN (?:TRUSTED |X509 )?CERTIFICATE-----([\s\S]*?)-----END/g)) {
    const cert = tryParseCertificate(Buffer.from(m[1].replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'));
    if (cert) out.push(cert);
  }
  return out;
}

/** Baca .cer/.crt/.pem/.p7b berisi satu atau beberapa sertifikat publik. */
function readCertificateFile(filePath) {
  const bytes = readUserFile(filePath, 'File sertifikat', 'CERT_NOT_FOUND');
  const text = bytes.toString('latin1'); // dicari di seluruh isi: OpenSSL menulis keterangan berhalaman-halaman sebelum sertifikatnya
  if (/-----BEGIN (TRUSTED |X509 )?CERTIFICATE/.test(text)) return certificatesFromPem(text);
  const pem = /-----BEGIN PKCS7-----([\s\S]*?)-----END/.exec(text);
  const raw = pem ? Buffer.from(pem[1], 'base64') : bytes;
  const cert = tryParseCertificate(raw);
  if (cert) return [cert];
  try {
    return parseCms(raw).certificates;
  } catch {
    return [];
  }
}

const fingerprintOf = (cert) => hashOf('sha256', cert.der).toString('hex');
const normalizeFingerprint = (text) => String(text || '').toLowerCase().replace(/[^0-9a-f]/g, '');

/**
 * Nilai kepercayaan identitas pada waktu `at`. `purpose` = EKU yang wajib ada (mis. stempel waktu),
 * `event` = kejadian pada waktu itu untuk kalimat masa berlaku (mis. "dokumen ditandatangani").
 * status: 'trusted' | 'self-signed' | 'untrusted-issuer' | 'expired' | 'invalid-chain' | 'wrong-usage' | 'withdrawn-issuer'
 * psre: penerbit di bawah PSrE Induk Indonesia yang menerbitkannya, atau ''
 */
function evaluateTrust(leaf, pool, options) {
  const verdict = judgeTrust(leaf, pool, options);
  return { ...verdict, psre: verdict.trusted ? nationalIssuerOf(leaf, pool, options) : '' };
}

/**
 * Nama penerbit yang terdaftar di PSrE Induk Indonesia. Dinilai tersendiri dengan sertifikat induk itu sebagai satu-satunya jangkar,
 * supaya hanya terisi bila rantainya sungguh terbukti sampai ke sana, apa pun yang juga dipercayai pengguna.
 */
function nationalIssuerOf(leaf, pool, { at, purpose, trustedCerts = [] }) {
  const { roots, issuers } = nationalAuthorities();
  // Penerbit yang diimpor pengguna di sini hanya penyambung: penerbit resmi yang lebih baru dari daftar bawaan tetap dikenali.
  const { trusted, chain } = judgeTrust(leaf, [...pool, ...trustedCerts], { at, purpose, trustedCerts: roots, useSystemRoots: false });
  if (!trusted || chain.length < 3) return '';
  const issuer = chain[chain.length - 2];
  return issuers.find(({ cert }) => cert.der.equals(issuer.der))?.label || [certName(issuer), dnValue(issuer.subject, 'O')].filter(Boolean).join(', ');
}

function judgeTrust(leaf, pool, { at, trustedCerts = [], trustedFingerprints = [], useSystemRoots = true, purpose = null, event = '' }) {
  const trustedKeys = new Set([...trustedFingerprints.map(normalizeFingerprint), ...trustedCerts.map(fingerprintOf)].filter(Boolean));
  const roots = useSystemRoots ? knownRoots() : [];
  const pinned = (c) => trustedKeys.has(fingerprintOf(c));
  const isAnchor = (c) => pinned(c) || roots.some((r) => r.der.equals(c.der));
  const chain = buildChain(leaf, [...trustedCerts, ...roots, ...pool, ...linkingIssuers()], isAnchor);
  const top = chain[chain.length - 1];
  const result = (status, detail) => ({ status, trusted: status === 'trusted', detail, chain });

  if (!isValidAt(leaf, at)) {
    const ended = at > leaf.notAfter;
    const reason = ended ? `sudah kedaluwarsa sejak ${dateOnly(leaf.notAfter)}` : `baru berlaku mulai ${dateOnly(leaf.notBefore)}`;
    return result('expired', `Sertifikat ${reason}${event ? `, ${ended ? 'sebelum' : 'sesudah'} ${event}` : ''}.`);
  }
  const suitable = purpose ? leaf.extKeyUsage?.includes(purpose) : canSignDocuments(leaf) && isMeantForDocuments(leaf);
  if (!suitable) return result('wrong-usage', `Sertifikat ini tidak diterbitkan untuk ${purpose ? 'membuat stempel waktu' : 'menandatangani dokumen'}.`);
  if (pinned(leaf)) return result('trusted', 'Sertifikat ini ada di daftar yang Anda percayai.');
  if (isSelfSigned(leaf) && !isAnchor(leaf)) return result('self-signed', 'Sertifikat dibuat sendiri, bukan diterbitkan otoritas sertifikat.');
  if (!isAnchor(top)) return result('untrusted-issuer', `Penerbit "${certIssuerName(top)}" tidak ada di daftar otoritas tepercaya komputer ini.`);
  const cancelled = chain.slice(1).find(withdrawnSince);
  if (cancelled) return result('withdrawn-issuer', `Sertifikat penerbit "${certName(cancelled)}" sudah dicabut PSrE Induk Indonesia sejak ${dateOnly(withdrawnSince(cancelled))}.`);
  // Jangkar dipercaya apa adanya; perantara di bawahnya harus benar-benar otoritas sertifikat.
  const intermediates = chain.slice(1, -1);
  const servesPurpose = (c) => (purpose ? !c.extKeyUsage || c.extKeyUsage.some((u) => u === purpose || u === 'any') : isMeantForDocuments(c));
  const bad = intermediates.find((c, i) => !c.isCA || (c.keyUsage && !c.keyUsage.includes('keyCertSign')) || c.pathLength < i || !servesPurpose(c));
  if (bad) return result('invalid-chain', `"${certName(bad)}" bukan otoritas sertifikat yang sah untuk rantai ini.`);
  // Penerbit yang diimpor pengguna boleh menjadi jangkar, tetapi masa berlakunya tetap dihitung kecuali ia sertifikat induk.
  const expired = chain.slice(1).find((c) => !isValidAt(c, at) && (c !== top || !isSelfSigned(c)));
  if (expired) return result('expired', `Sertifikat penerbit "${certName(expired)}" tidak berlaku ${event ? `ketika ${event}` : 'saat ini'}.`);
  return result('trusted', `Diterbitkan oleh otoritas tepercaya "${certName(top)}".`);
}

/** Bagian penilaian yang dikirim ke layar. */
const trustReport = ({ status, trusted, detail, psre }) => ({ status, trusted, detail, psre });

const certName = (cert) => dnValue(cert.subject, 'CN') || dnValue(cert.subject, 'O') || dnText(cert.subject);
const certIssuerName = (cert) => dnValue(cert.issuer, 'CN') || dnValue(cert.issuer, 'O') || dnText(cert.issuer);
const dateOnly = (d) => d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });

// ============================================================================
// 4. PKCS#12 (.p12 / .pfx)
// ============================================================================
/** KDF PKCS#12 (RFC 7292 lampiran B.2). `id`: 1 = kunci, 2 = IV, 3 = MAC. */
function pkcs12Kdf(hashName, password, salt, id, iterations, length) {
  const v = /^sha(384|512)/.test(hashName) ? 128 : 64;
  const stretch = (src) => {
    const out = Buffer.alloc(src.length ? v * Math.ceil(src.length / v) : 0);
    for (let i = 0; i < out.length; i++) out[i] = src[i % src.length];
    return out;
  };
  const D = Buffer.alloc(v, id);
  const I = Buffer.concat([stretch(salt), stretch(password)]);
  const chunks = [];
  for (let got = 0; got < length; ) {
    let a = hashOf(hashName, D, I);
    for (let i = 1; i < iterations; i++) a = hashOf(hashName, a);
    chunks.push(a);
    got += a.length;
    if (got >= length) break;
    for (let j = 0; j < I.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) {
        carry += I[j + k] + a[k % a.length];
        I[j + k] = carry & 0xff;
        carry >>= 8;
      }
    }
  }
  return Buffer.concat(chunks).subarray(0, length);
}

function rc4(key, data) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function rc2Decrypt(key, effectiveBits, iv, data) {
  const forge = require('node-forge');
  const cipher = forge.rc2.createDecryptionCipher(key.toString('latin1'), effectiveBits);
  cipher.start(iv.toString('latin1'));
  cipher.update(forge.util.createBuffer(data.toString('latin1')));
  if (!cipher.finish()) throw new Error('RC2: padding salah');
  return Buffer.from(cipher.output.getBytes(), 'latin1');
}

function cbcDecrypt(name, key, iv, data) {
  const d = crypto.createDecipheriv(name, key, iv);
  return Buffer.concat([d.update(data), d.final()]);
}

const PKCS12_PBE = {
  '1.2.840.113549.1.12.1.1': { cipher: 'rc4', keyLength: 16 },
  '1.2.840.113549.1.12.1.2': { cipher: 'rc4', keyLength: 5 },
  '1.2.840.113549.1.12.1.3': { cipher: '3des', keyLength: 24 },
  '1.2.840.113549.1.12.1.4': { cipher: '3des', keyLength: 16 },
  '1.2.840.113549.1.12.1.5': { cipher: 'rc2', keyLength: 16 },
  '1.2.840.113549.1.12.1.6': { cipher: 'rc2', keyLength: 5 },
};
const HMAC_BY_OID = {
  '1.2.840.113549.2.7': 'sha1',
  '1.2.840.113549.2.8': 'sha224',
  '1.2.840.113549.2.9': 'sha256',
  '1.2.840.113549.2.10': 'sha384',
  '1.2.840.113549.2.11': 'sha512',
  '1.2.840.113549.2.13': 'sha512-256',
};
const CBC_BY_OID = {
  '2.16.840.1.101.3.4.1.2': ['aes-128-cbc', 16],
  '2.16.840.1.101.3.4.1.22': ['aes-192-cbc', 24],
  '2.16.840.1.101.3.4.1.42': ['aes-256-cbc', 32],
  '1.2.840.113549.3.7': ['des-ede3-cbc', 24],
};

/** Batas wajar agar file yang disusun jahat tidak membuat aplikasi menghitung tanpa henti. */
const MAX_KDF_ITERATIONS = 10_000_000;
function checkedIterations(node) {
  const n = node.int();
  if (n < 1 || n > MAX_KDF_ITERATIONS) throw new Error('PKCS#12: jumlah iterasi tidak wajar');
  return n;
}

function deriveWithKdf(kdf, passwordBytes, keyLength) {
  const p = kdf.params.children;
  if (kdf.oid === OID.pbkdf2) {
    const prf = p.slice(2).find((c) => c.isUniversal(16));
    const hash = prf ? HMAC_BY_OID[readAlgorithm(prf).oid] : 'sha1';
    if (!hash) throw new UnsupportedAlgorithm('PRF PBKDF2 pada file sertifikat tidak didukung.');
    return crypto.pbkdf2Sync(passwordBytes, p[0].octets(), checkedIterations(p[1]), keyLength, hash);
  }
  if (kdf.oid === OID.scrypt) {
    const [N, r, q] = [p[1].int(), p[2].int(), p[3].int()];
    if (N * r > 2 ** 22 || q > 16) throw new UnsupportedAlgorithm('Enkripsi file sertifikat ini membutuhkan memori yang tidak wajar, jadi tidak dibuka.');
    return crypto.scryptSync(passwordBytes, p[0].octets(), keyLength, { N, r, p: q, maxmem: 256 * N * r + 1024 * 1024 });
  }
  throw new UnsupportedAlgorithm('Metode enkripsi file sertifikat ini tidak didukung.');
}

/** Dekripsi data ber-enkripsi password (PBES2 atau PBE khas PKCS#12). */
function decryptWithPassword(algorithm, data, password) {
  if (algorithm.oid === OID.pbes2) {
    const [kdfNode, encNode] = algorithm.params.children;
    const kdf = readAlgorithm(kdfNode);
    const enc = readAlgorithm(encNode);
    const spec = CBC_BY_OID[enc.oid];
    if (!spec) throw new UnsupportedAlgorithm('Metode enkripsi file sertifikat ini tidak didukung.');
    // RFC 7292 meminta UTF-8, tetapi sebagian pembuat memakai Latin-1 atau BMP untuk huruf non-ASCII.
    const encodings = [Buffer.from(password, 'utf8')];
    if (/[^\x00-\x7f]/.test(password)) encodings.push(Buffer.from(password, 'latin1'), Buffer.concat([bmpBytes(password), Buffer.alloc(2)]));
    let lastError = null;
    for (const pw of encodings) {
      try {
        const out = cbcDecrypt(spec[0], deriveWithKdf(kdf, pw, spec[1]), enc.params.octets(), data);
        readAsn1(out);
        return out;
      } catch (err) {
        if (err instanceof UnsupportedAlgorithm) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }
  const pbe = PKCS12_PBE[algorithm.oid];
  if (!pbe) throw new UnsupportedAlgorithm('Metode enkripsi file sertifikat ini tidak didukung.');
  const salt = algorithm.params.children[0].octets();
  const iterations = checkedIterations(algorithm.params.children[1]);
  const pw = Buffer.concat([bmpBytes(password), Buffer.alloc(2)]);
  let key = pkcs12Kdf('sha1', pw, salt, 1, iterations, pbe.keyLength);
  if (pbe.cipher === 'rc4') return rc4(key, data);
  const iv = pkcs12Kdf('sha1', pw, salt, 2, iterations, 8);
  if (pbe.cipher === 'rc2') return rc2Decrypt(key, pbe.keyLength * 8, iv, data);
  if (key.length === 16) key = Buffer.concat([key, key.subarray(0, 8)]);
  return cbcDecrypt('des-ede3-cbc', key, iv, data);
}

function checkPkcs12Mac(macData, content, password) {
  const [digestInfo, saltNode, iterNode] = macData.children;
  const alg = readAlgorithm(digestInfo.children[0]);
  const expected = digestInfo.children[1].octets();
  if (alg.oid === OID.pbmac1) {
    const [kdfNode, macNode] = alg.params.children;
    const kdf = readAlgorithm(kdfNode);
    const hash = HMAC_BY_OID[readAlgorithm(macNode).oid];
    if (!hash) throw new UnsupportedAlgorithm('Metode pengaman file sertifikat ini tidak didukung.');
    const lengthNode = kdf.params.children[2];
    const keyLength = lengthNode?.isUniversal(2) ? lengthNode.int() : expected.length;
    const key = deriveWithKdf(kdf, Buffer.from(password, 'utf8'), keyLength);
    return crypto.createHmac(hash, key).update(content).digest().equals(expected);
  }
  const hash = DIGEST_BY_OID[alg.oid];
  if (!hash) throw new UnsupportedAlgorithm('Metode pengaman file sertifikat ini tidak didukung.');
  const iterations = iterNode ? checkedIterations(iterNode) : 1;
  // Password kosong ditulis berbeda-beda: dua byte nol, atau tanpa byte sama sekali.
  const candidates = [Buffer.concat([bmpBytes(password), Buffer.alloc(2)])];
  if (!password) candidates.push(Buffer.alloc(0));
  return candidates.some((pw) => {
    const key = pkcs12Kdf(hash, pw, saltNode.octets(), 3, iterations, expected.length);
    return crypto.createHmac(hash, key).update(content).digest().equals(expected);
  });
}

function privateKeyFromPkcs8(bytes) {
  const info = readAsn1(bytes);
  const alg = readAlgorithm(info.children[1]);
  if (alg.oid === OID.rsaPss) {
    bytes = der.seq(info.children[0].raw, der.alg(OID.rsa, der.null()), info.children[2].raw);
  }
  try {
    return { key: crypto.createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' }), pssOnly: alg.oid === OID.rsaPss };
  } catch {
    throw new UnsupportedAlgorithm('Jenis kunci privat di file sertifikat ini tidak didukung.');
  }
}

/** Urai PKCS#12 menjadi { keys:[{key, pssOnly, name}], certs:[cert] }. */
function parsePkcs12(bytes, password) {
  const pfx = readAsn1(bytes);
  const [, authSafe, macData] = pfx.children;
  const authType = authSafe.children[0].oid();
  if (authType !== OID.data) throw new UnsupportedAlgorithm('File sertifikat ini dilindungi kunci publik, bukan password, sehingga tidak bisa dibuka di sini.');
  const content = authSafe.children[1].children[0].octets();
  if (macData && !checkPkcs12Mac(macData, content, password)) throw new SignError('CERT_PASSWORD_WRONG', 'Password sertifikat salah.');

  const keys = [];
  const certs = [];
  const guard = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof UnsupportedAlgorithm || err instanceof SignError) throw err;
      // Tanpa MAC, dekripsi yang gagal adalah satu-satunya tanda password salah.
      throw new SignError('CERT_PASSWORD_WRONG', 'Password sertifikat salah atau isi file .pfx/.p12 rusak.');
    }
  };
  const readBags = (safe, depth = 0) => {
    for (const bag of safe.children) {
      const type = bag.children[0].oid();
      const value = bag.children[1]?.children[0];
      const attrs = bag.children[2];
      let name = '';
      for (const a of attrs?.children || []) {
        if (a.children[0].oid() === OID.friendlyName) name = a.children[1].children[0]?.text() || '';
      }
      if (type === '1.2.840.113549.1.12.10.1.1') keys.push({ ...privateKeyFromPkcs8(value.raw), name });
      else if (type === '1.2.840.113549.1.12.10.1.2') {
        const [algNode, data] = value.children;
        keys.push({ ...privateKeyFromPkcs8(guard(() => decryptWithPassword(readAlgorithm(algNode), data.octets(), password))), name });
      } else if (type === '1.2.840.113549.1.12.10.1.3' && value.children[0].oid() === OID.x509Certificate) {
        const cert = tryParseCertificate(value.children[1].children[0].octets());
        if (cert) certs.push(cert);
      } else if (type === '1.2.840.113549.1.12.10.1.6' && depth < 5) readBags(value, depth + 1);
    }
  };
  for (const info of readAsn1(content).children) {
    const type = info.children[0].oid();
    if (type === OID.data) readBags(readAsn1(info.children[1].children[0].octets()));
    else if (type === OID.encryptedData) {
      const enc = info.children[1].children[0].children[1];
      const alg = readAlgorithm(enc.children[1]);
      readBags(guard(() => readAsn1(decryptWithPassword(alg, enc.children[2].octets(), password))));
    } else throw new UnsupportedAlgorithm('File sertifikat ini dilindungi kunci publik, bukan password, sehingga tidak bisa dibuka di sini.');
  }
  return { keys, certs };
}

/** Kunci privat + sertifikat dalam satu file PEM. */
function parsePemIdentity(text, password) {
  const keys = [];
  for (const m of text.matchAll(/-----BEGIN ((?:ENCRYPTED |RSA |EC )?PRIVATE KEY)-----[\s\S]*?-----END \1-----/g)) {
    try {
      keys.push({ key: crypto.createPrivateKey({ key: m[0], passphrase: password || undefined }), pssOnly: false, name: '' });
    } catch {
      throw new SignError('CERT_PASSWORD_WRONG', 'Password kunci privat salah atau formatnya tidak didukung.');
    }
  }
  return { keys, certs: certificatesFromPem(text) };
}

/**
 * Buka identitas digital dari file. Bila ada beberapa, dipilih yang masih berlaku dan boleh
 * menandatangani, kecuali `fingerprint` menunjuk salah satunya.
 */
function loadIdentity(certPath, password = '', fingerprint = '') {
  if (!certPath || !fs.existsSync(certPath)) throw new SignError('CERT_NOT_FOUND', 'File sertifikat (.pfx / .p12) tidak ditemukan.');
  const bytes = readUserFile(certPath, 'File sertifikat', 'CERT_UNREADABLE');
  const pw = String(password ?? '');
  let parsed;
  try {
    const head = bytes.subarray(0, 65536).toString('latin1');
    parsed = /-----BEGIN [A-Z0-9 ]+-----/.test(head) ? parsePemIdentity(bytes.toString('latin1'), pw) : parsePkcs12(bytes, pw);
  } catch (err) {
    if (err instanceof SignError) throw err;
    if (err instanceof UnsupportedAlgorithm) throw new SignError('CERT_UNSUPPORTED', err.message);
    throw new SignError('CERT_INVALID', 'File ini bukan sertifikat .pfx/.p12 yang valid atau rusak.');
  }
  if (parsed.keys.length === 0) throw new SignError('CERT_NO_KEY', 'Kunci privat (private key) tidak ditemukan di dalam file sertifikat. Minta file .pfx/.p12 yang lengkap dari penerbit.');
  if (parsed.certs.length === 0) throw new SignError('CERT_INVALID', 'Sertifikat X.509 tidak ditemukan di dalam file .pfx/.p12.');

  const spkiOf = (k) => k.export({ type: 'spki', format: 'der' });
  const identities = [];
  for (const k of parsed.keys) {
    const pub = spkiOf(crypto.createPublicKey(k.key));
    const cert = parsed.certs.find((c) => {
      try {
        return spkiOf(publicKeyFromSpki(c.spki).key).equals(pub);
      } catch {
        return false;
      }
    });
    if (cert) identities.push({ privateKey: k.key, pssOnly: k.pssOnly, cert, chain: buildChain(cert, parsed.certs) });
  }
  if (identities.length === 0) throw new SignError('CERT_INVALID', 'Kunci privat di file ini tidak cocok dengan sertifikatnya.');

  const now = new Date();
  const score = (i) => Number(canSignDocuments(i.cert)) * 2 + Number(isValidAt(i.cert, now));
  const wanted = String(fingerprint || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  const chosen = wanted
    ? identities.find((i) => hashOf('sha256', i.cert.der).toString('hex') === wanted)
    : [...identities].sort((a, b) => score(b) - score(a))[0];
  if (!chosen) throw new SignError('CERT_NOT_FOUND', 'Sertifikat yang dipilih tidak ada di dalam file ini.');
  return { ...chosen, info: certificateInfo(chosen.cert), identities };
}

/**
 * Bungkus kunci + sertifikat menjadi .p12. Bawaannya AES-256 (PBES2) dengan MAC SHA-256;
 * `legacy` memakai 3DES dan SHA-1 untuk perangkat lama yang belum mengenal AES di .p12.
 */
function buildPkcs12({ privateKey, certs, password, friendlyName, legacy = false, iterations = legacy ? 10_000 : 100_000 }) {
  const pwUtf8 = Buffer.from(password, 'utf8');
  const pwBmp = Buffer.concat([bmpBytes(password), Buffer.alloc(2)]);
  const encrypt = (plain) => {
    const salt = crypto.randomBytes(16);
    if (legacy) {
      const cipher = crypto.createCipheriv('des-ede3-cbc', pkcs12Kdf('sha1', pwBmp, salt, 1, iterations, 24), pkcs12Kdf('sha1', pwBmp, salt, 2, iterations, 8));
      const algorithm = der.alg('1.2.840.113549.1.12.1.3', der.seq(der.octets(salt), der.int(iterations)));
      return { algorithm, data: Buffer.concat([cipher.update(plain), cipher.final()]) };
    }
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', crypto.pbkdf2Sync(pwUtf8, salt, iterations, 32, 'sha256'), iv);
    const kdf = der.alg(OID.pbkdf2, der.seq(der.octets(salt), der.int(iterations), der.alg('1.2.840.113549.2.9', der.null())));
    const algorithm = der.alg(OID.pbes2, der.seq(kdf, der.alg('2.16.840.1.101.3.4.1.42', der.octets(iv))));
    return { algorithm, data: Buffer.concat([cipher.update(plain), cipher.final()]) };
  };
  const attributes = der.setOf(
    der.seq(der.oid(OID.friendlyName), der.setOf(der.bmp(friendlyName))),
    der.seq(der.oid(OID.localKeyId), der.setOf(der.octets(hashOf('sha1', certs[0].der))))
  );
  const bag = (type, value, withAttributes) => der.seq(der.oid(type), der.ctx(0, value), ...(withAttributes ? [attributes] : []));

  const key = encrypt(privateKey.export({ type: 'pkcs8', format: 'der' }));
  const keySafe = der.seq(bag('1.2.840.113549.1.12.10.1.2', der.seq(key.algorithm, der.octets(key.data)), true));
  const certSafe = der.seq(
    ...certs.map((c, i) => bag('1.2.840.113549.1.12.10.1.3', der.seq(der.oid(OID.x509Certificate), der.ctx(0, der.octets(c.der))), i === 0))
  );
  const sealed = encrypt(certSafe);
  const content = der.seq(
    der.seq(
      der.oid(OID.encryptedData),
      der.ctx(0, der.seq(der.int(0), der.seq(der.oid(OID.data), sealed.algorithm, tlv(0x80, sealed.data))))
    ),
    der.seq(der.oid(OID.data), der.ctx(0, der.octets(keySafe)))
  );
  const salt = crypto.randomBytes(16);
  const macHash = legacy ? 'sha1' : 'sha256';
  const mac = crypto.createHmac(macHash, pkcs12Kdf(macHash, pwBmp, salt, 3, iterations, legacy ? 20 : 32)).update(content).digest();
  return der.seq(
    der.int(3),
    der.seq(der.oid(OID.data), der.ctx(0, der.octets(content))),
    der.seq(der.seq(der.alg(DIGEST_OID[macHash], der.null()), der.octets(mac)), der.octets(salt), der.int(iterations))
  );
}

// ============================================================================
// 5. MEMBUAT SERTIFIKAT SENDIRI
// ============================================================================
const KEY_TYPES = {
  rsa2048: ['rsa', { modulusLength: 2048 }, 'sha256'],
  rsa3072: ['rsa', { modulusLength: 3072 }, 'sha256'],
  rsa4096: ['rsa', { modulusLength: 4096 }, 'sha256'],
  p256: ['ec', { namedCurve: 'P-256' }, 'sha256'],
  p384: ['ec', { namedCurve: 'P-384' }, 'sha384'],
};

function signatureAlgorithmDer(keyType, hash) {
  if (keyType === 'rsa') return der.alg({ sha256: '1.2.840.113549.1.1.11', sha384: '1.2.840.113549.1.1.12', sha512: '1.2.840.113549.1.1.13' }[hash], der.null());
  return der.alg({ sha256: '1.2.840.10045.4.3.2', sha384: '1.2.840.10045.4.3.3', sha512: '1.2.840.10045.4.3.4' }[hash]);
}

function buildName({ commonName, organization, organizationalUnit, country, email }) {
  const rdn = (oid, value) => der.setOf(der.seq(der.oid(oid), value));
  const parts = [];
  if (country) parts.push(rdn('2.5.4.6', der.printable(country)));
  if (organization) parts.push(rdn('2.5.4.10', der.utf8(organization)));
  if (organizationalUnit) parts.push(rdn('2.5.4.11', der.utf8(organizationalUnit)));
  parts.push(rdn('2.5.4.3', der.utf8(commonName)));
  if (email) parts.push(rdn('1.2.840.113549.1.9.1', der.ia5(email)));
  return der.seq(...parts);
}

/**
 * Buat sertifikat X.509 v3. Tanpa `issuer` hasilnya ditandatangani sendiri.
 * `usage` dan `ca` dipakai pengujian untuk menyusun rantai kecil.
 */
function issueCertificate({ subject, publicKey, signerKey, hash = 'sha256', notBefore, notAfter, issuer = null, ca = false, extKeyUsage = null, email = '' }) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = (bytes) => hashOf('sha1', readAsn1(bytes).children[1].body.subarray(1));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const extension = (oid, critical, value) => der.seq(der.oid(oid), ...(critical ? [der.bool(true)] : []), der.octets(value));
  // keyUsage: bit 0-1 = digitalSignature + nonRepudiation; bit 5-6 = keyCertSign + cRLSign.
  const usageBits = ca ? der.bits(Buffer.from([0x06]), 1) : der.bits(Buffer.from([0xc0]), 6);
  const extensions = [
    extension('2.5.29.19', true, ca ? der.seq(der.bool(true)) : der.seq()),
    extension('2.5.29.15', true, usageBits),
    extension('2.5.29.14', false, der.octets(keyId(spki))),
    extension('2.5.29.35', false, der.seq(tlv(0x80, keyId(issuer ? issuer.spki : spki)))),
  ];
  if (extKeyUsage?.length) extensions.push(extension('2.5.29.37', extKeyUsage.join() === '1.3.6.1.5.5.7.3.8', der.seq(...extKeyUsage.map(der.oid))));
  if (email) extensions.push(extension('2.5.29.17', false, der.seq(tlv(0x81, Buffer.from(email, 'latin1')))));

  const algorithm = signatureAlgorithmDer(signerKey.asymmetricKeyType, hash);
  const name = buildName(subject);
  const tbs = der.seq(
    der.ctx(0, der.int(2)),
    der.int(serial),
    algorithm,
    issuer ? issuer.subjectRaw : name,
    der.seq(der.time(notBefore), der.time(notAfter)),
    name,
    spki,
    der.ctx(3, der.seq(...extensions))
  );
  return parseCertificate(der.seq(tbs, algorithm, der.bits(crypto.sign(hash, tbs, signerKey))));
}

const DAY_MS = 86400000;

/** Pengenal tujuan: proteksi email (dikenali semua pembaca), penandatanganan dokumen (RFC 9336 dan Microsoft). */
const DOCUMENT_SIGNING_EKU = ['1.3.6.1.5.5.7.3.4', '1.3.6.1.5.5.7.3.36', '1.3.6.1.4.1.311.10.3.12'];

async function generateSelfSignedP12(payload) {
  const {
    commonName = '',
    organization = '',
    organizationalUnit = '',
    country = 'ID',
    email = '',
    validityDays = 365 * 3,
    password = '',
    outputPath = null,
    keyType = 'rsa2048',
    encryption = 'aes256',
  } = payload || {};
  try {
    const clean = (v) => String(v ?? '').trim();
    const subject = {
      commonName: clean(commonName),
      organization: clean(organization),
      organizationalUnit: clean(organizationalUnit),
      country: clean(country).toUpperCase(),
      email: clean(email),
    };
    if (!subject.commonName) throw new SignError('INVALID_INPUT', 'Masukkan Nama Lengkap (Common Name) untuk sertifikat.');
    if (!password || String(password).length < 4) throw new SignError('INVALID_INPUT', 'Password sertifikat minimal 4 karakter.');
    if (!outputPath) throw new SignError('INVALID_INPUT', 'Tentukan lokasi penyimpanan file sertifikat (.p12).');
    if (subject.country && !/^[A-Z]{2}$/.test(subject.country)) throw new SignError('INVALID_INPUT', 'Kode negara harus 2 huruf, misalnya ID.');
    if (subject.email && !/^[\x21-\x7e]+@[\x21-\x7e]+$/.test(subject.email)) throw new SignError('INVALID_INPUT', 'Alamat email tidak valid.');
    const spec = KEY_TYPES[keyType];
    if (!spec) throw new SignError('INVALID_INPUT', `Jenis kunci "${keyType}" tidak dikenal. Pilihan: ${Object.keys(KEY_TYPES).join(', ')}.`);

    if (!['aes256', '3des'].includes(encryption)) throw new SignError('INVALID_INPUT', `Enkripsi "${encryption}" tidak dikenal. Pilihan: aes256 atau 3des.`);

    const days = finiteOr(validityDays, 1095);
    if (days < 1 || days > 365 * 30) throw new SignError('INVALID_INPUT', 'Masa berlaku sertifikat harus antara 1 hari dan 30 tahun (10950 hari).');
    const { publicKey, privateKey } = await generateKeyPair(spec[0], spec[1]);
    const cert = issueCertificate({
      subject,
      publicKey,
      signerKey: privateKey,
      hash: spec[2],
      notBefore: new Date(Date.now() - 60000),
      notAfter: new Date(Date.now() + days * DAY_MS),
      extKeyUsage: DOCUMENT_SIGNING_EKU,
      email: subject.email,
    });
    const bytes = buildPkcs12({ privateKey, certs: [cert], password: String(password), friendlyName: subject.commonName, legacy: encryption === '3des' });
    const saved = saveResult(outputPath, '', bytes);
    return { ok: true, ...saved, certInfo: loadIdentity(outputPath, password).info };
  } catch (err) {
    return friendlyFailure(err, 'Sertifikat digital gagal dibuat. Coba lagi dengan jenis kunci lain.');
  }
}

async function inspectCertificate(payload) {
  const { certPath, password = '', trustedCertPaths = [], trustedFingerprints = [] } = payload || {};
  try {
    const identity = loadIdentity(certPath, password);
    assertSigningKey(identity);
    const warnings = certificateWarnings(identity.cert);
    const trust = evaluateTrust(identity.cert, identity.chain, { at: new Date(), ...loadUserTrust(trustedCertPaths, trustedFingerprints, warnings) });
    return {
      ok: true,
      certInfo: identity.info,
      chain: trust.chain.map(certificateInfo),
      trust: trustReport(trust),
      identities: identity.identities.map((i) => certificateInfo(i.cert)),
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    return friendlyFailure(err, 'Sertifikat ini gagal dibaca. Minta file .pfx/.p12 yang baru dari penerbitnya.');
  }
}

function certificateWarnings(cert) {
  const out = [];
  const now = new Date();
  if (now > cert.notAfter) out.push(`Sertifikat sudah kedaluwarsa sejak ${dateOnly(cert.notAfter)}.`);
  else if (now < cert.notBefore) out.push(`Sertifikat baru berlaku mulai ${dateOnly(cert.notBefore)}.`);
  else if (cert.notAfter - now < 30 * DAY_MS) out.push(`Sertifikat akan kedaluwarsa pada ${dateOnly(cert.notAfter)}.`);
  if (!canSignDocuments(cert) || !isMeantForDocuments(cert)) out.push('Sertifikat ini tidak diterbitkan untuk menandatangani dokumen, sehingga pembaca PDF bisa menolaknya.');
  const bits = /^RSA (\d+)/.exec(keyLabel(cert.spki));
  if (bits && +bits[1] < 2048) out.push(`Kunci RSA ${bits[1]} bit tergolong lemah; gunakan minimal 2048 bit.`);
  return out;
}

/** Daftar kepercayaan dari pengguna. Butir yang tidak bisa dipakai dilaporkan, tetapi tidak menghentikan pemeriksaan dokumen. */
function loadUserTrust(certPaths, fingerprints, warnings) {
  const trustedCerts = [];
  for (const file of asList(certPaths)) {
    const name = path.basename(String(file));
    try {
      const found = readCertificateFile(file);
      if (!found.length) warnings.push(`File "${name}" tidak berisi sertifikat, jadi tidak dipakai sebagai otoritas tepercaya.`);
      trustedCerts.push(...found);
    } catch (err) {
      passOutOfMemory(err);
      warnings.push(`File sertifikat tepercaya "${name}" tidak bisa dibaca, jadi tidak dipakai.`);
    }
  }
  const trustedFingerprints = asList(fingerprints).filter((text) => {
    const usable = normalizeFingerprint(text).length === 64;
    if (!usable) warnings.push(`Sidik jari tepercaya "${text}" bukan SHA-256, jadi tidak dipakai.`);
    return usable;
  });
  return { trustedCerts, trustedFingerprints };
}

// ---------------------------------------------------------------------------
// Penerbit yang diimpor pengguna: satu salinan per sertifikat di folder data aplikasi, bernama sidik jarinya. Disalin supaya
// tetap terpakai sesudah file asalnya dipindahkan atau USB-nya dicabut. Penyimpanan sertifikat Windows tidak disentuh.
// ---------------------------------------------------------------------------
const ISSUER_FILE = /^[0-9a-f]{64}\.cer$/;

function issuerPath(name = '') {
  const dir = process.env.PDFPRO_ISSUERS_DIR;
  if (!dir) throw new SignError('NO_STORE', 'Tempat menyimpan penerbit yang diimpor tidak tersedia. Mulai ulang aplikasi, lalu coba lagi.');
  return path.join(dir, name);
}

/** Sertifikat penerbit di sebuah file. Sertifikat pribadi yang ikut di dalamnya dilewati: memercayainya sebagai penerbit tidak ada artinya. */
function readIssuerFile(filePath) {
  const found = readCertificateFile(filePath);
  const name = path.basename(String(filePath));
  if (!found.length) throw new SignError('CERT_INVALID', `"${name}" tidak berisi sertifikat yang bisa dibaca. Minta file .crt, .cer, .pem, atau .p7b dari lembaga penerbitnya.`);
  const issuers = [...new Map(found.filter((c) => c.isCA).map((c) => [fingerprintOf(c), c])).values()];
  if (!issuers.length) throw new SignError('NOT_ISSUER', `"${name}" berisi sertifikat milik "${certName(found[0])}", bukan milik lembaga penerbit. Untuk memercayai satu penanda tangan saja, pilih "Percayai Sertifikat Ini" di menu tanda tangannya.`);
  return issuers;
}

/** Isi file penerbit sebelum disetujui pengguna. `known` = sudah dikenal aplikasi atau komputer ini, jadi tidak perlu diimpor. */
async function inspectIssuerFile(payload) {
  try {
    const known = new Set([...knownRoots(), ...linkingIssuers()].map(fingerprintOf));
    return { ok: true, items: readIssuerFile(payload?.filePath).map((cert) => ({ ...certificateInfo(cert), known: known.has(fingerprintOf(cert)) })) };
  } catch (err) {
    return friendlyFailure(err, 'File sertifikat ini gagal dibaca. Minta file yang baru dari lembaga penerbitnya.');
  }
}

/** Simpan penerbit yang sidik jarinya sudah disetujui pengguna; isi lain di file itu tidak ikut. */
async function importIssuers(payload) {
  const { filePath, fingerprints = [] } = payload || {};
  try {
    const approved = new Set(asList(fingerprints).map(normalizeFingerprint));
    const chosen = readIssuerFile(filePath).filter((cert) => approved.has(fingerprintOf(cert)));
    if (!chosen.length) throw new SignError('FILE_CHANGED', 'Isi file itu tidak sama lagi dengan yang tadi ditampilkan. Pilih filenya sekali lagi.');
    for (const cert of chosen) saveResult(issuerPath(`${fingerprintOf(cert)}.cer`), '', cert.der);
    return { ok: true, items: chosen.map(certificateInfo) };
  } catch (err) {
    return friendlyFailure(err, 'Penerbit ini gagal disimpan. Coba lagi.');
  }
}

/**
 * Penerbit yang sudah diimpor. `filePath` untuk trustedCertPaths. File yang isinya bukan sertifikat dengan sidik jari itu diabaikan;
 * yang sedang tidak bisa dibaca diberitahukan di `warnings` dan tidak menghalangi penerbit lainnya.
 */
async function listIssuers() {
  try {
    const dir = issuerPath();
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => ISSUER_FILE.test(name)) : [];
    let unread = 0;
    const items = names.flatMap((name) => {
      const filePath = path.join(dir, name);
      try {
        const [cert] = readCertificateFile(filePath);
        return cert && `${fingerprintOf(cert)}.cer` === name ? [{ ...certificateInfo(cert), filePath }] : [];
      } catch (err) {
        passOutOfMemory(err);
        core.reportError('pdf-digital-sign-engine', err);
        unread++;
        return [];
      }
    });
    const warnings = unread ? [`${unread} penerbit yang pernah Anda impor sedang tidak bisa dibaca, jadi tanda tangan darinya belum dianggap terpercaya. Mulai ulang aplikasi, lalu coba lagi.`] : [];
    return withWarnings({ ok: true, items: items.sort((a, b) => a.subjectCN.localeCompare(b.subjectCN, 'id')) }, warnings);
  } catch (err) {
    return friendlyFailure(err, 'Daftar penerbit yang diimpor gagal dibaca. Mulai ulang aplikasi, lalu coba lagi.');
  }
}

async function removeIssuer(payload) {
  try {
    const name = `${normalizeFingerprint(payload?.fingerprint)}.cer`;
    if (!ISSUER_FILE.test(name)) throw new SignError('INVALID_INPUT', 'Pilih penerbit yang akan dihapus dari daftarnya.');
    fs.rmSync(issuerPath(name), { force: true });
    return { ok: true };
  } catch (err) {
    return friendlyFailure(err, 'Penerbit ini belum bisa dihapus. Tutup program lain yang mungkin memakainya, lalu coba lagi.');
  }
}

// ============================================================================
// 6. SERTIFIKAT DI PENYIMPANAN WINDOWS (termasuk kartu pintar dan token USB)
// ============================================================================
/**
 * Jalankan skrip PowerShell. Data dikirim lewat stdin supaya tidak terlihat di daftar proses. Skripnya dikirim
 * apa adanya: bentuk tersandi (-EncodedCommand) sering dicurigai antivirus kantor.
 */
function runPowerShell(script, input = '', timeoutMs = 30000) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const full = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; try {\n${script}\n} catch { 'X ' + $_.Exception.GetBaseException().HResult }`;
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', full], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (!err) resolve(stdout.trim());
      else if (err.killed) reject(new SignError('WINDOWS_STORE', 'Windows tidak menjawab tepat waktu. Ulangi, lalu selesaikan jendela PIN atau izin yang muncul.', err));
      else reject(new SignError('WINDOWS_STORE', 'Penyimpanan sertifikat Windows tidak bisa dibaca di komputer ini. Gunakan file .pfx/.p12 sebagai gantinya.', err));
    });
    child.stdin.on('error', () => {}); // proses berhenti lebih dulu; galatnya sudah ditangani di atas
    child.stdin.end(input);
  });
}

/** Sertifikat pribadi yang punya kunci (`own`) dan sertifikat perantara (`others`) milik pengguna ini. Hanya membaca. */
async function readWindowsStore() {
  if (process.platform !== 'win32') return { own: [], others: [] };
  const output = await runPowerShell(`
    foreach ($name in 'My', 'CA') {
      $store = New-Object Security.Cryptography.X509Certificates.X509Store($name, 'CurrentUser')
      $store.Open('ReadOnly')
      foreach ($c in $store.Certificates) { if ($name -eq 'CA' -or $c.HasPrivateKey) { $name + ' ' + [Convert]::ToBase64String($c.RawData) } }
      $store.Close()
    }`);
  const pick = (name) =>
    output
      .split(/\r?\n/)
      .filter((line) => line.startsWith(`${name} `))
      .map((line) => tryParseCertificate(Buffer.from(line.slice(name.length + 1), 'base64')))
      .filter(Boolean);
  return { own: pick('My'), others: pick('CA') };
}

/**
 * Fungsi `sign(data, hash)` yang memakai kunci di Windows. Kuncinya tidak pernah keluar dari Windows;
 * kartu pintar dan token menampilkan jendela PIN-nya sendiri. `select` = skrip yang mengisi $c.
 */
function windowsSigner(select, { pss = false } = {}) {
  return async (data, hash) => {
    const output = await runPowerShell(
      `${select}
      if (-not $c) { 'X 0'; return }
      $data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
      $hash = New-Object Security.Cryptography.HashAlgorithmName('${hash.toUpperCase()}')
      $rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($c)
      if ($rsa) { 'RSA ' + [Convert]::ToBase64String($rsa.SignData($data, $hash, [Security.Cryptography.RSASignaturePadding]::${pss ? 'Pss' : 'Pkcs1'})) }
      else { 'EC ' + [Convert]::ToBase64String([Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($c).SignData($data, $hash)) }`,
      data.toString('base64'),
      180000
    );
    const [kind, value] = output.split(' ');
    const raw = Buffer.from(value || '', 'base64');
    if (kind === 'RSA') return raw;
    // Windows mengembalikan r dan s berdampingan; CMS memakai SEQUENCE { r, s }.
    if (kind === 'EC') return der.seq(der.int(raw.subarray(0, raw.length / 2)), der.int(raw.subarray(raw.length / 2)));
    const code = Number(value) >>> 0;
    if (code === 0x800704c7 || code === 0x8010006e) throw new SignError('SIGN_CANCELLED', 'Penandatanganan dibatalkan di jendela Windows.');
    if (code === 0x8010006b || code === 0x8010006c) throw new SignError('PIN_WRONG', 'PIN kartu atau token salah, atau sudah diblokir. Dokumen belum ditandatangani.');
    throw new SignError('WINDOWS_STORE', 'Windows tidak bisa memakai kunci sertifikat ini. Pasang kartu pintar atau token-nya, lalu coba lagi.', new Error(`Windows menolak, kode 0x${code.toString(16).toUpperCase().padStart(8, '0')}`));
  };
}

const windowsIdentity = (cert, others) => ({ cert, info: certificateInfo(cert), chain: buildChain(cert, [...others, ...knownRoots(), ...linkingIssuers()]), pssOnly: publicKeyFromSpki(cert.spki).pssOnly });

async function loadWindowsIdentity(fingerprint) {
  const { own, others } = await readWindowsStore();
  const wanted = normalizeFingerprint(fingerprint);
  const sha1 = (c) => hashOf('sha1', c.der).toString('hex');
  const cert = own.find((c) => fingerprintOf(c) === wanted || sha1(c) === wanted);
  if (!cert) throw new SignError('CERT_NOT_FOUND', 'Sertifikat itu tidak ada lagi di penyimpanan Windows. Pasang kartu atau token-nya, lalu pilih ulang dari daftar.');
  const identity = windowsIdentity(cert, others);
  const select = `
      $store = New-Object Security.Cryptography.X509Certificates.X509Store('My', 'CurrentUser')
      $store.Open('ReadOnly')
      $c = $store.Certificates | Where-Object { $_.Thumbprint -eq '${sha1(cert)}' } | Select-Object -First 1`;
  return { ...identity, identities: [identity], sign: windowsSigner(select, { pss: identity.pssOnly }) };
}

/** Daftar sertifikat pribadi di Windows yang bisa dipilih untuk menandatangani; yang siap pakai di urutan atas. */
async function listWindowsCertificates(payload) {
  const { trustedCertPaths = [] } = payload || {};
  try {
    const { own, others } = await readWindowsStore();
    const userTrust = loadUserTrust(trustedCertPaths, [], []); // berkas penerbit yang bermasalah diberitahukan saat dokumen diperiksa
    const certificates = own.map((cert) => {
      const trust = evaluateTrust(cert, others, { at: new Date(), ...userTrust });
      const usable = canSignDocuments(cert) && isMeantForDocuments(cert) && isValidAt(cert, new Date());
      return { ...certificateInfo(cert), usable, trust: trustReport(trust), warnings: certificateWarnings(cert) };
    });
    return { ok: true, certificates: certificates.sort((a, b) => Number(b.usable) - Number(a.usable)) };
  } catch (err) {
    return friendlyFailure(err, 'Daftar sertifikat Windows gagal dibaca. Gunakan file .pfx/.p12 sebagai gantinya.');
  }
}

// ============================================================================
// 7. CMS / PKCS#7
// ============================================================================
const attribute = (oid, ...values) => der.seq(der.oid(oid), der.setOf(...values));

/**
 * Susun SignedData terpisah (detached). `contentDigest` = sidik jari byte yang ditandatangani.
 * CAdES/PAdES melarang atribut signingTime (waktu diambil dari /M), PKCS#7 biasa memakainya.
 */
function buildCms({ identity, hash, contentDigest, signingTime, cades, sign, contentType = OID.data, content = null }) {
  const { cert, chain } = identity;
  const essCert = der.seq(der.octets(hashOf('sha256', cert.der))); // sha256 adalah DEFAULT, jadi tidak ditulis
  const attributes = [
    attribute(OID.contentType, der.oid(contentType)),
    attribute(OID.messageDigest, der.octets(contentDigest)),
    attribute(OID.signingCertificateV2, der.seq(der.seq(essCert))),
  ];
  if (!cades) attributes.push(attribute(OID.signingTime, der.time(signingTime)));
  const signedAttrs = der.setOf(...attributes);

  const keyOid = readAlgorithm(readAsn1(cert.spki).children[0]).oid;
  const isEc = keyOid === OID.ecPublicKey;
  let signatureAlgorithm;
  if (isEc) signatureAlgorithm = signatureAlgorithmDer('ec', hash);
  else if (identity.pssOnly) {
    const hashAlg = der.alg(DIGEST_OID[hash]);
    signatureAlgorithm = der.alg(
      OID.rsaPss,
      der.seq(der.ctx(0, hashAlg), der.ctx(1, der.alg('1.2.840.113549.1.1.8', hashAlg)), der.ctx(2, der.int(hashOf(hash).length)))
    );
  } else signatureAlgorithm = der.alg(OID.rsa, der.null());

  return Promise.resolve(sign(signedAttrs, hash)).then((signature) => {
    const assemble = (unsigned = null) => {
      const signerInfo = der.seq(
        der.int(1),
        der.seq(cert.issuerRaw, der.int(cert.serial)),
        der.alg(DIGEST_OID[hash]),
        tlv(0xa0, readAsn1(signedAttrs).body),
        signatureAlgorithm,
        der.octets(signature),
        ...(unsigned ? [tlv(0xa1, unsigned)] : [])
      );
      const encap = der.seq(der.oid(contentType), ...(content ? [der.ctx(0, der.octets(content))] : []));
      const signedData = der.seq(
        der.int(content ? 3 : 1),
        der.setOf(der.alg(DIGEST_OID[hash])),
        encap,
        tlv(0xa0, ...chain.map((c) => c.der)),
        der.setOf(signerInfo)
      );
      return der.seq(der.oid(OID.signedData), der.ctx(0, signedData));
    };
    return { signature, assemble };
  });
}

/** Fungsi `sign(data, hash)` untuk kunci privat dari file, atau milik Windows bila identitasnya dari sana. */
function localSigner(identity) {
  if (identity.sign) return identity.sign;
  return (data, hash) =>
    identity.pssOnly
      ? crypto.sign(hash, data, { key: identity.privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: hashOf(hash).length })
      : crypto.sign(hash, data, identity.privateKey);
}

function parseCms(bytes) {
  const root = readAsn1(bytes);
  if (root.children[0].oid() !== OID.signedData) throw new Error('CMS: bukan SignedData');
  const sd = root.children[1].children[0].children;
  const encap = sd[2];
  const contentNode = encap.children[1]?.children[0];
  const cms = {
    contentType: encap.children[0].oid(),
    content: contentNode ? contentNode.octets() : null,
    certificates: [],
    crls: [],
    signers: [],
  };
  for (const part of sd.slice(3)) {
    if (part.isCtx(0)) {
      for (const c of part.children) {
        const cert = c.isUniversal(16) ? tryParseCertificate(c.raw) : null;
        if (cert) cms.certificates.push(cert);
      }
    } else if (part.isCtx(1)) cms.crls.push(...part.children.filter((c) => c.isUniversal(16)).map((c) => c.raw));
    else if (part.isUniversal(17)) cms.signers = part.children.map(readSignerInfo);
  }
  return cms;
}

function readSignerInfo(node) {
  const parts = node.children;
  const sid = parts[1];
  const signer = {
    issuerRaw: sid.isCtx(0) ? null : sid.children[0].raw,
    serial: sid.isCtx(0) ? null : sid.children[1].body,
    ski: sid.isCtx(0) ? sid.octets().toString('hex') : '',
    digestOid: readAlgorithm(parts[2]).oid,
    signedAttrs: null,
    signed: new Map(),
    unsigned: new Map(),
  };
  let i = 3;
  const readAttributes = (set, target) => {
    for (const a of set.children) {
      const oid = a.children[0].oid();
      // Atribut bertanda tangan yang kembar dilarang RFC 5652: pembaca lain bisa memakai nilai yang berbeda.
      if (target === signer.signed && target.has(oid)) throw new Error('CMS: atribut kembar');
      target.set(oid, [...(target.get(oid) || []), ...(a.children[1]?.children || [])]);
    }
  };
  if (parts[i].isCtx(0)) {
    const attrs = parts[i++];
    // Yang ditandatangani adalah SET OF ber-DER, bukan bentuk [0] IMPLICIT yang tersimpan.
    const definite = attrs.end === attrs.bodyEnd;
    signer.signedAttrs = definite ? Buffer.from(attrs.raw) : tlv(0x31, ...attrs.children.map(toDer));
    signer.signedAttrs[0] = 0x31;
    readAttributes(attrs, signer.signed);
  }
  signer.signatureAlgorithm = readAlgorithm(parts[i++]);
  signer.signature = parts[i++].octets();
  if (parts[i]?.isCtx(1)) readAttributes(parts[i], signer.unsigned);
  return signer;
}

function findSignerCertificate(signer, certificates) {
  if (signer.ski) return certificates.find((c) => c.ski === signer.ski) || null;
  const strip = (b) => b.toString('hex').replace(/^(00)+(?=..)/, '');
  return certificates.find((c) => c.issuerRaw.equals(signer.issuerRaw) && strip(c.serial) === strip(signer.serial)) || null;
}

/** Sertifikat di atribut signing-certificate harus sama dengan yang dipakai (menangkal penukaran sertifikat). */
function signingCertificateMatches(signer, cert) {
  for (const [oid, fallbackHash] of [[OID.signingCertificateV2, 'sha256'], [OID.signingCertificate, 'sha1']]) {
    const first = signer.signed.get(oid)?.[0]?.children[0]?.children[0];
    if (!first) continue;
    const explicit = first.children[0].isUniversal(16) ? digestNameOf(readAlgorithm(first.children[0]).oid) : null;
    const value = first.children.find((c) => c.isUniversal(4));
    if (!value || !hashOf(explicit || fallbackHash, cert.der).equals(value.octets())) return false;
  }
  return true;
}

/**
 * Periksa satu penanda tangan CMS.
 * `digestOf(namaHash)` mengembalikan sidik jari isi; `contentParts` dipakai bila tanpa atribut bertanda tangan.
 * Mengembalikan { digestMatches, signatureValid, cert, signingTime, algorithm, digestName, problem? }.
 */
function verifyCmsSigner(cms, signer, { digestOf, contentParts, extraCertificates = [] }) {
  const digestName = digestNameOf(signer.digestOid);
  if (!digestName) throw new UnsupportedAlgorithm(`Algoritme sidik jari ${signer.digestOid} tidak didukung.`);
  const cert = findSignerCertificate(signer, [...cms.certificates, ...extraCertificates]);
  const algorithm = describeSignatureAlgorithm(signer.signatureAlgorithm, digestName);
  const out = { digestMatches: false, signatureValid: false, cert, signingTime: null, algorithm, digestName, problem: null };
  const timeNode = signer.signed.get(OID.signingTime)?.[0];
  if (timeNode) out.signingTime = timeNode.time();
  if (!cert) {
    out.problem = 'Sertifikat penanda tangan tidak disertakan di dalam dokumen, sehingga tanda tangan tidak bisa diperiksa.';
    return out;
  }
  const check = (parts) => verifySignatureValue({ spki: cert.spki, algorithm: signer.signatureAlgorithm, digestName, parts, signature: signer.signature });
  if (signer.signedAttrs) {
    const stored = signer.signed.get(OID.messageDigest)?.[0]?.octets();
    out.digestMatches = Boolean(stored && stored.equals(digestOf(digestName)));
    out.signatureValid = check([signer.signedAttrs]);
    const typeNode = signer.signed.get(OID.contentType)?.[0];
    if (typeNode && typeNode.oid() !== cms.contentType) out.problem = 'Jenis isi pada tanda tangan tidak konsisten.';
    else if (!signingCertificateMatches(signer, cert)) out.problem = 'Sertifikat di dalam tanda tangan tidak sama dengan yang dipakai saat menandatangani.';
  } else {
    // Tanpa atribut, sidik jari isi dan nilai tanda tangan diperiksa dalam satu langkah.
    out.signatureValid = check(contentParts);
    out.digestMatches = out.signatureValid;
  }
  return out;
}

// ============================================================================
// 8. STEMPEL WAKTU (RFC 3161)
// ============================================================================
/** Minta token ke server TSA. Hanya dipanggil bila pengguna memberikan alamat server. */
function requestTimestamp({ url, username = '', password = '', timeoutMs = 20000 }, hash, digest) {
  const target = URL.parse(String(url));
  if (!target || !/^https?:$/.test(target.protocol)) throw new SignError('TIMESTAMP_FAILED', 'Alamat server stempel waktu (TSA) tidak valid. Contoh: http://tsa.perusahaan.co.id/tsr');
  const nonce = crypto.randomBytes(8);
  nonce[0] = (nonce[0] & 0x7f) | 0x40;
  const query = der.seq(der.int(1), der.seq(der.alg(DIGEST_OID[hash], der.null()), der.octets(digest)), der.int(nonce), der.bool(true));
  const fail = (detail) => new SignError('TIMESTAMP_FAILED', `Server stempel waktu ${target.host} ${detail} Dokumen belum ditandatangani.`);

  // Password TSA tidak ikut dikirim bila server mengalihkan ke komputer lain atau ke sambungan tanpa enkripsi.
  const mayHaveLogin = (address) => address.hostname === target.hostname && (address.protocol === 'https:' || target.protocol === 'http:');
  const send = (address, redirectsLeft) =>
    new Promise((resolve, reject) => {
      const transport = address.protocol === 'https:' ? require('node:https') : require('node:http');
      const req = transport.request(
        address,
        {
          method: 'POST',
          agent: false, // sambungan dokumen sebelumnya bisa sudah ditutup server selagi proses ini sibuk, lalu gagal saat dipakai ulang
          ...(username && mayHaveLogin(address) ? { auth: `${username}:${password}` } : {}),
          headers: { 'Content-Type': 'application/timestamp-query', Accept: 'application/timestamp-reply', 'Content-Length': query.length },
        },
        (res) => {
          if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            const next = URL.parse(res.headers.location, address);
            if (!next || !/^https?:$/.test(next.protocol)) return reject(fail('mengalihkan ke alamat yang tidak didukung.'));
            return resolve(send(next, redirectsLeft - 1));
          }
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > 4 * 1024 * 1024) req.destroy(fail('mengirim jawaban yang terlalu besar.'));
            else chunks.push(c);
          });
          res.on('error', () => reject(fail('memutus sambungan.')));
          res.on('end', () => {
            if (res.statusCode === 401 || res.statusCode === 403) reject(fail('menolak akses (nama pengguna atau password TSA salah).'));
            else if (res.statusCode !== 200) reject(fail(`menjawab dengan galat HTTP ${res.statusCode}.`));
            else resolve(Buffer.concat(chunks));
          });
        }
      );
      req.setTimeout(clamp(finiteOr(timeoutMs, 20000), 1000, 300000), () => req.destroy(fail('tidak menjawab tepat waktu.')));
      req.on('error', (err) => reject(err instanceof SignError ? err : fail('tidak bisa dihubungi. Periksa alamat dan koneksi jaringan.')));
      req.end(query);
    });

  return send(target, 3).then((bytes) => {
    let token = null;
    let status = -1;
    try {
      const root = readAsn1(bytes);
      status = root.children[0].children[0].int();
      token = root.children[1] ? Buffer.from(root.children[1].raw) : null;
    } catch {
      throw fail('mengirim jawaban yang tidak dikenali.');
    }
    if (status > 1 || !token) throw fail(`menolak permintaan (status ${status}).`);
    const info = verifyTimestampToken(token, () => digest);
    if (!info.matches || !info.nonce || !info.nonce.equals(nonce)) throw fail('mengirim stempel waktu yang tidak cocok dengan dokumen ini.');
    if (!info.valid) throw fail('memakai sertifikat yang tidak diterbitkan untuk membuat stempel waktu. Pakai server lain.');
    return token;
  });
}

/**
 * Periksa token RFC 3161. `digestOf(namaHash)` = sidik jari data yang seharusnya distempel. `matches` berarti token itu
 * ditandatangani dengan benar untuk data tersebut; `valid` berarti pembuatnya juga memegang sertifikat khusus stempel waktu
 * (RFC 3161 2.3), sehingga waktunya boleh dipakai.
 */
function verifyTimestampToken(bytes, digestOf, extraCertificates = []) {
  const out = { matches: false, valid: false, time: null, authority: '', cert: null, certificates: [], error: null, nonce: null };
  try {
    const cms = parseCms(bytes);
    if (cms.contentType !== OID.tstInfo || !cms.content || !cms.signers.length) throw new Error('bukan token stempel waktu');
    const tst = readAsn1(cms.content).children;
    const [algNode, imprint] = tst[2].children;
    const hash = digestNameOf(readAlgorithm(algNode).oid);
    if (!hash) throw new UnsupportedAlgorithm('Algoritme sidik jari pada stempel waktu tidak didukung.');
    out.time = tst[4].time();
    out.digestName = hash;
    out.nonce = tst.slice(5).find((n) => n.isUniversal(2))?.body || null;
    const result = verifyCmsSigner(cms, cms.signers[0], {
      digestOf: (name) => hashOf(name, cms.content),
      contentParts: [cms.content],
      extraCertificates,
    });
    out.cert = result.cert;
    out.certificates = cms.certificates;
    out.authority = result.cert ? certName(result.cert) : '';
    out.algorithm = algorithmLabel(result.algorithm);
    if (result.problem) out.error = result.problem;
    else if (!imprint.octets().equals(digestOf(hash))) Object.assign(out, { mismatch: true, error: 'Stempel waktu dibuat untuk data lain.' });
    else if (!result.digestMatches || !result.signatureValid) out.error = 'Tanda tangan server stempel waktu tidak valid.';
    else out.matches = true;
    if (out.matches) out.valid = Boolean(out.cert.extKeyUsage?.includes('timeStamping'));
    if (out.matches && !out.valid) out.error = 'Sertifikat pembuatnya tidak diterbitkan untuk membuat stempel waktu.';
  } catch (err) {
    out.error = err instanceof UnsupportedAlgorithm ? err.message : 'Stempel waktu rusak atau tidak dikenali.';
  }
  return out;
}

// ============================================================================
// 9. MEMBACA FORMULIR & TANDA TANGAN DI DALAM PDF
// ============================================================================
const isNil = (obj) => !obj || obj.isNull() || obj.resolve().isNull();
/** resolve() yang aman: objek kosong MuPDF melempar galat bila ditelusuri. */
const deref = (obj) => (obj.isNull() ? obj : obj.resolve());

/** Bilangan bulat persis. asNumber() milik MuPDF berupa float 32-bit, sehingga offset di atas 16 MB berubah. */
const exactInts = (arrayObj) => (arrayObj.toString().match(/-?\d+(?:\.\d+)?/g) || []).map(Number);

const nameOf = (obj) => (obj.isName() ? obj.asName() : '');
const textOf = (obj) => (obj.isString() ? obj.asString() : '');
const listOf = (obj) => (obj.isArray() ? Array.from({ length: obj.length }, (_, i) => obj.get(i)) : []);

/** Buka berkas pengguna. Modul inti menyebut berkas yang tidak terbaca "file rusak", jadi sebab itu dipastikan dulu. */
function openSource(mupdf, filePath, password, options) {
  try {
    return core.openAuthenticatedPdf(mupdf, filePath, password, options);
  } catch (err) {
    if (err.code === 'INVALID') readPdfFile(filePath);
    throw err;
  }
}

function openPdfBytes(mupdf, bytes, password = '') {
  const pdfDoc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
  if (pdfDoc.needsPassword() || password) pdfDoc.authenticatePassword(String(password || ''));
  return pdfDoc;
}

/**
 * Semua kolom formulir terminal: [{ name, type, num, dict, widgets:[ref] }].
 * `dict` dan `widgets` sengaja berupa rujukan, bukan hasil resolve(): memuat halaman yang berisi widget
 * tanpa tampilan membuat MuPDF mengganti objek itu, sehingga hasil resolve() lama tidak lagi tersambung.
 * `groups` diisi simpul yang hanya menaungi kolom lain (nomor objek → rujukan).
 */
function listFields(pdfDoc, groups = null) {
  const roots = core.getCatalog(pdfDoc).get('AcroForm', 'Fields');
  const out = [];
  const seen = new Set();
  const visit = (ref, parentName, parentType, depth) => {
    const num = ref.isIndirect() ? ref.asIndirect() : 0;
    if (depth > 40 || (num && seen.has(num))) return;
    if (num) seen.add(num);
    if (!ref.isDictionary()) return;
    const own = ref.get('T').isString() ? ref.get('T').asString() : null;
    const name = own === null ? parentName : parentName ? `${parentName}.${own}` : own;
    const type = nameOf(ref.get('FT')) || parentType;
    const kids = listOf(ref.get('Kids')).filter((k) => !k.isIndirect() || !seen.has(k.asIndirect())); // rujukan melingkar dilewati
    if (kids.some((k) => k.isDictionary() && k.get('T').isString())) {
      groups?.set(num || `langsung${groups.size}`, ref);
      kids.forEach((k) => visit(k, name, type, depth + 1));
      return;
    }
    const boxes = kids.filter((k) => k.isDictionary()); // entri kosong atau rusak di /Kids dilewati
    out.push({ name, type, num, dict: ref, widgets: boxes.length ? boxes : nameOf(ref.get('Subtype')) === 'Widget' ? [ref] : [] });
  };
  listOf(roots).forEach((r) => visit(r, '', '', 0));
  return out;
}

const signatureFields = (pdfDoc) => listFields(pdfDoc).filter((f) => f.type === 'Sig');
const isSigned = (field) => !isNil(field.dict.get('V'));

/** Nomor objek anotasi → indeks halaman. Halaman yang rusak dilewati supaya tanda tangan di dokumen itu tetap bisa diperiksa. */
function mapAnnotationPages(pdfDoc) {
  const map = new Map();
  for (const i of readablePages(pdfDoc)) {
    for (const a of listOf(pdfDoc.findPage(i).get('Annots'))) if (a.isIndirect()) map.set(a.asIndirect(), i);
  }
  return map;
}

/** Indeks halaman yang benar-benar ada; pada file terpotong sebagian halaman bisa hilang walau masih terhitung. */
function readablePages(pdfDoc) {
  const exists = (i) => {
    try {
      return pdfDoc.findPage(i).isDictionary();
    } catch (err) {
      passOutOfMemory(err);
      return false;
    }
  };
  try {
    return Array.from({ length: pdfDoc.countPages() }, (_, i) => i).filter(exists);
  } catch (err) {
    passOutOfMemory(err);
    return [];
  }
}

/** Batasan yang dipasang sebuah tanda tangan: sertifikasi (DocMDP) dan penguncian kolom (FieldMDP). */
function readSignatureLocks(sigDict) {
  const out = { certification: 0, fieldLock: null };
  for (const r of listOf(sigDict.get('Reference'))) {
    if (!r.isDictionary()) continue;
    const params = r.get('TransformParams');
    const p = params.isDictionary() ? params.get('P') : null;
    const method = nameOf(r.get('TransformMethod'));
    if (method === 'DocMDP') out.certification = p && p.isNumber() ? clamp(p.asNumber(), 1, 3) : 2;
    if (method === 'FieldMDP' && params.isDictionary()) {
      out.fieldLock = {
        action: nameOf(params.get('Action')) || 'All',
        fields: listOf(params.get('Fields')).map(textOf),
        permission: p && p.isNumber() ? clamp(p.asNumber(), 1, 3) : 0,
      };
    }
  }
  return out;
}

const matchesFieldName = (fieldName, listed) => fieldName === listed || fieldName.startsWith(`${listed}.`);
function isFieldLocked(lock, fieldName) {
  if (!lock) return false;
  if (lock.action === 'All') return true;
  const hit = lock.fields.some((f) => matchesFieldName(fieldName, f));
  return lock.action === 'Include' ? hit : !hit;
}

// ============================================================================
// 10. TAMPILAN STEMPEL
// ============================================================================
const SEAL_DEFAULTS = { accent: '#0a855c', background: '#f5fcf7', name: '#0f172a', detail: '#475569' };

/** Waktu setempat dengan nama zona yang lazim di Indonesia. */
function displayDate(date) {
  const text = date.toLocaleString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '');
  const offset = -date.getTimezoneOffset();
  const zone = { 420: 'WIB', 480: 'WITA', 540: 'WIT' }[offset];
  const abs = Math.abs(offset);
  return `${text} ${zone || `UTC${offset < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`}`;
}

function pdfDate(date) {
  const p = (n) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `D:${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}${offset < 0 ? '-' : '+'}${p(Math.floor(abs / 60))}'${p(abs % 60)}'`;
}

/** Orientasi EXIF (1-8) foto JPEG; tanda tangan yang difoto dengan ponsel sering tersimpan miring. */
function jpegOrientation(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return 1;
  for (let p = 2; p + 4 < bytes.length && bytes[p] === 0xff; ) {
    const marker = bytes[p + 1];
    const size = bytes.readUInt16BE(p + 2);
    if (marker === 0xe1 && bytes.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      const tiff = bytes.subarray(p + 10, p + 2 + size);
      const le = tiff.toString('latin1', 0, 2) === 'II';
      const u16 = (o) => (o + 2 <= tiff.length ? (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)) : 0);
      const ifd = tiff.length >= 8 ? (le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)) : 0;
      for (let i = 0; i < u16(ifd); i++) {
        const entry = ifd + 2 + i * 12;
        if (u16(entry) === 0x0112) return clamp(u16(entry + 8), 1, 8);
      }
      return 1;
    }
    if (marker === 0xda) return 1;
    p += 2 + size;
  }
  return 1;
}

/** Matriks satuan yang menegakkan gambar sesuai orientasi EXIF. */
const EXIF_MATRIX = {
  1: [1, 0, 0, 1, 0, 0],
  2: [-1, 0, 0, 1, 1, 0],
  3: [-1, 0, 0, -1, 1, 1],
  4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1],
  6: [0, -1, 1, 0, 0, 1],
  7: [0, 1, 1, 0, 0, 0],
  8: [0, 1, -1, 0, 1, 0],
};

function loadSealImage(mupdf, seal) {
  let bytes = null;
  if (seal.imageDataUrl) bytes = core.decodeDataUrl(seal.imageDataUrl)?.bytes || null;
  else if (seal.imagePath) {
    try {
      bytes = fs.readFileSync(seal.imagePath);
    } catch {
      throw new SignError('IMAGE_INVALID', 'File gambar untuk stempel tidak bisa dibaca.');
    }
  } else return null;
  try {
    const image = new mupdf.Image(bytes);
    const orientation = jpegOrientation(Buffer.from(bytes));
    const swap = orientation >= 5;
    const [w, h] = [image.getWidth(), image.getHeight()];
    return { image, orientation, width: swap ? h : w, height: swap ? w : h };
  } catch (err) {
    passOutOfMemory(err);
    throw new SignError('IMAGE_INVALID', 'Gambar untuk stempel rusak atau formatnya tidak didukung. Gunakan PNG atau JPG.');
  }
}

/**
 * Baris keterangan stempel, urut tampil. `keep` kecil = paling akhir dibuang bila kotak terlalu sempit.
 * `custom` = teks buatan pengguna, yang hanya ada di stempel dan tidak tersimpan di data tanda tangan.
 */
function sealTextItems(seal, ctx) {
  const show = (key) => seal[key] !== false;
  const label = (text, value) => (seal.showLabels === false ? value : `${text}: ${value}`);
  const items = [];
  if (Array.isArray(seal.lines) || typeof seal.text === 'string') {
    const custom = Array.isArray(seal.lines) ? seal.lines : seal.text.split(/\r?\n/);
    const tokens = { nama: ctx.name, organisasi: ctx.organization, jabatan: ctx.unit, alasan: ctx.reason, lokasi: ctx.location, tanggal: ctx.dateText, penerbit: ctx.issuer };
    custom.forEach((line, i) =>
      items.push({ text: String(line ?? '').replace(/\{(\w+)\}/g, (all, k) => tokens[k.toLowerCase()] ?? all), bold: i === 0, scale: i === 0 ? 1.15 : 1, kind: i === 0 ? 'name' : 'detail', keep: i, custom: true })
    );
    return items.filter((i) => i.text.trim());
  }
  if (show('showName')) items.push({ text: ctx.name, bold: true, scale: 1.28, kind: 'name', keep: 0 });
  const org = [ctx.unit, ctx.organization].filter(Boolean).join(' – ');
  if (show('showOrganization') && org) items.push({ text: org, scale: 1, kind: 'detail', keep: 2 });
  if (show('showReason') && ctx.reason) items.push({ text: label('Alasan', ctx.reason), scale: 1, kind: 'detail', keep: 3 });
  if (show('showLocation') && ctx.location) items.push({ text: label('Lokasi', ctx.location), scale: 1, kind: 'detail', keep: 4 });
  if (show('showDate')) items.push({ text: label('Tanggal', ctx.dateText), scale: 1, kind: 'detail', keep: 1 });
  return items;
}

/** Cari ukuran huruf terbesar yang membuat semua baris muat; bila tetap tidak muat, baris kurang penting dibuang. */
function fitText(painter, items, width, height, { family, maxSize, minSize = 4 }) {
  const LEADING = 1.24;
  const layoutAt = (list, size) => {
    const lines = [];
    let total = 0;
    for (const it of list) {
      const s = size * it.scale;
      for (const text of painter.wrap(it.text, width, { family, bold: it.bold, size: s })) {
        lines.push({ ...it, text, size: s });
        total += s * LEADING;
      }
    }
    return { lines, total, fits: total <= height };
  };
  let list = [...items];
  const dropped = [];
  while (list.length) {
    if (layoutAt(list, minSize).fits) {
      let lo = minSize;
      let hi = Math.max(minSize, maxSize);
      for (let i = 0; i < 9; i++) {
        const mid = (lo + hi) / 2;
        if (layoutAt(list, mid).fits) lo = mid;
        else hi = mid;
      }
      const size = layoutAt(list, hi).fits ? hi : lo;
      return { ...layoutAt(list, size), size, leading: LEADING, dropped };
    }
    const worst = list.reduce((a, b) => (b.keep > a.keep ? b : a));
    list = list.filter((i) => i !== worst);
    dropped.push(worst);
  }
  return { lines: [], total: 0, fits: false, leading: LEADING, dropped };
}

const SEAL_LAYOUTS = ['badge', 'classic', 'text', 'image'];
const shorten = (text, max = 60) => ([...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text);

/**
 * Gambar stempel sebagai Form XObject (struktur n0/n2 yang dikenali Acrobat) dan kembalikan rujukannya.
 * Stempel disusun di dokumen sementara agar font bisa disubset tanpa menyentuh font dokumen asli.
 * `turn` = matriks putar 2x2 supaya stempel tegak pada halaman berotasi.
 */
function buildSealAppearance(mupdf, pdfDoc, { width, height, turn, seal, ctx, warnings }) {
  const W = Math.max(1, width);
  const H = Math.max(1, height);
  const layout = seal.layout || (seal.showText === false ? 'image' : 'badge');
  if (!SEAL_LAYOUTS.includes(layout)) throw new SignError('INVALID_INPUT', `Tata letak stempel "${layout}" tidak dikenal. Pilihan: ${SEAL_LAYOUTS.join(', ')}.`);
  const family = !seal.fontFamily || /^helvetica$/i.test(seal.fontFamily) ? 'Arial' : seal.fontFamily;
  const tmp = new mupdf.PDFDocument();
  let painter = null;
  let picture = null;
  try {
    tmp.insertPage(-1, tmp.addPage([0, 0, W, H], 0, tmp.newDictionary(), 'q Q'));
    const page = tmp.findPage(0);
    painter = core.createTextPainter(mupdf, tmp);
    picture = loadSealImage(mupdf, seal);
    if (layout === 'image' && !picture) throw new SignError('IMAGE_INVALID', 'Pilih gambar tanda tangan atau logo untuk stempel bergambar.');

    const usedFamily = painter.layout('A', { family }).runs[0].face.family;
    if (usedFamily.toLowerCase() !== family.toLowerCase()) warnings.push(`Font "${family}" tidak ada di komputer ini, jadi stempel memakai ${usedFamily}.`);
    /** Huruf tanpa glif di font mana pun tampil sebagai kotak; pengguna harus diberi tahu. */
    const layoutText = (text, style, custom) => {
      const line = painter.layout(text, style);
      const missing = line.runs.some((run) => !run.face.builtin && [...run.text].some((ch) => run.face.font.encodeCharacter(ch.codePointAt(0)) <= 0));
      if (missing) warnings.push(`Sebagian huruf pada stempel tidak tersedia di font komputer ini, jadi tampil sebagai kotak.${custom ? '' : ' Datanya tetap tersimpan di tanda tangan digital.'}`);
      return line;
    };
    const ops = [];
    const color = (key, fallback) => (seal[key] === 'none' || seal[key] === null ? null : core.hexToRgb01(seal[key], fallback).map(num).join(' '));
    const framed = layout === 'badge';
    const accent = color('accentColor', SEAL_DEFAULTS.accent) || core.hexToRgb01(SEAL_DEFAULTS.accent).map(num).join(' ');
    const fill = framed || seal.backgroundColor ? color('backgroundColor', SEAL_DEFAULTS.background) : null;
    const border = framed || seal.borderColor ? color('borderColor', seal.accentColor || SEAL_DEFAULTS.accent) : null;
    const line = Math.min(1.2, H * 0.03);
    if (fill) ops.push(`q ${fill} rg 0 0 ${num(W)} ${num(H)} re f Q`);

    let area = { x: 0, y: 0, w: W, h: H };
    const ownTitle = typeof seal.title === 'string' ? seal.title.trim() : null;
    const title = seal.title === false ? '' : ownTitle ?? 'DITANDATANGANI SECARA DIGITAL';
    if (ownTitle && !framed) warnings.push('Judul stempel hanya tampil pada tata letak badge, jadi tidak ditampilkan.');
    if (framed && title) {
      const band = clamp(H * 0.21, 6, 18);
      const size = Math.min(band * 0.56, ((W - 8) / Math.max(0.1, painter.measure(title, { family, bold: true, size: 1 }))));
      ops.push(`q ${accent} rg 0 ${num(H - band)} ${num(W)} ${num(band)} re f Q`);
      if (size < 3) warnings.push('Kotak stempel terlalu sempit, jadi judulnya terlalu kecil untuk dibaca. Perlebar kotaknya.');
      ops.push(painter.ops(page, layoutText(title, { family, bold: true, size }, Boolean(ownTitle)), { x: 4, y: H - band / 2 - size * 0.36, color: '#ffffff' }));
      area = { ...area, h: H - band };
    }
    const pad = clamp(Math.min(W, area.h) * 0.07, 1, 6);
    area = { x: pad, y: pad, w: W - pad * 2, h: area.h - pad * 2 };

    const drawPicture = (box) => {
      const name = core.addPageResource(tmp, page, 'XObject', tmp.addImage(picture.image), 'PSImg');
      const scale = Math.min(box.w / picture.width, box.h / picture.height);
      const [w, h] = [picture.width * scale, picture.height * scale];
      const m = EXIF_MATRIX[picture.orientation];
      ops.push(`q ${num(w)} 0 0 ${num(h)} ${num(box.x + (box.w - w) / 2)} ${num(box.y + (box.h - h) / 2)} cm ${m.join(' ')} cm /${name} Do Q`);
    };
    const drawText = (items, box, options = {}) => {
      const fit = fitText(painter, items, box.w, box.h, { family, maxSize: finiteOr(seal.fontSize, 0) || options.maxSize || clamp(H * 0.13, 5, 12) });
      let y = box.y + box.h - Math.max(0, box.h - fit.total) / 2;
      for (const l of fit.lines) {
        const shown = layoutText(l.text, { family, bold: l.bold, size: l.size }, l.custom);
        const x = options.align === 'center' ? box.x + (box.w - shown.width) / 2 : box.x;
        ops.push(painter.ops(page, shown, { x, y: y - l.size * 0.95, color: seal.textColor || SEAL_DEFAULTS[l.kind] }));
        y -= l.size * fit.leading;
      }
      const asked = finiteOr(seal.fontSize, 0);
      if (fit.lines.length && fit.size < asked - 0.3) warnings.push(`Huruf stempel dikecilkan dari ${num(asked)} pt menjadi ${fit.size.toFixed(1)} pt supaya teksnya muat.`);
      if (fit.dropped.length) {
        const lost = items.filter((i) => fit.dropped.includes(i));
        const advice = lost.some((i) => i.custom) ? 'Perbesar kotaknya bila teks itu harus terlihat.' : 'Datanya tetap tersimpan di tanda tangan digital.';
        warnings.push(`Kotak stempel terlalu kecil, jadi ${enumerate(lost.map((i) => `"${shorten(i.text)}"`))} tidak ditampilkan. ${advice}`);
      }
    };

    const items = sealTextItems(seal, ctx);
    if (layout === 'image' && items.some((i) => i.custom)) warnings.push('Tata letak gambar hanya menampilkan gambarnya, jadi baris teks stempel tidak ditampilkan.');
    if (layout === 'image') drawPicture(area);
    else if (layout === 'classic') {
      const half = { ...area, w: area.w * 0.46 };
      if (picture) drawPicture(half);
      else drawText([{ text: ctx.name, scale: 1, kind: 'name', keep: 0 }], half, { maxSize: H * 0.6, align: 'center' });
      const details = items.filter((i) => i.keep !== 0 || seal.lines || seal.text);
      if (seal.showName !== false && !seal.lines && !seal.text) details.unshift({ text: `Ditandatangani secara digital oleh ${ctx.name}`, scale: 1, kind: 'detail', keep: 0 });
      drawText(details, { x: area.x + area.w * 0.5, y: area.y, w: area.w * 0.5, h: area.h });
    } else if (picture && area.h > area.w) {
      const top = Math.min(area.h * 0.4, (area.w * picture.height) / picture.width);
      drawPicture({ ...area, y: area.y + area.h - top, h: top });
      drawText(items, { ...area, h: area.h - top - pad });
    } else if (picture) {
      const side = Math.min(area.w * 0.36, (area.h * picture.width) / picture.height);
      drawPicture({ ...area, w: side });
      drawText(items, { ...area, x: area.x + side + pad, w: area.w - side - pad });
    } else drawText(items, area);
    if (border) ops.push(`q ${border} RG ${num(line)} w ${num(line / 2)} ${num(line / 2)} ${num(W - line)} ${num(H - line)} re S Q`);

    const content = ops.filter(Boolean).join('\n');
    page.put('Contents', tmp.addStream(content, {}));
    if (painter.usedEmbeddedFonts()) tmp.subsetFonts();
    return wrapAppearance(pdfDoc, { W, H, turn, content, resources: pdfDoc.graftObject(page.get('Resources')) });
  } finally {
    painter?.destroy();
    destroyQuietly(picture?.image, tmp);
  }
}

function wrapAppearance(pdfDoc, { W, H, turn, content, resources }) {
  const form = (body, { res = null, matrix = null } = {}) => {
    const d = pdfDoc.newDictionary();
    d.put('Type', pdfDoc.newName('XObject'));
    d.put('Subtype', pdfDoc.newName('Form'));
    d.put('BBox', [0, 0, +num(W), +num(H)]);
    if (matrix) d.put('Matrix', matrix);
    d.put('Resources', res || pdfDoc.newDictionary());
    return pdfDoc.addStream(body, d);
  };
  const withForms = (forms) => {
    const res = pdfDoc.newDictionary();
    const x = pdfDoc.newDictionary();
    for (const [k, v] of Object.entries(forms)) x.put(k, v);
    res.put('XObject', x);
    return res;
  };
  const n0 = form('% DSBlank\n');
  const n2 = form(content, { res: resources });
  const frm = form('q 1 0 0 1 0 0 cm /n0 Do Q\nq 1 0 0 1 0 0 cm /n2 Do Q\n', { res: withForms({ n0, n2 }) });
  return form('q 1 0 0 1 0 0 cm /FRM Do Q\n', { res: withForms({ FRM: frm }), matrix: [...turn, 0, 0] });
}

/** Putaran murni dari ruang visual ke ruang halaman (tanpa skala UserUnit). */
function visualTurn(frame) {
  const [a, b, c, d] = frame.toUser;
  const k = Math.hypot(a, b) || 1;
  return [a / k, b / k, c / k, d / k].map((v) => Math.round(v * 1e6) / 1e6 + 0);
}

// ============================================================================
// 11. MENANDATANGANI
// ============================================================================
const SUBFILTERS = {
  pkcs7: 'adbe.pkcs7.detached',
  'adbe.pkcs7.detached': 'adbe.pkcs7.detached',
  pades: 'ETSI.CAdES.detached',
  cades: 'ETSI.CAdES.detached',
  'ETSI.CAdES.detached': 'ETSI.CAdES.detached',
};
const SIGNING_DIGESTS = ['sha256', 'sha384', 'sha512'];

/**
 * Tulis satu revisi baru yang berisi kamus tanda tangan, lalu isi /ByteRange dan /Contents di tempat.
 *  - `build(pdfDoc, { byteRange, size })` menyiapkan objek dan mengembalikan rujukan kamus tanda tangan;
 *  - `makeContents(digestOf)` menghasilkan DER untuk /Contents dari sidik jari byte yang ditandatangani.
 * Slot disiapkan oleh MuPDF dengan lebar tetap, jadi tidak ada offset xref yang bergeser.
 */
async function writeSignedRevision(mupdf, { source, password, size, build, makeContents }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const range = Array.from({ length: 3 }, () => crypto.randomInt(1_000_000_000, 2_147_483_647));
    let pdfDoc = null;
    let saved = null;
    let out;
    let objectNumber;
    try {
      pdfDoc = openPdfBytes(mupdf, source, password);
      objectNumber = build(pdfDoc, { byteRange: [0, ...range], size }).asIndirect();
      saved = pdfDoc.saveToBuffer('incremental,compress');
      out = Buffer.from(saved.asUint8Array());
    } finally {
      destroyQuietly(saved, pdfDoc);
    }
    if (out.length <= source.length || !out.subarray(0, source.length).equals(source)) {
      throw new SignError('SIGN_FAILED', 'Dokumen ini tidak bisa diperbarui tanpa menulis ulang isinya, jadi penandatanganan dibatalkan.');
    }
    const slot = Buffer.from(`/ByteRange[0 ${range.join(' ')}]/Contents<`, 'latin1');
    const header = out.indexOf(`\n${objectNumber} 0 obj`, source.length - 1, 'latin1');
    const slotPos = out.indexOf(slot, source.length);
    const start = slotPos + slot.length - 1;
    const end = out.indexOf('>', start, 'latin1') + 1;
    if (header < 0 || slotPos < header || end <= start) throw new SignError('SIGN_FAILED', 'Gagal menyiapkan tempat tanda tangan di dalam PDF.');

    const numbers = `[0 ${start} ${end} ${out.length - end}]`;
    const numbersPos = slotPos + '/ByteRange'.length;
    out.write(numbers.padEnd(start - '/Contents'.length - numbersPos, ' '), numbersPos, 'latin1');

    const cache = new Map();
    const digestOf = (name) => {
      if (!cache.has(name)) cache.set(name, hashOf(name, out.subarray(0, start), out.subarray(end)));
      return cache.get(name);
    };
    const contents = await makeContents(digestOf);
    const capacity = end - start - 2;
    if (contents.length * 2 <= capacity) {
      out.write(contents.toString('hex').padEnd(capacity, '0'), start + 1, 'latin1');
      return out;
    }
    size = contents.length + 2048;
  }
  throw new SignError('SIGN_FAILED', 'Data tanda tangan terlalu besar untuk disimpan di dalam PDF.');
}

/**
 * Baca sumber dan pastikan bisa diperbarui secara inkremental. File rusak atau ber-awalan sampah
 * ditulis ulang lebih dulu, tetapi hanya bila belum ada tanda tangan yang akan ikut rusak.
 */
function readSigningSource(mupdf, filePath, password, warnings) {
  const checked = openSource(mupdf, filePath, password);
  let source = readPdfFile(filePath);
  try {
    // Menandatangani file yang halamannya sudah hilang berarti mengesahkan salinan yang rusak. Diperiksa lebih dulu:
    // mencari halaman bisa membuat MuPDF memperbaiki strukturnya, sehingga wasRepaired() baru benar sesudahnya.
    const readable = readablePages(checked).length;
    if (!readable || readable < checked.countPages() || core.lostPages(checked)) {
      throw new SignError('DOCUMENT_DAMAGED', `${readable ? 'Sebagian halaman' : 'Semua halaman'} di file ini hilang atau rusak, jadi tidak bisa ditandatangani. Minta salinan aslinya dari pengirim.`);
    }
    const signed = signatureFields(checked).some(isSigned);
    // Susunan halaman yang ceroboh sudah dibetulkan core di memori. File yang bertanda tangan ditambahi apa adanya, jadi yang dinilai
    // hanya kerusakan berkasnya sendiri.
    const repaired = signed ? mupdf.PDFDocument.prototype.wasRepaired.call(checked) : checked.wasRepaired();
    const damaged = repaired || !checked.canBeSavedIncrementally();
    const headerPos = source.subarray(0, 4096).indexOf('%PDF-');
    if (damaged) {
      if (signed) throw new SignError('DOCUMENT_DAMAGED', 'Struktur file ini rusak, sehingga tidak bisa ditandatangani tanpa merusak tanda tangan yang sudah ada.');
      const buf = checked.saveToBuffer('garbage=1,compress');
      source = Buffer.from(buf.asUint8Array());
      destroyQuietly(buf);
      warnings.push('Struktur file sumber rusak dan diperbaiki lebih dulu. Periksa isi dokumen hasil sebelum dibagikan.');
    } else if (headerPos > 0) {
      if (signed) throw new SignError('DOCUMENT_DAMAGED', 'File ini berisi data asing sebelum awal PDF, sehingga tidak bisa ditandatangani tanpa merusak tanda tangan yang sudah ada.');
      source = source.subarray(headerPos);
      warnings.push('Data asing sebelum awal PDF dibuang agar tanda tangan bisa diperiksa pembaca lain.');
    }
    return source;
  } finally {
    destroyQuietly(checked);
  }
}

/** Aturan dokumen sebelum revisi baru ditambahkan. Mengembalikan daftar kolom tanda tangan yang sudah terisi. */
function assertMayBeSigned(pdfDoc, { certify = 0 } = {}) {
  const signed = signatureFields(pdfDoc).filter(isSigned);
  for (const f of signed) {
    const locks = readSignatureLocks(f.dict.get('V'));
    if (locks.certification === 1 || locks.fieldLock?.permission === 1) {
      const who = textOf(f.dict.get('V').get('Name')) || f.name;
      throw new SignError('DOCUMENT_LOCKED', `Dokumen ini dikunci oleh tanda tangan "${who}" dan tidak boleh diubah lagi, termasuk ditandatangani.`);
    }
  }
  if (certify && signed.length) throw new SignError('ALREADY_SIGNED', 'Sertifikasi hanya bisa menjadi tanda tangan pertama, sedangkan dokumen ini sudah bertanda tangan. Tandatangani tanpa sertifikasi.');
  return signed;
}

/**
 * Jalankan `work` tanpa mengubah tampilan isian. Selama NeedAppearances menyala, memuat halaman saja sudah membuat MuPDF menggambar ulang
 * semua isian menurut caranya sendiri, dan hasilnya ikut tersimpan.
 */
function keepingAppearances(pdfDoc, work) {
  const form = core.getCatalog(pdfDoc).get('AcroForm');
  const flag = form.isDictionary() ? form.get('NeedAppearances') : form;
  if (!flag.isBoolean() || !flag.asBoolean()) return work();
  form.delete('NeedAppearances');
  try {
    return work();
  } finally {
    form.put('NeedAppearances', true);
  }
}

/** Hak pakai khusus Adobe Reader (UR3) batal begitu dokumen berubah dan membuat Reader menampilkan galat. */
function releaseReaderRights(pdfDoc, warnings) {
  const perms = core.getCatalog(pdfDoc).get('Perms');
  if (!perms.isDictionary() || (isNil(perms.get('UR3')) && isNil(perms.get('UR')))) return;
  perms.delete('UR3');
  perms.delete('UR');
  warnings.push('Hak pakai tambahan untuk Adobe Reader di dokumen ini dilepas karena tidak berlaku lagi setelah ditandatangani.');
}

function ensureAcroForm(pdfDoc) {
  const root = core.getCatalog(pdfDoc);
  if (isNil(root.get('AcroForm'))) root.put('AcroForm', pdfDoc.addObject(pdfDoc.newDictionary()));
  const form = root.get('AcroForm');
  if (!form.get('Fields').isArray()) form.put('Fields', pdfDoc.newArray());
  return form;
}

/** SigFlags: ada tanda tangan (1) dan file hanya boleh ditambah, bukan ditulis ulang (2). */
function markSignaturesExist(pdfDoc) {
  const form = ensureAcroForm(pdfDoc);
  const flags = form.get('SigFlags');
  form.put('SigFlags', (flags.isNumber() ? flags.asNumber() : 0) | 3);
}

function appendToArray(pdfDoc, dict, key, value) {
  if (!dict.get(key).isArray()) dict.put(key, pdfDoc.newArray());
  dict.get(key).push(value);
}

function uniqueFieldName(pdfDoc, wanted) {
  const taken = new Set(listFields(pdfDoc).map((f) => f.name.split('.')[0]));
  const base = String(wanted || '').replace(/\./g, '_').trim();
  if (base) {
    if (taken.has(base)) throw new SignError('FIELD_EXISTS', `Nama kolom "${base}" sudah dipakai di dokumen ini.`);
    return base;
  }
  let n = 1;
  while (taken.has(`TandaTangan${n}`)) n++;
  return `TandaTangan${n}`;
}

/** Indeks halaman dari UI. Angka negatif dihitung dari belakang (-1 = halaman terakhir). */
function resolvePageIndex(value, total) {
  const n = Math.trunc(finiteOr(value, 0));
  const index = n < 0 ? total + n : n;
  if (index < 0 || index >= total) throw new SignError('INVALID_INPUT', `${n < 0 ? 'Halaman yang dipilih' : `Halaman ${n + 1}`} tidak ada. Dokumen ini hanya punya ${total} halaman.`);
  return index;
}

/** Kotak norm dari UI, digeser seperlunya supaya seluruhnya berada di dalam halaman. */
function sealBox(seal) {
  const w = clamp(finiteOr(seal.wNorm, 0.36), 0, 1);
  const h = clamp(finiteOr(seal.hNorm, 0.1), 0, 1);
  return { xNorm: Math.min(normOr(seal.xNorm, 0.56), 1 - w), yNorm: Math.min(normOr(seal.yNorm, 0.78), 1 - h), wNorm: w, hNorm: h };
}

/** Pilihan stempel dari UI, atau null bila stempel tidak ditampilkan. */
const requestedSeal = (visibleSeal) => (visibleSeal && visibleSeal.enabled !== false ? (visibleSeal === true ? {} : visibleSeal) : null);

/** Keterangan yang bisa tampil di stempel, sama untuk pratinjau dan penandatanganan. */
const sealFacts = (info, { reason, location, date }) => ({
  name: info.subjectCN,
  organization: info.organization,
  unit: info.organizationalUnit,
  issuer: info.issuerCN,
  reason: String(reason || '').trim(),
  location: String(location || '').trim(),
  dateText: displayDate(date),
});

function withPageFrame(mupdf, pdfDoc, pageIndex, fn) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    return fn(core.getPageFrame(mupdf, page));
  } finally {
    destroyQuietly(page);
  }
}

/** Kamus penguncian dari UI: { mode:'all'|'include'|'exclude', fields:[], document:true } → bentuk PDF. */
function normalizeLock(lock) {
  if (!lock) return null;
  if (lock === true) return { action: 'All', fields: [], permission: 0 };
  const fields = asList(lock.fields).map(String).filter(Boolean);
  const action = { all: 'All', include: 'Include', exclude: 'Exclude' }[String(lock.mode || lock.action || (fields.length ? 'include' : 'all')).toLowerCase()];
  if (!action) throw new SignError('INVALID_INPUT', `Cara mengunci kolom "${lock.mode || lock.action}" tidak dikenal. Pilihan: all, include, exclude.`);
  if (action === 'Include' && fields.length === 0) throw new SignError('INVALID_INPUT', 'Pilih minimal satu kolom formulir yang akan dikunci.');
  return { action, fields: action === 'All' ? [] : fields, permission: lock.document ? 1 : 0 };
}

/** Nama di daftar kunci yang tidak menunjuk kolom mana pun; tanpa diberi tahu, pengguna mengira kolomnya sudah terkunci. */
function missingLockFields(pdfDoc, lock) {
  if (!lock?.fields.length) return '';
  const known = listFields(pdfDoc);
  return enumerate(lock.fields.filter((listed) => !known.some((f) => matchesFieldName(f.name, listed))).map((name) => `"${name}"`));
}

function readFieldLock(fieldDict) {
  const lock = fieldDict.get('Lock');
  if (isNil(lock)) return null;
  const p = lock.get('P');
  return { action: nameOf(lock.get('Action')) || 'All', fields: listOf(lock.get('Fields')).map(textOf), permission: p.isNumber() ? clamp(p.asNumber(), 1, 3) : 0 };
}

function lockDictionary(pdfDoc, type, lock) {
  const d = pdfDoc.newDictionary();
  d.put('Type', pdfDoc.newName(type));
  d.put('Action', pdfDoc.newName(lock.action));
  if (lock.action !== 'All') {
    const list = pdfDoc.newArray();
    lock.fields.forEach((f) => list.push(pdfDoc.newString(f)));
    d.put('Fields', list);
  }
  if (lock.permission) d.put('P', lock.permission);
  if (type === 'TransformParams') d.put('V', pdfDoc.newName('1.2'));
  return d;
}

/** Kolom yang dikunci ikut dijadikan hanya-baca, seperti Acrobat, agar tidak terisi lagi tanpa sengaja. */
function markFieldsReadOnly(pdfDoc, lock, ownField) {
  for (const f of listFields(pdfDoc)) {
    if (f.name === ownField || f.type === 'Sig' || !isFieldLocked(lock, f.name)) continue;
    const ff = f.dict.getInheritable('Ff');
    f.dict.put('Ff', (ff.isNumber() ? ff.asNumber() : 0) | 1);
  }
}

function signatureReference(pdfDoc, method, params) {
  const ref = pdfDoc.newDictionary();
  ref.put('Type', pdfDoc.newName('SigRef'));
  ref.put('TransformMethod', pdfDoc.newName(method));
  ref.put('TransformParams', params);
  if (method === 'FieldMDP') ref.put('Data', pdfDoc.getTrailer().get('Root'));
  return ref;
}

/**
 * Kamus tanda tangan. /ByteRange dan /Contents sengaja dipasang berurutan: pola keduanya dipakai
 * untuk menemukan slotnya lagi di berkas hasil.
 */
function newSignatureDictionary(pdfDoc, { type = 'Sig', subFilter, byteRange, size, texts = {}, signDate = null, references = [] }) {
  const d = pdfDoc.newDictionary();
  d.put('Type', pdfDoc.newName(type));
  d.put('Filter', pdfDoc.newName('Adobe.PPKLite'));
  d.put('SubFilter', pdfDoc.newName(subFilter));
  d.put('ByteRange', byteRange);
  d.put('Contents', pdfDoc.newByteString(new Uint8Array(size)));
  for (const [key, value] of Object.entries(texts)) if (value) d.put(key, pdfDoc.newString(String(value)));
  if (signDate) d.put('M', pdfDoc.newString(pdfDate(signDate)));
  if (references.length) d.put('Reference', references);
  const app = pdfDoc.newDictionary();
  app.put('Name', pdfDoc.newName('PDF Studio Pro'));
  const build = pdfDoc.newDictionary();
  build.put('App', app);
  d.put('Prop_Build', build);
  return d;
}

/** Widget kolom tanda tangan baru yang sekaligus menjadi kolomnya. */
function newSignatureField(pdfDoc, { name, pageIndex, rect, flags, tooltip = '' }) {
  const page = pdfDoc.findPage(pageIndex);
  const d = pdfDoc.newDictionary();
  d.put('Type', pdfDoc.newName('Annot'));
  d.put('Subtype', pdfDoc.newName('Widget'));
  d.put('FT', pdfDoc.newName('Sig'));
  d.put('T', pdfDoc.newString(name));
  if (tooltip) d.put('TU', pdfDoc.newString(tooltip));
  d.put('F', flags);
  d.put('P', page);
  d.put('Rect', rect.map((v) => +num(v)));
  const ref = pdfDoc.addObject(d);
  appendToArray(pdfDoc, page, 'Annots', ref);
  ensureAcroForm(pdfDoc).get('Fields').push(ref);
  return ref;
}

/** Ukuran visual sebuah widget beserta putarannya pada halaman. */
function widgetGeometry(mupdf, pdfDoc, widget, pageIndex) {
  const r = listOf(widget.get('Rect')).map((v) => v.asNumber());
  if (r.length < 4) return { width: 0, height: 0, turn: [1, 0, 0, 1], norm: null };
  return withPageFrame(mupdf, pdfDoc, pageIndex, (frame) => {
    const n = frame.normFromUserRect([Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]);
    return { width: n.wNorm * frame.width, height: n.hNorm * frame.height, turn: visualTurn(frame), norm: n };
  });
}

/** Syarat wajib (seed value) yang ditetapkan pembuat kolom tanda tangan. */
function applySeedValues(fieldDict, options, warnings, { first }) {
  const sv = fieldDict.get('SV');
  if (isNil(sv)) return;
  const ff = sv.get('Ff').isNumber() ? sv.get('Ff').asNumber() : 0;
  const required = (bit) => (ff & (1 << (bit - 1))) !== 0;
  const digests = listOf(sv.get('DigestMethod')).map((d) => (textOf(d) || nameOf(d)).toLowerCase().replace(/-/g, '')).filter(Boolean);
  if (digests.length && !digests.includes(options.hash)) {
    const usable = SIGNING_DIGESTS.find((h) => digests.includes(h));
    if (usable && !options.hashChosen) options.hash = usable;
    else if (required(7)) throw new SignError('SEED_VALUE', `Kolom ini mewajibkan sidik jari ${digests.map(DIGEST_LABEL).join(' / ')}, yang tidak dipakai pada penandatanganan ini.`);
  }
  const handler = nameOf(sv.get('Filter'));
  if (handler && handler !== 'Adobe.PPKLite' && required(1)) throw new SignError('SEED_VALUE', `Kolom ini hanya bisa ditandatangani dengan aplikasi khusus (${handler}).`);
  const filters = listOf(sv.get('SubFilter')).map(nameOf).filter(Boolean);
  if (filters.length && !filters.includes(options.subFilter)) {
    const usable = filters.find((f) => Object.values(SUBFILTERS).includes(f));
    if (usable && !options.subFilterChosen) options.subFilter = usable;
    else if (required(2)) throw new SignError('SEED_VALUE', `Kolom ini mewajibkan format tanda tangan ${filters.join(' / ')}.`);
  }
  const reasons = listOf(sv.get('Reasons')).map(textOf).filter(Boolean);
  if (reasons.length && required(4) && !reasons.includes(options.reason)) {
    throw new SignError('SEED_VALUE', `Kolom ini hanya menerima alasan berikut: ${reasons.join('; ')}.`);
  }
  const stamp = sv.get('TimeStamp');
  if (!isNil(stamp) && !options.timestamp) {
    const url = textOf(stamp.get('URL'));
    const must = stamp.get('Ff').isNumber() && stamp.get('Ff').asNumber() === 1;
    if (must) throw new SignError('SEED_VALUE', `Kolom ini mewajibkan stempel waktu${url ? ` dari ${url}` : ''}. Isi alamat server stempel waktu lalu ulangi.`);
  }
  const mdp = sv.get('MDP', 'P');
  if (mdp.isNumber()) {
    const level = clamp(mdp.asNumber(), 0, 3);
    if (level === 0 && options.level) throw new SignError('SEED_VALUE', 'Kolom ini disiapkan untuk tanda tangan biasa, bukan sertifikasi. Tandatangani tanpa sertifikasi.');
    if (level > 0 && !first) throw new SignError('SEED_VALUE', 'Kolom ini disiapkan untuk mensertifikasi dokumen sebagai tanda tangan pertama, sedangkan dokumen ini sudah bertanda tangan.');
    if (level > 0 && options.level && options.level !== level) throw new SignError('SEED_VALUE', `Kolom ini mewajibkan sertifikasi tingkat ${level}.`);
    if (level > 0) options.level = level;
  }
  if (sv.get('AddRevInfo').isBoolean() && sv.get('AddRevInfo').asBoolean()) warnings.push('Kolom ini meminta data pencabutan sertifikat ikut disimpan. Data itu belum bisa disertakan di sini.');
  if (!isNil(sv.get('Cert'))) warnings.push('Kolom ini membatasi sertifikat yang boleh dipakai. Batasan itu tidak diperiksa di sini; pembaca lain bisa menolaknya.');
  // Pernyataan hukum, penguncian dokumen, dan tampilan tertentu (bit 5, 8, 9) belum punya pilihan di aplikasi ini.
  if ([5, 8, 9].some(required)) warnings.push('Kolom ini punya syarat wajib lain yang belum didukung, jadi pembaca lain bisa menilai tanda tangannya kurang lengkap.');
}

/** Kunci yang tanda tangannya bisa dibuat di sini dan dikenali pembaca PDF lain. */
const SIGNING_KEY_TYPES = new Set(['rsa', 'rsa-pss', 'ec']);

function assertSigningKey(identity) {
  const type = identity.privateKey?.asymmetricKeyType;
  if (type && !SIGNING_KEY_TYPES.has(type)) {
    throw new SignError('UNSUPPORTED_KEY', `Sertifikat ini memakai kunci ${type.toUpperCase()} yang belum bisa dipakai untuk menandatangani PDF. Gunakan sertifikat berkunci RSA atau ECDSA.`);
  }
}

function assertUsableIdentity(identity, allowExpired) {
  const { cert } = identity;
  assertSigningKey(identity);
  const now = new Date();
  if (!canSignDocuments(cert)) throw new SignError('CERT_NOT_FOR_SIGNING', 'Sertifikat ini tidak diterbitkan untuk menandatangani dokumen. Gunakan sertifikat dengan kegunaan tanda tangan digital.');
  if (allowExpired) return;
  if (now > cert.notAfter) throw new SignError('CERT_EXPIRED', `Sertifikat sudah kedaluwarsa sejak ${dateOnly(cert.notAfter)}. Minta sertifikat baru dari penerbit, atau buat yang baru.`);
  if (now < cert.notBefore) throw new SignError('CERT_EXPIRED', `Sertifikat baru berlaku mulai ${dateOnly(cert.notBefore)}.`);
}

/** Server stempel waktu yang diminta, atau null. Permintaan tanpa alamat adalah kekeliruan, bukan berarti "tanpa stempel waktu". */
function normalizeTimestamp(timestamp) {
  if (!timestamp) return null;
  const server = typeof timestamp === 'object' ? timestamp : { url: timestamp === true ? '' : timestamp };
  const url = String(server.url || '').trim();
  if (url) return { ...server, url };
  if (timestamp === true || server.username || server.password) throw new SignError('INVALID_INPUT', 'Isi alamat server stempel waktu (TSA), atau kosongkan semua isiannya.');
  return null;
}

/** Galat milik engine dan modul inti sudah berbahasa Indonesia; pesan teknis lain tidak untuk pengguna. */
function friendlyFailure(err, fallback) {
  if (err instanceof SignError || err instanceof core.PdfOpenError) return failure(err, fallback);
  if (err instanceof UnsupportedAlgorithm) return { ok: false, code: 'UNSUPPORTED', error: err.message };
  core.reportError('pdf-digital-sign-engine', err);
  if (isOutOfMemory(err)) return { ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain atau mulai ulang aplikasi, lalu coba lagi.' };
  return { ok: false, error: fallback };
}

/**
 * Tanda tangani PDF dengan sertifikat. Hasil = byte file sumber + satu revisi baru.
 *
 * Opsi tambahan (semua opsional): existingFieldName, fieldName, certify (1|2|3 atau {level}), lock,
 * digestAlgorithm, signatureFormat ('pkcs7'|'pades'), timestamp ({url, username, password, timeoutMs}),
 * certFingerprint, windowsCertificate (sidik jari dari listWindowsCertificates, pengganti certPath),
 * visibleSeal.{layout, imageDataUrl, imagePath, title, lines, show…, warna, font}.
 */
async function signPdfWithCertificate(payload, onProgress) {
  const {
    filePath,
    certPath,
    certPassword = '',
    reason = '', // pernyataan penanda tangan sendiri, jadi yang tidak diisi dibiarkan kosong
    location = '',
    contactInfo = '',
    visibleSeal = true,
    outputPath = null,
    existingFieldName = '',
    fieldName = '',
    lock = null,
    digestAlgorithm = '',
    signatureFormat = '',
    timestamp = null,
    certFingerprint = '',
    windowsCertificate = '',
    allowExpiredCertificate = false,
  } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  const warnings = [];
  const step = (current, stage, message) => onProgress?.({ current, total: 4, stage, message });

  try {
    step(1, 'prepare', 'Membaca dokumen dan sertifikat…');
    const mupdf = await getMuPDF();
    const identity = windowsCertificate ? await loadWindowsIdentity(windowsCertificate) : loadIdentity(certPath, certPassword, certFingerprint);
    assertUsableIdentity(identity, allowExpiredCertificate);
    const { info } = identity;
    warnings.push(...certificateWarnings(identity.cert));

    const certify = payload?.certify;
    const askedLevel = finiteOr(certify && typeof certify === 'object' ? certify.level : certify === true ? 2 : certify || 0, -1);
    if (![0, 1, 2, 3].includes(askedLevel)) throw new SignError('INVALID_INPUT', 'Tingkat sertifikasi harus 1 (tanpa perubahan), 2 (isi formulir dan tanda tangan), atau 3 (ditambah komentar).');
    if (signatureFormat && !SUBFILTERS[signatureFormat]) throw new SignError('INVALID_INPUT', `Format tanda tangan "${signatureFormat}" tidak dikenal. Pilihan: pkcs7 atau pades.`);
    const digest = String(digestAlgorithm || '').toLowerCase().replace('-', '');
    if (digest && !SIGNING_DIGESTS.includes(digest)) throw new SignError('INVALID_INPUT', `Algoritme "${digestAlgorithm}" tidak didukung. Pilihan: SHA-256, SHA-384, SHA-512.`);
    const options = {
      hash: digest || { 'ECDSA P-384': 'sha384', 'ECDSA P-521': 'sha512' }[info.keyAlgorithm] || 'sha256',
      hashChosen: Boolean(digest),
      subFilter: SUBFILTERS[signatureFormat || 'pkcs7'],
      subFilterChosen: Boolean(signatureFormat),
      reason: String(reason || '').trim(),
      timestamp: normalizeTimestamp(timestamp),
      level: askedLevel,
    };
    const requestedLock = normalizeLock(lock);
    const seal = requestedSeal(visibleSeal);
    const place = String(location || '').trim();

    const source = readSigningSource(mupdf, filePath, password, warnings);
    const before = verifyBytes(mupdf, source, password);
    const signDate = new Date();
    const target = { fieldName: '', pageIndex: 0, notes: [] };

    const build = (pdfDoc, slot) => {
      const notes = [];
      const earlier = assertMayBeSigned(pdfDoc, { certify: options.level });
      if (earlier.length === 0) {
        // Formulir yang meminta pembaca membuat tampilan sendiri akan berubah begitu dibuka, jadi tampilannya ditetapkan dulu.
        notes.push(...settleAppearances(mupdf, pdfDoc));
        releaseReaderRights(pdfDoc, notes);
      }
      return keepingAppearances(pdfDoc, () => prepareSignature(pdfDoc, slot, earlier, notes));
    };
    const prepareSignature = (pdfDoc, { byteRange, size }, earlier, notes) => {
      let fieldRef;
      let widgets;
      let effectiveLock = requestedLock;
      if (existingFieldName) {
        const field = signatureFields(pdfDoc).find((f) => f.name === existingFieldName);
        if (!field) throw new SignError('FIELD_NOT_FOUND', `Kolom tanda tangan "${existingFieldName}" tidak ditemukan di dokumen ini.`);
        if (isSigned(field)) throw new SignError('ALREADY_SIGNED', `Kolom "${existingFieldName}" sudah ditandatangani.`);
        if (earlier.some((f) => isFieldLocked(readSignatureLocks(f.dict.get('V')).fieldLock, field.name))) {
          throw new SignError('DOCUMENT_LOCKED', `Kolom "${existingFieldName}" dikunci oleh tanda tangan sebelumnya.`);
        }
        applySeedValues(field.dict, options, notes, { first: earlier.length === 0 });
        effectiveLock = effectiveLock || readFieldLock(field.dict);
        const pages = mapAnnotationPages(pdfDoc);
        fieldRef = field.dict;
        widgets = field.widgets.map((ref) => ({ ref, pageIndex: pages.get(ref.isIndirect() ? ref.asIndirect() : 0) ?? 0 }));
        target.fieldName = field.name;
      } else {
        if (!isNil(core.getCatalog(pdfDoc).get('AcroForm', 'XFA'))) {
          throw new SignError('XFA_FORM', 'Dokumen ini memakai formulir XFA (Adobe LiveCycle), sehingga kolom tanda tangan baru tidak akan dikenali Acrobat. Cetak dulu menjadi PDF biasa, lalu tandatangani.');
        }
        const waiting = signatureFields(pdfDoc).filter((f) => !isSigned(f)).map((f) => `"${f.name}"`);
        if (waiting.length) notes.push(`Dokumen ini menyediakan kolom tanda tangan yang masih kosong (${enumerate(waiting)}). Tanda tangan ini ditaruh di kolom baru, jadi kolom itu belum terisi.`);
        const pageIndex = resolvePageIndex(visibleSeal?.pageIndex, pdfDoc.countPages());
        const rect = seal ? withPageFrame(mupdf, pdfDoc, pageIndex, (frame) => frame.userRect(frame.boxFromNorm(sealBox(seal)))) : [0, 0, 0, 0];
        target.fieldName = uniqueFieldName(pdfDoc, fieldName);
        fieldRef = newSignatureField(pdfDoc, { name: target.fieldName, pageIndex, rect, flags: 132 }); // Cetak + Terkunci
        widgets = [{ ref: fieldRef, pageIndex }];
      }
      const missing = missingLockFields(pdfDoc, requestedLock);
      if (missing) throw new SignError('FIELD_NOT_FOUND', `Kolom formulir ${missing} tidak ada di dokumen ini. Perbaiki daftar kolom yang dikunci.`);
      markSignaturesExist(pdfDoc);
      target.pageIndex = widgets[0]?.pageIndex ?? 0;
      target.notes = notes;

      const ctx = sealFacts(info, { reason: options.reason, location: place, date: signDate });
      let drawn = 0;
      for (const { ref, pageIndex } of widgets) {
        const { width, height, turn } = widgetGeometry(mupdf, pdfDoc, ref, pageIndex);
        if (width < 0.5 || height < 0.5) continue; // tanda tangan tak terlihat
        const ap = pdfDoc.newDictionary();
        ap.put(
          'N',
          seal
            ? buildSealAppearance(mupdf, pdfDoc, { width, height, turn, seal, ctx, warnings: notes })
            : wrapAppearance(pdfDoc, { W: width, H: height, turn, content: '', resources: pdfDoc.newDictionary() })
        );
        ref.put('AP', ap);
        ref.delete('AS');
        const flags = ref.get('F').isNumber() ? ref.get('F').asNumber() : 0;
        ref.put('F', (flags & ~(2 | 32)) | 132); // tidak tersembunyi, ikut tercetak, terkunci
        drawn++;
      }
      if (seal && !drawn) notes.push('Kolom tanda tangan ini tidak punya kotak di halaman, jadi stempel tidak ditampilkan. Tanda tangannya sendiri tetap berlaku.');
      target.sealExpected = Boolean(seal && drawn);

      const references = [];
      if (options.level) {
        const params = pdfDoc.newDictionary();
        params.put('Type', pdfDoc.newName('TransformParams'));
        params.put('P', options.level);
        params.put('V', pdfDoc.newName('1.2'));
        references.push(signatureReference(pdfDoc, 'DocMDP', params));
      }
      if (effectiveLock) {
        references.push(signatureReference(pdfDoc, 'FieldMDP', lockDictionary(pdfDoc, 'TransformParams', effectiveLock)));
        if (requestedLock) fieldRef.put('Lock', pdfDoc.addObject(lockDictionary(pdfDoc, 'SigFieldLock', effectiveLock)));
        // Mengubah atribut kolom setelah ada tanda tangan lain bisa dianggap perubahan terlarang.
        if (earlier.length === 0) markFieldsReadOnly(pdfDoc, effectiveLock, target.fieldName);
      }
      const texts = { Name: info.subjectCN, Reason: options.reason, Location: place, ContactInfo: contactInfo || info.email };
      const sigRef = pdfDoc.addObject(newSignatureDictionary(pdfDoc, { subFilter: options.subFilter, byteRange, size, signDate, references, texts }));
      fieldRef.put('V', sigRef);
      if (options.level) {
        const root = core.getCatalog(pdfDoc);
        if (!root.get('Perms').isDictionary()) root.put('Perms', pdfDoc.newDictionary());
        root.get('Perms').put('DocMDP', sigRef);
      }
      return sigRef;
    };

    const makeContents = async (digestOf) => {
      step(3, 'sign', options.timestamp ? 'Membuat tanda tangan dan meminta stempel waktu…' : 'Membuat tanda tangan…');
      const { signature, assemble } = await buildCms({
        identity,
        hash: options.hash,
        contentDigest: digestOf(options.hash),
        signingTime: signDate,
        cades: options.subFilter === SUBFILTERS.pades,
        sign: localSigner(identity),
      });
      if (!options.timestamp) return assemble();
      const token = await requestTimestamp(options.timestamp, options.hash, hashOf(options.hash, signature));
      return assemble(attribute(OID.timeStampToken, token));
    };

    step(2, 'write', 'Menyiapkan kolom dan stempel…');
    const size = identity.chain.reduce((n, c) => n + c.der.length, 0) + 2048 + (options.timestamp ? 12288 : 0);
    const signedBytes = await writeSignedRevision(mupdf, { source, password, size, build, makeContents });
    warnings.push(...target.notes);

    step(4, 'verify', 'Memeriksa hasil…');
    const verification = verifyBytes(mupdf, signedBytes, password);
    const own = verification.signatures.find((s) => s.fieldName === target.fieldName);
    if (!own?.signatureValid || !own.coversWholeDocument || (target.sealExpected && !own.visible)) throw new SignError('SIGN_FAILED', 'Tanda tangan yang dibuat tidak lolos pemeriksaan, jadi file tidak disimpan.');
    for (const old of before.signatures) {
      const now = verification.signatures.find((s) => s.fieldName === old.fieldName);
      const holder = old.certSubjectCN || old.name || old.fieldName;
      const usable = (s) => Boolean(s) && !['invalid', 'unverifiable'].includes(s.status);
      if (usable(old) && !usable(now)) {
        throw new SignError('WOULD_BREAK', `Menandatangani dokumen ini akan membatalkan tanda tangan "${holder}", jadi dibatalkan.`);
      }
      if (!usable(old)) warnings.push(`Tanda tangan "${holder}" sudah bermasalah sebelum Anda menandatangani. ${old.statusText}`);
    }
    if (verification.signatures.some((s) => s.changesAfterSigning.some((c) => c.kind === 'signature-overlay' && c.fields.includes(target.fieldName)))) {
      // Tanda tangan tanpa stempel tidak menggambar apa pun; yang berubah hanya tampilan lama kolomnya.
      const cause = target.sealExpected ? 'Stempel Anda menutupi sebagian isi dokumen.' : 'Tampilan lama kolom ini, yang di pembaca PDF lain menutupi sebagian isi, kini hilang.';
      warnings.push(`${cause} Tanda tangan sebelumnya tetap sah, tetapi dokumen akan disebut berubah sesudahnya.`);
    }

    const saved = saveResult(outputPath, core.siblingPath(filePath, '_digitally_signed', '.pdf'), signedBytes);
    return {
      ok: true,
      ...saved,
      certInfo: info,
      fieldName: target.fieldName,
      pageIndex: target.pageIndex,
      signatureCount: verification.signatures.length,
      certificationLevel: options.level,
      ...(own.timestamp ? { timestamp: own.timestamp } : {}),
      verification,
      ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
    };
  } catch (err) {
    return friendlyFailure(err, 'PDF ini gagal ditandatangani karena isinya tidak bisa diproses. Simpan ulang sebagai PDF baru, lalu tandatangani salinannya.');
  }
}

/**
 * Gambar PNG stempel persis seperti yang akan dibuat signPdfWithCertificate, tanpa menandatangani apa pun.
 * `width` x `height` = ukuran kotaknya dalam poin menurut arah baca halaman, `visibleSeal` = pilihan yang sama
 * dengan saat menandatangani, dan `certInfo` = pemilik sertifikat dari inspectCertificate/listWindowsCertificates.
 */
async function previewSeal(payload) {
  const { width, height, visibleSeal = true, certInfo = null, reason = '', location = '', maxEdge = 900 } = payload || {};
  const warnings = [];
  let doc = null;
  let page = null;
  let pixmap = null;
  try {
    const [w, h] = [finiteOr(width, 0), finiteOr(height, 0)];
    if (w < 0.5 || h < 0.5) throw new SignError('INVALID_INPUT', 'Ukuran kotak stempel belum ditentukan.');
    if (!certInfo?.subjectCN) throw new SignError('INVALID_INPUT', 'Pilih sertifikat dulu supaya stempelnya bisa digambar.');
    const seal = requestedSeal(visibleSeal);
    if (!seal) throw new SignError('INVALID_INPUT', 'Stempel sedang dimatikan, jadi tidak ada yang bisa digambar.');

    const mupdf = await getMuPDF();
    doc = new mupdf.PDFDocument();
    const ctx = sealFacts(certInfo, { reason, location, date: new Date() });
    const form = buildSealAppearance(mupdf, doc, { width: w, height: h, turn: [1, 0, 0, 1], seal, ctx, warnings });
    const resources = doc.newDictionary();
    const forms = doc.newDictionary();
    forms.put('Stempel', form);
    resources.put('XObject', forms);
    const box = listOf(form.get('BBox')).map((v) => v.asNumber());
    doc.insertPage(-1, doc.addPage(box, 0, resources, '/Stempel Do'));
    page = doc.loadPage(0);
    const scale = clamp(finiteOr(maxEdge, 900), 16, 4000) / Math.max(box[2], box[3]);
    pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, true);
    const dataUrl = `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
    return withWarnings({ ok: true, dataUrl, pixelWidth: pixmap.getWidth(), pixelHeight: pixmap.getHeight() }, warnings);
  } catch (err) {
    return friendlyFailure(err, 'Pratinjau stempel gagal digambar. Ubah ukuran atau isi stempelnya lalu coba lagi.');
  } finally {
    destroyQuietly(pixmap, page, doc);
  }
}

// ============================================================================
// 12. PERUBAHAN SETELAH DITANDATANGANI
// ============================================================================
/**
 * Tingkat izin terendah (skala DocMDP) yang membolehkan tiap jenis perubahan.
 * Jenis yang tidak terdaftar tidak pernah diizinkan setelah dokumen ditandatangani.
 */
const CHANGE_LEVEL = { validation: 1, metadata: 1, signature: 2, 'signature-overlay': 2, 'timestamp-visible': 2, 'signature-field': 2, 'form-fill': 2, 'form-look': 2, support: 2, annotation: 3, 'field-overlay': 3 };

/**
 * Tidak menyentuh isi maupun isian dokumen, sehingga dokumen tetap boleh disebut utuh. Kolom tanda tangan kosong
 * tidak termasuk: tampilannya terlihat di halaman tetapi belum dijamin siapa pun.
 */
const HARMLESS_CHANGES = new Set(['validation', 'metadata', 'signature', 'support']);

/** Perubahan yang hanya berasal dari gambar stempel, jadi hilang sendiri begitu tanda tangannya dicabut. */
const STAMP_CHANGES = new Set(['signature-overlay', 'timestamp-visible']);

/**
 * Perubahan yang hanya wajar sebagai pengiring, beserta jenis yang boleh diiringinya. Data validasi tidak pernah menjadi
 * alasan perubahan lain; 'timestamp' berarti ada kolom stempel waktu dokumen yang benar-benar ditambahkan.
 */
const COMPANION_OF = {
  support: ['signature', 'signature-field', 'form-fill'],
  'form-setup': ['signature', 'signature-field', 'form-fill', 'timestamp'],
  'form-redraw': ['form-fill'],
  'form-look': ['form-fill'],
  'appearance-names': ['signature', 'signature-field', 'form-fill', 'annotation'],
  tags: ['signature', 'signature-field', 'form-fill', 'annotation', 'timestamp'],
};

/** Pengiring yang tetap disebut dengan namanya sendiri bila tidak ada yang diiringinya; selain ini berarti susunan formulirnya diubah. */
const STANDS_ALONE = new Set(['tags', 'form-look']);

const enumerate = (items, max = 5) => {
  const unique = [...new Set(items)];
  if (unique.length > max) return `${unique.slice(0, max).join(', ')}, dan ${unique.length - max} lainnya`;
  return unique.length > 1 ? `${unique.slice(0, -1).join(', ')} dan ${unique[unique.length - 1]}` : unique.join('');
};
/** Kalimat utuh; nama seperti "PT Contoh Tbk." tidak boleh berakhir dengan dua titik. */
const sentence = (text) => `${text.replace(/\.$/, '')}.`;
const onFields = (c) => (c.fields.length ? ` (kolom ${enumerate(c.fields)})` : '');
const onPages = (c) => (c.pages.length ? ` di halaman ${enumerate(c.pages.map((p) => p + 1), 8)}` : '');
const verbOf = (c, added, removed, changed) => {
  const verbs = new Set(c.verbs);
  return verbs.size === 1 && verbs.has('add') ? added : verbs.size === 1 && verbs.has('remove') ? removed : changed;
};

const revealsOnly = (c) => c.verbs.length > 0 && c.verbs.every((v) => v === 'reveal');
const drawsOnly = (c) => c.verbs.length > 0 && c.verbs.every((v) => v === 'draw');
const revealText = (c) => `tampilan lama kolom tanda tangan ${enumerate(c.fields)}, yang di pembaca PDF lain menutupi sebagian isi${onPages(c)}, kini hilang`;

/** Kalimat untuk tiap jenis perubahan; dipakai setelah kata "sesudahnya". */
const CHANGE_TEXT = {
  validation: () => 'data validasi atau stempel waktu dokumen ditambahkan',
  metadata: () => 'properti dokumen diperbarui',
  signature: (c) => `dokumen ditandatangani lagi oleh ${enumerate(c.names)}`,
  'signature-overlay': (c) => (revealsOnly(c) ? revealText(c) : `stempel tanda tangan ${enumerate(c.names)} menutupi sebagian isi${onPages(c)}`),
  'timestamp-visible': (c) => `stempel waktu dokumen digambar${onPages(c)}`,
  'signature-field': (c) => `kolom tanda tangan disiapkan${onFields(c)}`,
  'field-overlay': (c) =>
    revealsOnly(c)
      ? revealText(c)
      : drawsOnly(c)
        ? `kolom tanda tangan ${enumerate(c.fields)} menggambar tulisan atau gambar baru${onPages(c)}`
        : `kolom tanda tangan ${enumerate(c.fields)} menutupi sebagian isi${onPages(c)}`,
  'form-fill': (c) => `isi formulir diubah${onFields(c)}`,
  'form-look': (c) => `tampilan isian formulir diubah${onFields(c)}`,
  support: () => 'data pendukung formulir disesuaikan',
  annotation: (c) => `komentar atau anotasi ${verbOf(c, 'ditambahkan', 'dihapus', 'diubah')}${onPages(c)}`,
  'page-content': (c) => `isi halaman ${enumerate(c.pages.map((p) => p + 1), 8)} diubah`,
  'page-structure': (c) => enumerate(c.names),
  'form-structure': (c) => `susunan formulir diubah${onFields(c)}`,
  'signature-removed': (c) => `tanda tangan lain dihapus atau diganti${onFields(c)}`,
  'signature-appearance': (c) => `tampilan tanda tangan diubah${onFields(c)}`,
  script: () => 'skrip atau aksi otomatis ditambahkan atau diubah',
  attachment: () => 'lampiran diubah',
  layer: () => 'pengaturan layer diubah',
  navigation: () => 'bookmark atau navigasi dokumen diubah',
  tags: () => 'struktur aksesibilitas (tag) diubah',
  'tag-text': () => 'teks pengganti pada tag aksesibilitas diubah',
  security: () => 'pengaturan keamanan dokumen diubah',
  'locked-field': (c) => `kolom yang sudah dikunci diubah${onFields(c)}`,
  unknown: (c) => `ada perubahan lain yang tidak dikenali${c.names.length ? ` (${enumerate(c.names)})` : ''}`,
  'unknown-data': () => 'ada data tambahan yang tidak dikenali di akhir file',
  unreadable: () => 'ada perubahan yang tidak bisa diurai karena struktur filenya rusak',
};

class ChangeLog {
  constructor() {
    this.items = new Map();
  }

  add(kind, { page = null, field = null, name = null, verb = null, existing = false } = {}) {
    if (!this.items.has(kind)) this.items.set(kind, { kind, pages: [], fields: [], names: [], verbs: [], lockable: [] });
    const c = this.items.get(kind);
    const put = (list, value) => value !== null && !list.includes(value) && list.push(value);
    put(c.pages, page);
    put(c.fields, field);
    put(c.names, name);
    put(c.verbs, verb);
    if (existing) put(c.lockable, field);
  }

  list() {
    return [...this.items.values()];
  }

  /** Dipanggil sekali setelah semua dibandingkan: pengiring yang punya alasan menjadi 'support', yang berdiri sendiri disebut apa adanya. */
  settleCompanions() {
    const has = (kind) => (kind === 'timestamp' ? Boolean(this.items.get('validation')?.fields.length) : this.items.has(kind));
    for (const [kind, partners] of Object.entries(COMPANION_OF)) {
      if (!this.items.delete(kind)) continue;
      const partner = partners.find(has);
      if (!partner) this.add(STANDS_ALONE.has(kind) ? kind : 'form-structure');
      // Stempel waktu dokumen boleh ditambahkan di tingkat sertifikasi mana pun, begitu juga pengaturan yang dibawanya.
      else if (partner !== 'timestamp') this.add('support');
    }
  }
}

/** Satu versi dokumen beserta cache yang dipakai saat membandingkannya dengan versi lain. */
class Revision {
  constructor(pdfDoc) {
    this.doc = pdfDoc;
    this.size = pdfDoc.countObjects();
    this.texts = new Map();
    this.digests = new Map();
    this.pages = Array.from({ length: pdfDoc.countPages() }, (_, i) => pdfDoc.findPage(i));
    this.pageIndex = new Map(this.pages.map((p, i) => [p.isIndirect() ? p.asIndirect() : -i, i]));
    const root = pdfDoc.getTrailer().get('Root');
    this.rootNumber = root.isIndirect() ? root.asIndirect() : 0;
    this.fields = new Map();
    this.groups = new Map(); // simpul formulir yang hanya menaungi kolom lain
    this.widgets = new Set();
    for (const f of listFields(pdfDoc, this.groups)) {
      let key = f.name;
      while (this.fields.has(key)) key += '\u0000';
      this.fields.set(key, f);
      // Anotasi jenis lain bisa diselipkan sebagai anak kolom; yang seperti itu dibahas sebagai anotasi biasa.
      for (const ref of [f.dict, ...f.widgets]) if (ref.isIndirect() && ['Widget', ''].includes(nameOf(ref.get('Subtype')))) this.widgets.add(ref.asIndirect());
    }
  }

  /** Isi objek sebagai teks. Kamus sebuah stream dirangkai sendiri karena resolve() pada stream hanya mengembalikan rujukannya. */
  text(number) {
    if (!this.texts.has(number)) {
      const ref = number < this.size ? this.doc.newIndirect(number) : null;
      let text = 'null';
      if (ref?.isStream()) {
        const parts = [];
        ref.forEach((value, key) => parts.push(`/${key} ${value.toString(true, true)}`));
        text = `<<${parts.join('')}>>`;
      } else if (ref) {
        const obj = ref.resolve();
        text = obj.toString(true, true);
        destroyQuietly(obj);
      }
      this.texts.set(number, text);
      destroyQuietly(ref);
    }
    return this.texts.get(number);
  }

  /** Peta balik rujukan: nomor objek → objek yang merujuknya. */
  get users() {
    if (!this.usersCache) {
      this.usersCache = new Map();
      for (let n = 1; n < this.size; n++) {
        // Panjang angka dibatasi supaya string heksadesimal yang panjang tidak membuat pencarian ini kuadratik.
        for (const m of this.text(n).matchAll(/\b(\d{1,10}) \d{1,5} R\b/g)) {
          const target = Number(m[1]);
          if (!this.usersCache.has(target)) this.usersCache.set(target, []);
          this.usersCache.get(target).push(n);
        }
      }
    }
    return this.usersCache;
  }

  /** Sidik jari isi stream seperti tersimpan ('' bila bukan stream). */
  streamDigest(number) {
    if (!this.digests.has(number)) {
      let value = '';
      const ref = number < this.size ? this.doc.newIndirect(number) : null;
      if (ref?.isStream()) value = digestOfBuffer(() => ref.readRawStream()) ?? `tak terbaca ${this.size}-${Math.random()}`;
      this.digests.set(number, value);
      destroyQuietly(ref);
    }
    return this.digests.get(number);
  }

  /** Simpul /Pages; daftar /Kids-nya tidak ikut menggambar halaman mana pun. */
  get treeNodes() {
    if (!this.treeCache) {
      this.treeCache = new Set();
      const work = [core.getCatalog(this.doc).get('Pages')];
      while (work.length && this.treeCache.size < 1e5) {
        const node = work.pop();
        if (!node.isIndirect() || !node.get('Kids').isArray() || this.treeCache.has(node.asIndirect())) continue;
        this.treeCache.add(node.asIndirect());
        work.push(...listOf(node.get('Kids')));
      }
    }
    return this.treeCache;
  }

  /**
   * Halaman menurut pohonnya sendiri (/Kids), urut; jumlah yang tercatat di pohon bisa keliru. Halaman berupa objek tersendiri dikenali
   * dari nomornya, halaman yang ditulis langsung di /Kids dari letaknya: "induk/urutan".
   */
  get leafNumbers() {
    if (!this.leafCache) {
      const out = [];
      const seen = new Set();
      this.directLeafCache = new Map();
      const visit = (node, depth, path) => {
        // Entri kosong atau rusak di /Kids dilewati, seperti oleh pembaca PDF.
        if (!node.isDictionary()) return;
        const n = node.isIndirect() ? node.asIndirect() : 0;
        if (depth > 64 || out.length > 1e6 || (n && seen.has(n))) return;
        seen.add(n);
        const here = n || path;
        if (node.get('Kids').isArray()) listOf(node.get('Kids')).forEach((kid, i) => visit(kid, depth + 1, `${here}/${i}`));
        else {
          out.push(here);
          if (!n) this.directLeafCache.set(here, node);
        }
      };
      visit(core.getCatalog(this.doc).get('Pages'), 0, 'akar');
      this.leafCache = out;
    }
    return this.leafCache;
  }

  /** Objek halaman di letak itu menurut leafNumbers. */
  leafObject(key) {
    if (typeof key === 'number') return this.doc.newIndirect(key);
    return this.leafNumbers && this.directLeafCache.get(key);
  }

  get leaves() {
    return this.leafNumbers.join();
  }

  /** Semua kotak di halaman: nomor objek → { pages, parent }. */
  get boxes() {
    if (!this.boxCache) {
      this.boxCache = new Map();
      this.pages.forEach((pageObj, page) => {
        for (const ref of listOf(pageObj.get('Annots'))) {
          if (!ref.isIndirect()) continue;
          const n = ref.asIndirect();
          if (!this.boxCache.has(n)) this.boxCache.set(n, { pages: [], parent: ref.get('Parent').isIndirect() ? ref.get('Parent').asIndirect() : 0 });
          this.boxCache.get(n).pages.push(page);
        }
      });
    }
    return this.boxCache;
  }

  /** Isi objek tanpa kunci `skip`, dalam bentuk teks. */
  partOf(number, skip) {
    const ref = this.doc.newIndirect(number);
    const parts = [];
    try {
      ref.forEach((value, key) => skip.has(String(key)) || parts.push(`/${key} ${value.toString(true, true)}`));
    } finally {
      destroyQuietly(ref);
    }
    return `<<${parts.join('')}>>`;
  }

  /**
   * Sidik jari semua yang dibaca saat sebuah halaman digambar: sidik jari yang sama berarti gambarnya pasti sama. Rujukan diikuti
   * apa pun nama kuncinya; yang dilewati hanya penghubung pohon halaman (/Kids, juga /Parent dan /Annots halaman lain) dan
   * katalog, yang kuncinya dinilai satu per satu di compareCatalog. Bahan formulir dan layer milik dokumen ikut dihitung.
   */
  pagePrint(index) {
    this.prints ??= new Map();
    if (!this.prints.has(index)) {
      const page = this.pages[index];
      const own = page.isIndirect() ? page.asIndirect() : 0;
      const form = core.getCatalog(this.doc).get('AcroForm');
      const inputs = ['NeedAppearances', 'DA', 'Q', 'DR'].map((key) => `/${key} ${form.isDictionary() ? form.get(key).toString(true, true) : 'null'}`);
      this.prints.set(index, this.printOf([own ? `${own} 0 R` : page.toString(true, true), core.getCatalog(this.doc).get('OCProperties').toString(true, true), ...inputs], own));
    }
    return this.prints.get(index);
  }

  /** Sidik jari formulir milik dokumen saja: berubah berarti pembaca bisa menggambar ulang semua isian. */
  get formPrint() {
    const form = core.getCatalog(this.doc).get('AcroForm');
    this.formCache ??= this.printOf(['NeedAppearances', 'DA', 'Q', 'DR'].map((key) => `/${key} ${form.isDictionary() ? form.get(key).toString(true, true) : 'null'}`), 0);
    return this.formCache;
  }

  printOf(texts, ownPage) {
    const hash = crypto.createHash('sha256');
    const queue = [];
    const seen = new Set();
    const take = (text) => {
      hash.update(text);
      for (const m of text.matchAll(REFERENCE)) {
        const n = Number(m[1]);
        if (seen.has(n) || n === this.rootNumber) continue;
        seen.add(n);
        queue.push(n);
      }
    };
    texts.forEach(take);
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i];
      hash.update(`|${n}:`);
      if (n >= this.size) hash.update('null');
      else if (this.treeNodes.has(n)) take(this.partOf(n, TREE_LINKS));
      else if (n !== ownPage && this.pageIndex.has(n)) take(this.partOf(n, PAGE_LINKS));
      else {
        take(this.text(n));
        hash.update(this.streamDigest(n));
      }
    }
    return hash.digest('base64');
  }
}

/** Rujukan "12 0 R" di teks objek; teks di dalam string tidak termasuk. */
const REFERENCE = /\b(\d{1,10}) \d{1,5} R\b/g;
const withoutStrings = (text) => text.replace(/\((?:[^()\\]|\\[\s\S])*\)/g, '()');

/** Penghubung pohon halaman: tidak ikut menentukan gambar halaman yang sedang digambar. */
const TREE_LINKS = new Set(['Kids']);
const PAGE_LINKS = new Set(['Parent', 'Annots']);

/** null bila tidak terbaca; pemanggil tidak boleh menganggap dua isi yang tak terbaca itu sama. */
function digestOfBuffer(read) {
  let buf = null;
  try {
    buf = read();
    return hashOf('sha256', buf.asUint8Array()).toString('base64');
  } catch (err) {
    passOutOfMemory(err);
    return null;
  } finally {
    destroyQuietly(buf);
  }
}

/** Pembanding dua revisi. Semua objek dibandingkan, jadi perubahan tidak bisa bersembunyi di tempat yang tidak dilihat. */
class RevisionDiff {
  /** `sources` = { mupdf, before(), after() }: pembuka salinan tersendiri tiap versi untuk digambar. */
  constructor(mupdf, before, after, sources = null) {
    this.mupdf = mupdf;
    this.sources = sources;
    this.before = before;
    this.after = after;
    this.log = new ChangeLog();
    this.affected = new Set();
    this.explained = new Set(); // objek yang isinya sudah ikut dibandingkan
    this.harmless = new Set(); // objek yang hanya dijelaskan oleh data validasi, metadata, atau nilai tanda tangan baru
    this.marked = new Map(); // nomor kotak → peran perubahan yang menjelaskan gambarnya
    const total = Math.max(before.size, after.size);
    this.changed = [];
    for (let n = 1; n < total; n++) {
      if (before.text(n) !== after.text(n) || before.streamDigest(n) !== after.streamDigest(n)) this.changed.push(n);
    }
    if (this.changed.length) this.spread(this.changed);
  }

  /**
   * Tandai juga semua objek yang lewat rujukan memuat objek yang berubah. Halaman dan katalog menjadi batas karena
   * dibandingkan tersendiri (tanda tangan yang mengunci kolom merujuk balik ke katalog), kecuali bagi yang menggambar
   * langsung dari isinya.
   */
  spread(changed) {
    const { users } = this.after;
    const queue = [...changed];
    changed.forEach((n) => this.affected.add(n));
    while (queue.length) {
      const n = queue.pop();
      const drawnFrom = this.after.pageIndex.has(n) || n === this.after.rootNumber ? new RegExp(`${DRAWING_LINK}${n} \\d+ R\\b`) : null;
      for (const user of users.get(n) || []) {
        if (this.affected.has(user) || (drawnFrom && !drawnFrom.test(this.after.text(user)))) continue;
        this.affected.add(user);
        queue.push(user);
      }
    }
  }

  /**
   * Sama persis sampai ke objek yang dirujuk? Memakai antrean karena daftar bookmark bisa berantai ribuan simpul.
   * `via` = kunci tempat nilai itu berada; halaman, katalog, dan kolom hanya dilewati bila sekadar ditunjuk.
   */
  same(first, second, { ignore = null, via = '' } = {}) {
    const seen = new Set();
    const work = [[first, second, via, ignore, false]];
    while (work.length) {
      const [a, b, key, skip, within] = work.pop();
      // Di dalam bahan gambar, nama kunci dipilih pembuat dokumen: tidak ada yang dilewati sejak itu.
      const drawn = within || DRAWING_KEYS.has(key);
      if (a.isIndirect() && b.isIndirect()) {
        const [m, n] = [a.asIndirect(), b.asIndirect()];
        const [pageA, pageB] = [this.before.pageIndex.get(m), this.after.pageIndex.get(n)];
        if (!drawn && (pageA !== undefined || pageB !== undefined)) {
          if (m !== n && pageA !== pageB) return false;
          continue;
        }
        if (m === n && (!this.affected.has(m) || (!drawn && m === this.after.rootNumber) || (!drawn && FIELD_LINK_KEYS.has(key) && this.isFieldObject(a, b, m)))) continue;
        const pair = `${m}:${n}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
      }
      const [x, y] = [deref(a), deref(b)];
      if (isBareLink(a, x) || isBareLink(b, y)) {
        work.push([x, y, key, skip, drawn]);
        continue;
      }
      if (x.isNull() || y.isNull()) {
        if (x.isNull() !== y.isNull()) return false;
        continue;
      }
      const stream = a.isStream();
      if (stream !== b.isStream()) return false;
      if (x.isDictionary()) {
        if (!y.isDictionary()) return false;
        if (stream && !this.sameStream(a, b)) return false;
        for (const inner of new Set([...keysOf(x), ...keysOf(y)])) {
          if (skip?.has(inner) || (stream && STREAM_KEYS.has(inner))) continue;
          work.push([x.get(inner), y.get(inner), inner, null, drawn]);
        }
      } else if (x.isArray()) {
        if (!y.isArray() || x.length !== y.length) return false;
        for (let i = 0; i < x.length; i++) work.push([x.get(i), y.get(i), key, null, drawn]);
      } else if (x.toString(true, true) !== y.toString(true, true)) return false;
    }
    return true;
  }

  /** Kolom formulir dibahas lengkap di compareFields, jadi daftar yang hanya merujuknya (mis. urutan hitung) tidak ikut dianggap berubah. */
  isFieldObject(a, b, number) {
    return this.before.widgets.has(number) && this.after.widgets.has(number) && !a.isStream() && !b.isStream();
  }

  sameStream(a, b) {
    const equal = (x, y) => x !== null && x === y;
    // Parameter penyandian bisa merujuk stream lain yang ikut membentuk gambarnya (JBIG2Globals).
    if (['Filter', 'DecodeParms'].every((k) => this.same(a.get(k), b.get(k))) && equal(digestOfBuffer(() => a.readRawStream()), digestOfBuffer(() => b.readRawStream()))) return true;
    return equal(digestOfBuffer(() => a.readStream()), digestOfBuffer(() => b.readStream()));
  }

  changedKeys(a, b, { ignore = null, inherited = null, harmless = () => false } = {}) {
    const read = (dict, key) => (inherited?.has(key) ? dict.getInheritable(key) : dict.get(key));
    const keys = new Set([...keysOf(a), ...keysOf(b), ...(inherited || [])]);
    return [...keys].filter((key) => {
      if (ignore?.has(key)) return false;
      this.explain(read(b, key), null, harmless(key) ? this.harmless : this.explained);
      return !this.same(read(a, key), read(b, key), { via: key });
    });
  }

  /** Halaman, katalog, dan kolom dibandingkan di tempatnya sendiri. */
  isLandmark(number) {
    const { after } = this;
    return number === after.rootNumber || after.pageIndex.has(number) || after.widgets.has(number) || after.groups.has(number);
  }

  /** Catat semua objek di balik nilai yang ikut dibandingkan. Yang tidak pernah tercatat dilaporkan oleh hasUnexplained(). */
  explain(value, ignore = null, into = this.explained) {
    const queue = [];
    const fresh = (n, landmarkToo) => !into.has(n) && !this.explained.has(n) && this.affected.has(n) && (landmarkToo || !this.isLandmark(n));
    // Rujukan dicari dari teks objek yang sudah tersimpan; larik angka yang panjang (lebar huruf) tidak perlu diurai satu per satu.
    const take = (text) => {
      for (const m of withoutStrings(text).matchAll(REFERENCE)) {
        const n = Number(m[1]);
        if (!fresh(n, false)) continue;
        into.add(n);
        queue.push(n);
      }
    };
    if (value.isIndirect()) {
      const n = value.asIndirect();
      if (!fresh(n, Boolean(ignore))) return;
      into.add(n);
      if (!ignore) queue.push(n);
    }
    if (ignore) {
      const dict = deref(value);
      keysOf(dict).forEach((key) => ignore.has(key) || take(dict.get(key).toString(true, true)));
    } else if (!value.isIndirect()) take(value.toString(true, true));
    for (let i = 0; i < queue.length; i++) take(this.after.text(queue[i]));
  }

  /**
   * Jaring pengaman: adakah objek yang berubah dan masih terpakai, tetapi tidak tersentuh perbandingan mana pun? Wadah objek,
   * tabel rujukan, dan sisa pengeditan tidak terjangkau dari katalog, jadi tidak pernah dipakai pembaca mana pun.
   */
  hasUnexplained() {
    const { users, rootNumber } = this.after;
    const queue = this.changed.filter((n) => !this.explained.has(n) && !this.isLandmark(n) && (!this.harmless.has(n) || this.isDrawnOrFilled(n)));
    const seen = new Set(queue);
    while (queue.length) {
      for (const user of users.get(queue.pop()) || []) {
        if (user === rootNumber) return true;
        if (seen.has(user)) continue;
        seen.add(user);
        queue.push(user);
      }
    }
    return false;
  }

  /** Dipakai halaman, kotak, atau kolom? Data validasi dan metadata yang menunjuk objek seperti itu tidak menjadi alasannya berubah. */
  isDrawnOrFilled(number) {
    const { users, rootNumber, fields } = this.after;
    // Nilai tanda tangan memang dirujuk kolomnya sendiri lewat /V; rujukan itu bukan pemakaian di halaman.
    this.valueLinks ??= new Set([...fields.values()].filter((f) => f.dict.get('V').isIndirect()).map((f) => `${f.num}:${f.dict.get('V').asIndirect()}`));
    const queue = [number];
    const seen = new Set(queue);
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i];
      if (i && this.isLandmark(n) && n !== rootNumber) return true;
      for (const user of users.get(n) || []) {
        if (seen.has(user) || user === rootNumber || this.valueLinks.has(`${user}:${n}`)) continue;
        seen.add(user);
        queue.push(user);
      }
    }
    return false;
  }

  run() {
    const { log } = this;
    // Trailer ikut diperiksa: file bisa memuat katalog kedua sejak awal, lalu dialihkan ke sana tanpa mengubah satu objek pun.
    const entry = (rev, key) => rev.doc.getTrailer().get(key).toString(true, true);
    const redirected = ['Root', 'Info', 'Encrypt'].some((key) => entry(this.before, key) !== entry(this.after, key));
    if (this.affected.size || this.before.size !== this.after.size || redirected) {
      this.compareTrailer();
      this.compareCatalog();
      this.comparePages();
      this.compareFields();
      this.compareTagText();
      log.settleCompanions();
      // Dokumen yang sudah pasti berubah terlarang tidak membutuhkan alasan tambahan.
      if (log.list().every((c) => CHANGE_LEVEL[c.kind])) {
        if (this.hasUnexplained()) log.add('unknown');
        this.comparePictures();
      }
    }
    return log.list();
  }

  compareTrailer() {
    const [a, b] = [this.before.doc.getTrailer(), this.after.doc.getTrailer()];
    for (const [key, kind] of [['Info', 'metadata'], ['Encrypt', 'security']]) {
      if (!this.same(a.get(key), b.get(key))) this.log.add(kind);
      this.explain(b.get(key));
    }
  }

  compareCatalog() {
    const [a, b] = [core.getCatalog(this.before.doc), core.getCatalog(this.after.doc)];
    const harmless = (key) => HARMLESS_CHANGES.has(CATALOG_KEY_KIND[key]);
    for (const key of this.changedKeys(a, b, { ignore: new Set(['Pages', 'AcroForm', 'Names', 'Perms']), harmless })) {
      if (key === 'Outlines' && this.sameOutline(a.get(key), b.get(key))) continue;
      const kind = CATALOG_KEY_KIND[key];
      this.log.add(kind || 'unknown', kind ? {} : { name: key });
    }
    const dictOf = (root, key) => (root.get(key).isDictionary() ? root.get(key) : null);
    const empty = this.after.doc.newDictionary();
    const compareInner = (key, kindOf) => {
      const [x, y] = [dictOf(a, key) || empty, dictOf(b, key) || empty];
      for (const inner of this.changedKeys(x, y)) {
        const kind = kindOf(inner, x, y);
        if (kind !== '') this.log.add(kind || 'unknown', kind ? {} : { name: `${key}/${inner}` });
      }
      this.cover(b.get(key));
    };
    compareInner('Names', (key) => NAMES_KEY_KIND[key]);
    // DocMDP yang baru dipasang adalah bagian dari sertifikasi; yang lama hilang berarti sertifikasinya dihapus.
    compareInner('Perms', (key, x) => (key === 'DocMDP' ? (isNil(x.get(key)) ? 'support' : 'signature-removed') : 'metadata'));
    const fillable = [...this.before.fields.values()].some((f) => f.type !== 'Sig');
    compareInner('AcroForm', (key, x, y) => {
      if (key === 'Fields') return ''; // kolomnya dibahas satu per satu di compareFields
      if (key === 'XFA') return this.xfaKind(x, y);
      if (key === 'DR') return this.keepsFormFonts(a, b) ? 'form-setup' : 'form-structure';
      if (key === 'NeedAppearances') {
        const redraws = (form) => form.get(key).isBoolean() && form.get(key).asBoolean();
        if (redraws(x) === redraws(y)) return '';
        if (!fillable) return 'form-setup';
        // Menyala: pembaca menggambar ulang isian dari nilainya. Padam: yang tampil adalah gambar tersimpannya, wajar setelah isian dirapikan.
        return redraws(y) ? 'form-redraw' : 'form-look';
      }
      if (key === 'DA' || key === 'Q') return fillable && !isNil(x.get(key)) ? 'form-structure' : 'form-setup';
      return { SigFlags: 'form-setup', CO: 'form-structure' }[key];
    });
  }

  /**
   * Bookmark dibandingkan menurut artinya: judul, tujuan, gaya, dan urutannya. Tautan balik (/Parent, /Prev, /Last, /Count) yang
   * dibetulkan pembaca PDF saat membacanya tidak mengubah apa pun yang terlihat.
   */
  sameOutline(first, second) {
    const items = (node, seen) => {
      const out = [];
      for (let item = node.get('First'); item.isDictionary() && seen.size < 1e5; item = item.get('Next')) {
        const n = item.isIndirect() ? item.asIndirect() : `langsung${seen.size}`;
        if (seen.has(n)) break;
        seen.add(n);
        out.push(item);
      }
      return out;
    };
    const [seenA, seenB] = [new Set(), new Set()];
    const work = [[first, second]];
    while (work.length) {
      const [x, y] = work.pop();
      const [a, b] = [items(x, seenA), items(y, seenB)];
      if (a.length !== b.length || seenA.size >= 1e5) return false;
      for (let i = 0; i < a.length; i++) {
        if (!OUTLINE_KEYS.every((key) => this.same(a[i].get(key), b[i].get(key), { via: key }))) return false;
        work.push([a[i], b[i]]);
      }
    }
    return true;
  }

  /** Wadah (larik atau kamus) yang isinya dibandingkan satu per satu. */
  cover(ref) {
    if (ref.isIndirect()) this.explained.add(ref.asIndirect());
  }

  /** Font formulir boleh bertambah, tetapi font lama yang ditukar bisa mengubah huruf yang tampil di isian. */
  keepsFormFonts(a, b) {
    return ['Font', 'Encoding'].every((group) => {
      const [x, y] = [a, b].map((root) => root.get('AcroForm', 'DR', group));
      return keysOf(x).every((name) => this.same(x.get(name), y.isDictionary() ? y.get(name) : this.after.doc.newNull()));
    });
  }

  /** Pada formulir XFA hanya paket data yang berubah saat diisi; perubahan templat berarti formulirnya diubah. */
  xfaKind(a, b) {
    const packets = (form) => {
      const list = listOf(form.get('XFA'));
      const map = new Map();
      for (let i = 0; i + 1 < list.length; i += 2) map.set(textOf(list[i]), list[i + 1]);
      return map;
    };
    const [x, y] = [packets(a), packets(b)];
    if (!x.size || !y.size) return 'form-structure';
    const nothing = this.after.doc.newNull();
    const touched = [...new Set([...x.keys(), ...y.keys()])].filter((k) => !this.same(x.get(k) || nothing, y.get(k) || nothing));
    return touched.every((k) => ['datasets', 'form', 'localeSet', 'xmpmeta'].includes(k)) ? 'form-fill' : 'form-structure';
  }

  /**
   * Tag baru wajar saat kolom ditambahkan, tetapi teks pengganti pada tag lama, atau tag baru untuk isi halaman yang sudah ada, ikut
   * terbaca saat dokumennya disalin atau dibacakan.
   */
  compareTagText() {
    const isTag = (o) => o.isDictionary() && (nameOf(o.get('Type')) === 'StructElem' || (o.get('S').isName() && o.get('P').isDictionary()));
    const isMark = (k) => k.isNumber() || (k.isDictionary() && nameOf(k.get('Type')) === 'MCR');
    const marks = (tag) => (isTag(tag) ? [tag.get('K'), ...listOf(tag.get('K'))].filter(isMark) : []).map((k) => k.toString(true, true)).join();
    for (const n of this.changed) {
      if (n >= this.after.size) continue;
      const [a, b] = [n < this.before.size ? this.before.doc.newIndirect(n) : this.after.doc.newNull(), this.after.doc.newIndirect(n)];
      const reworded = () => (isTag(a) ? ['S', 'Alt', 'ActualText', 'E', 'T', 'Lang'].some((k) => !this.same(a.get(k), b.get(k))) : !isNil(b.get('ActualText')));
      if (isTag(b) && (marks(a) !== marks(b) || reworded())) this.log.add('tag-text');
      destroyQuietly(a, b);
    }
  }

  comparePages() {
    const { before, after, log } = this;
    const numberOf = (p) => (p.isIndirect() ? p.asIndirect() : 0);
    const pairs = [];
    this.pagePairs = [];
    // Pohon yang jumlah halamannya tercatat keliru bisa dibetulkan pembaca; halaman yang sama dengan urutan yang sama berarti tidak ada yang berubah.
    const common = Math.min(before.pages.length, after.pages.length);
    const aligned = before.pages.length === after.pages.length || before.leaves === after.leaves;
    if (aligned && before.pages.slice(0, common).every((p, i) => numberOf(p) === numberOf(after.pages[i]) || !after.pageIndex.has(numberOf(p)))) {
      after.pages.slice(0, common).forEach((p, i) => pairs.push([before.pages[i], p, i]));
      // Jumlah yang diturunkan menyembunyikan halaman yang ditandatangani, walau pohonnya sendiri tetap sama.
      if (after.pages.length < before.pages.length) log.add('page-structure', { name: `${before.pages.length - after.pages.length} halaman dihapus` });
    } else {
      const added = after.pages.filter((p) => !before.pageIndex.has(numberOf(p))).length;
      const removed = before.pages.filter((p) => !after.pageIndex.has(numberOf(p))).length;
      if (added) log.add('page-structure', { name: `${added} halaman ditambahkan` });
      if (removed) log.add('page-structure', { name: `${removed} halaman dihapus` });
      if (!added && !removed) log.add('page-structure', { name: 'urutan halaman diubah' });
      after.pages.forEach((p, i) => {
        if (before.pageIndex.has(numberOf(p))) pairs.push([before.pages[before.pageIndex.get(numberOf(p))], p, i]);
      });
    }
    for (const [a, b, index] of pairs) {
      this.pagePairs.push([before.pageIndex.get(numberOf(a)) ?? index, index]);
      this.comparePage(a, b, index);
    }
    // Halaman di pohon yang tidak ikut terhitung tetap ditandatangani dan bisa tampil di pembaca lain. Gambarnya tidak bisa dibuat,
    // jadi bahan gambarnya dibandingkan apa adanya.
    const paired = new Set(pairs.flatMap(([a, b]) => [numberOf(a), numberOf(b)]));
    // Halaman langsung yang terhitung dan dipasangkan dengan dirinya sendiri sudah dibandingkan di atas. Yang dipasangkan dengan
    // halaman lain (misalnya setelah /Count diubah) tetap dibandingkan menurut letaknya.
    const samePair = new Set(pairs.flatMap(([a, b]) => (a.isIndirect() || b.isIndirect() ? [] : [`${a.pointer}|${b.pointer}`])));
    const signedLeaves = new Set(before.leafNumbers);
    after.leafNumbers.forEach((n, index) => {
      if (paired.has(n) || !signedLeaves.has(n)) return;
      if (typeof n !== 'number' && samePair.has(`${before.leafObject(n).pointer}|${after.leafObject(n).pointer}`)) return;
      this.comparePage(before.leafObject(n), after.leafObject(n), index);
    });
    // Urutan halaman dinilai dari maknanya: simpul pohon yang ditata ulang pembaca lain bukan perubahan selama urutannya sama.
    if (before.leaves !== after.leaves && !log.items.has('page-content') && !log.items.has('page-structure')) log.add('page-structure', { name: 'susunan halaman diubah' });
    this.explain(core.getCatalog(after.doc).get('Pages'));
  }

  comparePage(a, b, index) {
    const { log } = this;
    const numberOf = (p) => (p.isIndirect() ? p.asIndirect() : 0);
    if (numberOf(a) === numberOf(b) && numberOf(a) && !this.affected.has(numberOf(a))) return;
    // Objek halaman yang sekaligus stream bisa dipakai sebagai gambar di halaman lain.
    if ((a.isStream() || b.isStream()) && !(a.isStream() && b.isStream() && this.sameStream(a, b))) log.add('page-content', { page: index });
    for (const key of this.changedKeys(a, b, { ignore: PAGE_KEYS_IGNORED, inherited: PAGE_KEYS_INHERITED })) {
      log.add(PAGE_KEY_KIND[key] || 'page-content', { page: index });
    }
    if (!sameType(a, b, 'Page')) log.add('page-content', { page: index });
    this.compareAnnotations(a, b, index);
  }

  compareAnnotations(pageA, pageB, page) {
    const { before, after, log } = this;
    const collect = (pageObj, isField) => {
      const map = new Map();
      listOf(pageObj.get('Annots')).forEach((ref, i) => {
        const number = ref.isIndirect() ? ref.asIndirect() : 0;
        if (number && isField(number)) return; // widget kolom dibahas di compareFields
        if (ref.isDictionary()) map.set(number || `langsung${i}`, ref);
      });
      return map;
    };
    // Kotak yang hanya di salah satu versi tercatat sebagai kolom dibahas sebagai kotak biasa yang ditambahkan, diubah, atau dihapus.
    const a = collect(pageA, (n) => before.widgets.has(n) && after.widgets.has(n));
    const b = collect(pageB, (n) => after.widgets.has(n));
    this.cover(pageB.get('Annots'));
    const report = (key, dict, verb) => {
      if (typeof key === 'number') this.mark(key);
      if (nameOf(dict.get('Subtype')) !== 'Widget') {
        log.add('annotation', { page, verb });
        if (verb !== 'remove' && hasRiskyAction(dict)) log.add('script', { page });
      } else if (typeof key !== 'number' || !before.widgets.has(key)) log.add('form-structure', { page });
      else this.logMovedWidget(key);
    };
    for (const [key, ref] of b) {
      const old = a.get(key);
      if (!old) report(key, ref, 'add');
      else if (!sameLink(old, ref, 'Parent') || !this.same(old, ref, { ignore: ANNOTATION_KEYS_IGNORED })) report(key, ref, 'change');
      this.explain(ref, ANNOTATION_KEYS_IGNORED);
    }
    for (const [key, ref] of a) {
      if (b.has(key)) continue;
      const becameField = after.widgets.has(key);
      // Kotak tanda tangan yang belum terdaftar di formulir wajar didaftarkan saat ditandatangani.
      if (becameField && nameOf(ref.get('Subtype')) === 'Widget' && nameOf(ref.getInheritable('FT')) === 'Sig' && isNil(ref.getInheritable('V'))) continue;
      report(key, ref, becameField ? 'change' : 'remove');
    }

    // Kotak kolom yang dilepas, dipindah halaman, atau diurutkan ulang mengubah yang terlihat walau kolomnya sendiri sama.
    const numbers = (pageObj) => listOf(pageObj.get('Annots')).filter((r) => r.isIndirect()).map((r) => r.asIndirect());
    const [first, second] = [numbers(pageA), numbers(pageB)];
    for (const n of first) if (before.widgets.has(n) && !second.includes(n) && after.widgets.has(n)) this.logMovedWidget(n);
    for (const n of second) if (after.widgets.has(n) && !first.includes(n) && before.widgets.has(n)) this.logMovedWidget(n);
    const kept = first.filter((n) => second.includes(n));
    if (second.filter((n) => first.includes(n)).join() !== kept.join()) log.add('annotation', { page, verb: 'change' });
  }

  /** Kotak yang gambarnya boleh berubah karena perubahannya sudah disebut. */
  mark(number, role = { kind: 'free' }) {
    if (number && !this.marked.has(number)) this.marked.set(number, role);
  }

  logMovedWidget(number) {
    const [owner, now] = [this.before, this.after].map((rev) => [...rev.fields.values()].find((f) => f.num === number || f.widgets.some((w) => w.isIndirect() && w.asIndirect() === number)));
    const field = owner?.name || '(tanpa nama)';
    if (owner?.type === 'Sig' && isSigned(owner)) this.log.add('signature-appearance', { field });
    else if (owner?.type === 'Sig' && now && isSigned(now)) this.log.add('support'); // kolom kosong baru ditempatkan di halaman saat ditandatangani
    else this.log.add('form-structure', { field });
  }

  compareFields() {
    const { before, after, log } = this;
    for (const [key, b] of after.fields) {
      const a = before.fields.get(key);
      const field = b.name || '(tanpa nama)';
      if (a) this.compareField(a, b, field);
      else if (b.type !== 'Sig') log.add('form-structure', { field });
      else {
        this.logSignature(b, field, false);
        if ([b.dict, ...b.widgets].some(hasRiskyAction)) log.add('script');
      }
      // Nilai tanda tangan baru hanya menjelaskan objek yang tidak ikut tampil di halaman.
      const signedNow = b.type === 'Sig' && isSigned(b) && !(a && isSigned(a));
      [b.dict, ...b.widgets].forEach((ref) => this.explain(ref, signedNow ? SIGNED_FIELD_KEYS_IGNORED : FIELD_KEYS_IGNORED));
      if (signedNow) this.explain(b.dict.get('V'), null, this.harmless);
      this.cover(b.dict.get('Kids'));
    }
    for (const [key, a] of before.fields) {
      if (!after.fields.has(key)) log.add(a.type === 'Sig' && isSigned(a) ? 'signature-removed' : 'form-structure', { field: a.name || '(tanpa nama)' });
    }
    for (const [key, b] of after.groups) {
      if (typeof key === 'number' && !this.affected.has(key)) continue;
      const a = before.groups.get(key);
      if (a && this.changedKeys(a, b, { ignore: GROUP_KEYS_IGNORED }).length) log.add('form-structure');
      if (!a && hasRiskyAction(b)) log.add('script');
      this.explain(b, GROUP_KEYS_IGNORED);
      this.cover(b.get('Kids'));
    }
  }

  /** Kolom yang baru ditandatangani (atau baru disiapkan). */
  logSignature(f, field, existing) {
    if (!isSigned(f)) {
      // Kotak kolom kosong boleh tampil, tetapi seperti stempel tidak boleh menutupi isi yang sudah ada.
      this.boxesOf(f).forEach((n) => this.mark(n, { kind: 'stamp', field: f, key: f, empty: true }));
      return this.log.add('signature-field', { field, existing });
    }
    if (isTimestamp(f)) return this.log.add('validation', { field, existing });
    return this.log.add('signature', { field, existing, name: signerNameOf(f.dict.get('V')) || field });
  }

  /** Semua kotak kolom itu di halaman mana pun: kamus kolomnya sendiri, anak-anaknya, dan kotak lain yang menunjuk kolom itu. */
  boxesOf(f, rev = this.after) {
    const own = new Set([f.num, ...f.widgets.map((w) => (w.isIndirect() ? w.asIndirect() : 0))]);
    return [...rev.boxes].filter(([n, { parent }]) => own.has(n) || (parent && parent === f.num)).map(([n]) => n);
  }

  compareField(a, b, field) {
    const { before, after, log } = this;
    const numbers = [a.num, b.num, ...a.widgets.concat(b.widgets).map((w) => (w.isIndirect() ? w.asIndirect() : 0))];
    if (a.num === b.num && numbers.every((n) => n && !this.affected.has(n))) return;
    const keys = new Set();
    const compare = (x, y, inherited = null) => {
      this.changedKeys(x, y, { ignore: FIELD_KEYS_IGNORED, inherited }).forEach((k) => keys.add(k));
      if (!sameType(x, y, 'Annot')) keys.add('Type');
      if (!sameLink(x, y, 'Parent')) keys.add('Parent');
    };
    compare(a.dict, b.dict, FIELD_KEYS_INHERITED);
    // Kotak yang didaftarkan ulang dengan nomor lain dinilai dari letaknya: di halaman mana kotak itu terpasang.
    const placeOf = (rev, w) => (w.isIndirect() ? (rev.boxes.get(w.asIndirect())?.pages || []).join() : '?');
    const placing = a.type === 'Sig' && !isSigned(a) && isSigned(b); // kotak kosong ditempatkan di halaman saat ditandatangani
    if (a.widgets.length !== b.widgets.length) keys.add('Kids');
    else {
      a.widgets.forEach((w, i) => {
        if (!w.isIndirect() || w.asIndirect() !== a.num) compare(w, b.widgets[i]); // selain itu widget dan kolom adalah satu objek
        const [from, to] = [placeOf(before, w), placeOf(after, b.widgets[i])];
        if (from !== to && !(placing && from === '')) keys.add('Rect');
      });
    }
    if (!keys.size) return;
    if (keys.has('A') || keys.has('AA')) log.add('script');

    const signed = a.type === 'Sig' && isSigned(a);
    const flags = (f) => (f.dict.getInheritable('Ff').isNumber() ? f.dict.getInheritable('Ff').asNumber() : 0);
    const madeReadOnly = (flags(a) | 1) === flags(b); // dikunci oleh tanda tangan
    if (a.type !== b.type) log.add(signed ? 'signature-removed' : 'form-structure', { field });
    else if (signed && (!isSigned(b) || keys.has('V'))) log.add('signature-removed', { field });
    else if (a.type === 'Sig' && !signed) {
      // Menandatangani kolom yang disiapkan hanya mengisi nilai dan gambarnya; kunci lain bisa dipakai juga sebagai bahan gambar halaman.
      if ([...keys].some((k) => !SIGNING_KEYS.has(k) && !(k === 'Ff' && madeReadOnly))) log.add('form-structure', { field });
      else this.logSignature(b, field, true);
    } else {
      for (const key of keys) {
        if (key === 'A' || key === 'AA') continue;
        if (key === 'Ff' && madeReadOnly) log.add('support');
        else if (!signed && FIELD_VALUE_KEYS.has(key)) {
          log.add('form-fill', { field, existing: true });
          [this.boxesOf(a, before), this.boxesOf(b)].flat().forEach((n) => this.mark(n));
        } else if (!signed) log.add('form-structure', { field, existing: true });
        else if (SEAL_KEYS.has(key)) log.add('signature-appearance', { field });
        else if (key === 'M') log.add('support');
        else log.add('unknown', { name: `${field}/${key}` });
      }
    }
  }

  /**
   * Jaring pengaman yang tidak bergantung pada nama: setiap halaman yang bahan gambarnya berubah digambar dari versi yang
   * ditandatangani dan dari versi sekarang, masing-masing dari salinan tersendiri, lalu dibandingkan. Beda di kotak yang
   * perubahannya sudah disebut boleh; stempel tanda tangan berikutnya dinilai apakah menutupi isi lama; beda lainnya berarti isi
   * halaman itu berubah.
   */
  comparePictures() {
    const { before, after, log, sources } = this;
    const pairs = this.pagePairs.filter(([i, j]) => before.pagePrint(i) !== after.pagePrint(j));
    if (!pairs.length || !sources) return;
    const roles = new Map(this.marked);
    const hidden = new Set(); // kotak kosong yang kini ditandatangani: di versi lama tidak ikut digambar saat menilai isi di baliknya
    for (const [key, f] of after.fields) {
      const old = before.fields.get(key);
      if (f.type !== 'Sig' || !isSigned(f) || (old && isSigned(old))) continue;
      const role = isTimestamp(f) ? { kind: 'timestamp', field: f } : { kind: 'stamp', field: f, key };
      this.boxesOf(f).forEach((n) => roles.set(n, role));
      for (const n of old ? this.boxesOf(old, before) : []) {
        hidden.add(n);
        roles.set(n, role);
      }
    }
    // Bahan formulir milik dokumen berubah: semua isian bisa tergambar ulang, dan isian yang tampilannya berubah disebut namanya.
    if (before.formPrint !== after.formPrint) {
      for (const rev of [before, after]) {
        for (const f of rev.fields.values()) for (const n of this.boxesOf(f, rev)) if (!roles.has(n)) roles.set(n, { kind: 'look', field: f });
      }
    }
    const covered = new Map(); // kolom tanda tangan → { pixels, pages }
    const pictures = new PictureSource(sources, hidden);
    try {
      for (const [i, j] of pairs) {
        const pageObj = after.pages[j];
        const roleOf = (r) => (r.isIndirect() ? roles.get(r.asIndirect()) : null);
        // Kolom kosong yang tidak tampil di sini tetap dinilai: pembaca lain menggambar tampilan tersimpannya.
        const stamped =
          listOf(pageObj.get('Annots')).some((r) => roleOf(r)?.kind === 'timestamp' || roleOf(r)?.empty) ||
          listOf(before.pages[i].get('Annots')).some((r) => r.isIndirect() && hidden.has(r.asIndirect()) && !isNil(r.get('AP', 'N')));
        const [first, second] = [pictures.draw('before', i, before.pagePrint(i)), pictures.draw('after', j, after.pagePrint(j))];
        const changed = differingPixels(first, second);
        if (changed === Infinity) {
          log.add('page-content', { page: j });
          continue;
        }
        const printed = pictures.printDiffers(i, j);
        if (!changed.length && !stamped && !printed) continue;
        const regions = [...pictures.regions('before', i, roles, first), ...pictures.regions('after', j, roles, second)];
        // Stempel waktu dokumen tidak punya alasan menggambar apa pun: kotaknya harus kosong, tersembunyi, atau tanpa tampilan.
        for (const r of regions.filter((r) => r.role.kind === 'timestamp' && r.side === 'after' && r.visible)) {
          log.add('timestamp-visible', { page: j, field: r.role.field.name });
          r.role = { kind: 'free' };
        }
        // Stempel dinilai di setiap cara halaman itu digambar: di layar, saat dicetak, dan kolom kosong juga seperti pembaca lain menggambarnya.
        const ways = [['View', 'app']];
        if (printed) ways.push(['Print', 'app']);
        if (regions.some((r) => r.role.empty || (r.role.kind === 'stamp' && r.side === 'before' && hidden.has(r.number) && r.drawn))) ways.push(['View', 'ap'], ...(printed ? [['Print', 'ap']] : []));
        let loose = 0;
        const looks = new Set();
        const inked = new Map(); // stempel → [piksel isi lama yang berubah, yang tertutup olehnya], terbanyak dari semua cara menggambar
        const plain = {}; // isi lama tanpa kolom kosong yang kini ditandatangani, menurut cara menggambarnya
        for (const [usage, look] of ways) {
          if (loose >= LOOSE_PIXELS) break;
          const [old, now] = usage === 'View' && look === 'app' ? [first, second] : [pictures.draw('before', i, before.pagePrint(i), usage, look), pictures.draw('after', j, after.pagePrint(j), usage, look)];
          if (look === 'app') plain[usage] = old;
          const diff = old === first ? changed : differingPixels(old, now);
          if (diff === Infinity) {
            loose = Infinity;
            break;
          }
          const at = (index, kinds) => regions.find((r) => kinds.includes(r.role.kind) && r.contains(index % old.width, Math.floor(index / old.width)));
          // Tampilan isian yang berubah hanya menjelaskan yang tampil di layar; saat dicetak bedanya tetap dihitung.
          const others = usage === 'View' ? ['look'] : ['timestamp'];
          let count = 0;
          const stampHits = new Map();
          for (const index of diff) {
            const r = at(index, ['stamp']) || at(index, ['free']) || at(index, others);
            if (!r) count++;
            else if (r.role.kind === 'look') looks.add(r.role.field.name || '(tanpa nama)');
            else if (r.role.kind === 'stamp') {
              if (!stampHits.has(r)) stampHits.set(r, []);
              stampHits.get(r).push(index);
            }
          }
          loose = Math.max(loose, count);
          for (const [region, hits] of stampHits) {
            const [blocked, shown, drew] = pictures.coveredInk(i, plain[usage], region, hits, roles, now, old);
            const [all, hid, drawn] = inked.get(region) || [0, 0, 0];
            inked.set(region, [Math.max(all, blocked + shown), Math.max(hid, blocked), Math.max(drawn, drew)]);
          }
        }
        looks.forEach((field) => log.add('form-look', { field }));
        if (loose >= LOOSE_PIXELS) log.add('page-content', { page: j });
        for (const [region, [pixels, hid, drawn]] of inked) {
          const sum = covered.get(region.role.key) || { pixels: 0, hid: 0, drawn: 0, pages: new Set(), drawnPages: new Set(), role: region.role, scale: first.scale };
          sum.pixels += pixels;
          sum.hid += hid;
          sum.drawn += drawn;
          if (pixels) sum.pages.add(j);
          if (drawn) sum.drawnPages.add(j);
          covered.set(region.role.key, sum);
        }
      }
    } finally {
      pictures.close();
    }
    for (const { pixels, hid, drawn, pages, drawnPages, role, scale } of covered.values()) {
      const { field, empty } = role;
      // Kolom kosong yang tidak menutupi apa pun tetapi menggambar isi baru: tulisan palsu di tempat kosong.
      if (empty && pixels < COVERED_AREA * scale * scale && drawn >= DRAWN_AREA * scale * scale) {
        for (const page of drawnPages) log.add('field-overlay', { page, verb: 'draw', field: field.name || '(tanpa nama)' });
      }
      if (pixels < COVERED_AREA * scale * scale) continue;
      // Yang berubah hanya isi yang dulu tertutup tampilan lama kolom itu di pembaca lain: kini isi itu terlihat, tidak ada yang menutupinya.
      const verb = hid < COVERED_AREA * scale * scale ? 'reveal' : 'cover';
      for (const page of pages) {
        if (empty) log.add('field-overlay', { page, verb, field: field.name || '(tanpa nama)' });
        else log.add('signature-overlay', { page, verb, field: field.name, name: signerNameOf(field.dict.get('V')) || field.name });
      }
    }
  }
}

/** Beda sekecil ini di luar kotak yang dijelaskan masih dianggap derau; kurang dari satu setengah titik persegi. */
const LOOSE_PIXELS = 3;

/** Halaman dari salinan dokumen tersendiri; menggambar tidak pernah menyentuh dokumen yang sedang dibandingkan. */
class PictureSource {
  constructor(sources, hidden) {
    this.sources = sources;
    this.hidden = hidden;
    this.docs = {};
    this.pages = new Map();
  }

  /** `look` 'ap': salinan sendiri yang kolom tanda tangan kosongnya digambar dari tampilan tersimpannya, seperti di pembaca lain. */
  doc(side, look = 'app') {
    const key = `${side}${look}`;
    if (!this.docs[key]) {
      this.docs[key] = look === 'app' ? this.sources[side]() : side === 'before' ? this.sources.before() : this.sources.afterCopy();
      // Pembaca lain menggambar kolom kosong lama itu; isi di baliknya tetap dinilai dari salinan yang menyembunyikannya.
      if (side === 'before' && look === 'app') {
        for (const n of this.hidden) {
          const ref = this.docs[key].newIndirect(n);
          if (ref.isDictionary()) ref.put('F', 2);
          destroyQuietly(ref);
        }
      }
    }
    return this.docs[key];
  }

  page(side, index, look = 'app') {
    const key = `${side}${index}${look}`;
    if (!this.pages.has(key)) {
      const doc = this.doc(side, look);
      if (look === 'ap') {
        // Kolom yang dianggap sudah terisi digambar MuPDF dari tampilan tersimpannya, tanpa cap "SIGN" buatannya sendiri.
        for (const w of listOf(doc.findPage(index).get('Annots'))) {
          if (w.isIndirect() && nameOf(w.get('Subtype')) === 'Widget' && nameOf(w.getInheritable('FT')) === 'Sig' && !w.getInheritable('V').isDictionary() && !isNil(w.get('AP', 'N'))) {
            w.put('V', doc.addObject(doc.newDictionary()));
          }
        }
      }
      this.pages.set(key, doc.loadPage(index));
    }
    return this.pages.get(key);
  }

  draw(side, index, print, usage = 'View', look = 'app') {
    const key = `${print}|${usage}|${look}|${side === 'before' ? [...this.hidden].join() : ''}`;
    const cached = PICTURES.get(key);
    PICTURES.delete(key);
    PICTURES.set(key, cached || pictureOf(this.sources.mupdf, this.page(side, index, look), usage));
    while (PICTURES.size > 8) PICTURES.delete(PICTURES.keys().next().value);
    return PICTURES.get(key);
  }

  /** Kotak-kotak yang punya peran, menurut letak yang dipakai MuPDF sendiri saat menggambarnya (termasuk NoRotate). */
  regions(side, index, roles, picture) {
    const out = [];
    const page = this.page(side, index);
    for (const annot of [...page.getAnnotations(), ...page.getWidgets()]) {
      const obj = annot.getObject();
      const role = obj.isIndirect() && roles.get(obj.asIndirect());
      if (!role) continue;
      const box = annot.getBounds();
      const flags = annot.getFlags();
      const drawn = !isNil(obj.get('AP', 'N'));
      const visible = (box[2] - box[0]) * (box[3] - box[1]) > 0 && !(flags & 2) && (!(flags & 32) || Boolean(flags & 4)) && drawn;
      const pad = 2 * picture.scale;
      const [x0, y0, x1, y1] = [box[0] * picture.scale - picture.x - pad, box[1] * picture.scale - picture.y - pad, box[2] * picture.scale - picture.x + pad, box[3] * picture.scale - picture.y + pad];
      out.push({ side, role, number: obj.asIndirect(), drawn, visible, box, pixels: [x0, y0, x1, y1].map(Math.round), contains: (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1 });
    }
    return out;
  }

  /** Apakah kotak nomor `number` di versi `side` memakai tampilan kolom kosong buatan aplikasi ini (lihat isOwnEmptyLook). */
  ownLook(side, number) {
    this.owned ??= new Map();
    const key = `${side}${number}`;
    if (!this.owned.has(key)) {
      const doc = this.doc(side);
      let own = false;
      if (number > 0 && number < doc.countObjects()) {
        const widget = doc.newIndirect(number);
        const tooltip = widget.isDictionary() ? textOf(widget.getInheritable('TU')) : '';
        own = widget.isDictionary() && isOwnEmptyLook(this.sources.mupdf, widget.get('AP', 'N'), [tooltip.trim() || 'Tanda tangan', tooltip || 'Tanda tangan']);
        destroyQuietly(widget);
      }
      this.owned.set(key, own);
    }
    return this.owned.get(key);
  }

  printDiffers(i, j) {
    const special = (page) => [...page.getAnnotations(), ...page.getWidgets()].some((a) => (a.getFlags() & 38) === 36); // tercetak tetapi tidak tampil di layar
    const layered = (side) => !isNil(core.getCatalog(this.doc(side)).get('OCProperties'));
    return layered('before') || layered('after') || special(this.page('before', i)) || special(this.page('after', j));
  }

  /**
   * Isi lama yang berubah karena stempel itu, dalam piksel: [tertutup, terbuka]. Kotak kolom lain yang tertimpa selalu dihitung menutupi,
   * walau kosong. `picture` adalah gambar lama yang polos; `now` dan `then` gambar baru dan lama menurut cara menggambar yang sama.
   */
  coveredInk(index, picture, region, hits, roles, now = null, then = null) {
    const page = this.page('before', index);
    const own = (obj) => obj.isIndirect() && roles.get(obj.asIndirect())?.kind === 'stamp';
    const [bx0, by0, bx1, by1] = region.box;
    for (const w of page.getWidgets()) {
      if (own(w.getObject()) || w.getFlags() & 34) continue;
      const [x0, y0, x1, y1] = w.getBounds();
      if (Math.min(x1, bx1) - Math.max(x0, bx0) > 2 && Math.min(y1, by1) - Math.max(y0, by0) > 2) return [Infinity, 0, 0];
    }
    const [left, top] = [clamp(region.pixels[0], 0, picture.width), clamp(region.pixels[1], 0, picture.height)];
    const [right, bottom] = [clamp(region.pixels[2], left, picture.width), clamp(region.pixels[3], top, picture.height)];
    const ink = inkPixels(picture, [left, top, right, bottom], page);
    const cols = right - left;
    const W = picture.width;
    // Isi lama dihitung tertutup bila di gambar baru isi itu tidak lagi tampil seperti di gambar lama yang polos, atau bila dulu tampilan
    // kolom kosong lama menutupinya dan kini isi itu terbuka. Bingkai atau label tipis kolom kosong lama yang kini hilang tidak dihitung.
    const fits = (pic) => Boolean(pic) && pic.width === W && pic.height === picture.height && pic.x === picture.x && pic.y === picture.y;
    const differs = (pic, at) => Math.abs(pic.data[at] - picture.data[at]) > 40;
    // Warna kertas per petak, ditaksir seperti inkPixels: bidang gelap di halaman yang warna dasarnya terang adalah isi, bukan kertas.
    // Warna terbanyak petak itu sendiri (`local`) juga disimpan: di dalam bidang berwarna itulah latar tulisannya.
    const tile = Math.max(8, Math.round(12 * picture.scale));
    const papers = new Map();
    const paperAt = (x, y, local = false) => {
      const [tx, ty] = [Math.floor((x - left) / tile), Math.floor((y - top) / tile)];
      const key = ty * 1e6 + tx;
      if (!papers.has(key)) {
        const values = [];
        for (let yy = top + ty * tile; yy < Math.min(bottom, top + (ty + 1) * tile); yy++) for (let xx = left + tx * tile; xx < Math.min(right, left + (tx + 1) * tile); xx++) values.push(picture.data[yy * W + xx]);
        const own = values.length ? commonShade(values) : 255;
        let shade = own;
        if (shade < 160) {
          picture.backdrop ??= commonShade(picture.data.filter((_, i) => i % 7 === 0));
          if (picture.backdrop - shade > 96) shade = picture.backdrop;
        }
        papers.set(key, [shade, own]);
      }
      return papers.get(key)[local ? 1 : 0];
    };
    let inkFar = null; // jarak tinta terjauh dari warna kertas di kotak itu
    /** Apakah `pic` menyembunyikan isi di titik itu; `thin`: garis dan huruf tipis yang melintas tidak dihitung. */
    const hides = (pic, at, thin) => {
      if (!differs(pic, at)) return false;
      if (!thin) return true;
      // Bingkai putus-putus dan label kolom kosong yang tipis melintasi huruf tidak menyembunyikannya. Yang dihitung: isi yang menjadi
      // segelap tinta (kotak gelap di atas huruf, goresan tambahan yang mengubah angka), isi yang tertimpa bidang yang ikut mengubah
      // sekelilingnya, atau isi yang terhapus menjadi warna kertas bersama hampir semua isi di dekatnya. Garis tipis yang kebetulan
      // sewarna kertas gelap hanya memotong sedikit huruf.
      if (inkFar === null) {
        inkFar = 0;
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) if (ink[(y - top) * cols + x - left]) inkFar = Math.max(inkFar, Math.abs(picture.data[y * W + x] - paperAt(x, y)));
      }
      const [x, y] = [at % W, Math.floor(at / W)];
      const paper = paperAt(x, y);
      const [was, is] = [Math.abs(picture.data[at] - paper), Math.abs(pic.data[at] - paper)];
      let [total, hit, near, gone] = [0, 0, 0, 0];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const [xx, yy] = [x + dx, y + dy];
          if (xx < 0 || yy < 0 || xx >= W || yy >= picture.height) continue;
          const changed = differs(pic, yy * W + xx);
          total++;
          if (changed) hit++;
          if (xx >= left && yy >= top && xx < right && yy < bottom && ink[(yy - top) * cols + xx - left]) {
            near++;
            if (changed) gone++;
          }
        }
      }
      if (hit >= total * 0.8) return true;
      // Isi yang menjadi segelap tinta, menjauh dari kertas dan dari latar setempatnya: kotak gelap di atas huruf, goresan yang mengubah
      // angka. Label yang sewarna bidang berwarna mendekati latar setempat itu, jadi dinilai seperti penghapusan.
      const local = paperAt(x, y, true);
      if (is > was && is >= inkFar - 40 && Math.abs(pic.data[at] - local) > Math.abs(picture.data[at] - local)) return true;
      if (is > 40 || gone < near * 0.8) return false;
      // Tampilan kolom buatan aplikasi ini sudah dipastikan asli; di dekat tepi kotaknya ia hanya menggambar bingkai setebal 0,6 poin, yang
      // bisa berimpit dengan batang huruf tetapi tidak menghapusnya.
      const band = 1.5 * picture.scale;
      const [bx0, by0, bx1, by1] = region.box.map((v, i) => v * picture.scale - (i % 2 ? picture.y : picture.x));
      if (x - bx0 < band || bx1 - x < band || y - by0 < band || by1 - y < band) return false;
      // Penghapusan sungguhan meninggalkan bidang sewarna kertas selebar paling sedikit dua poin; goresan label atau bingkai (kurang dari
      // satu poin) yang kebetulan sewarna kertas gelap diapit isi lama yang masih tampak.
      const reach = Math.max(1, Math.round(picture.scale));
      let [blank, around] = [0, 0];
      for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
          const [xx, yy] = [x + dx, y + dy];
          if (!(dx || dy) || xx < 0 || yy < 0 || xx >= W || yy >= picture.height) continue;
          around++;
          if (Math.abs(pic.data[yy * W + xx] - paper) <= 40) blank++;
        }
      }
      return blank >= around * 0.875;
    };
    // Isi yang kini tersembunyi, dan isi yang dulu hanya disembunyikan tampilan kolom kosong lama lalu kini terlihat.
    // Bingkai dan label tipis hanya dimaafkan pada tampilan kolom kosong buatan aplikasi ini; tampilan kolom kosong lain bisa
    // menimpa angka di latar apa pun, jadi setiap isi lama yang berubah dihitung.
    const thinNow = Boolean(region.role.empty) && Boolean(region.number) && this.ownLook('after', region.number);
    const thinThen = Boolean(region.number) && this.ownLook('before', region.number);
    // Kolom kosong lain yang menggambar goresan menyambung ke huruf lama (3 menjadi 8, 1 menjadi 4) juga mengubah isi, walau goresannya
    // jatuh di kertas: titik di sebelah tinta lama ikut dihitung.
    const strokes = Boolean(region.role.empty) && !thinNow;
    const rows = bottom - top;
    const besideInk = (x, y) => {
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (x + dx >= 0 && y + dy >= 0 && x + dx < cols && y + dy < rows && ink[(y + dy) * cols + x + dx]) return true;
      return false;
    };
    // Tampilan kolom kosong lain yang menggambar tulisan atau bidang gelap baru di bagian dalam kotaknya, di tempat yang dulu kosong,
    // menambah isi yang tampak seperti isi dokumen. Bingkai di tepi kotak tidak dihitung.
    const margin = Math.round(5 * picture.scale);
    const inside = (ax, ay) => ax >= region.pixels[0] + margin && ay >= region.pixels[1] + margin && ax < region.pixels[2] - margin && ay < region.pixels[3] - margin;
    let [covered, shown, drawn] = [0, 0, 0];
    for (const at of hits) {
      const [x, y] = [(at % W) - left, Math.floor(at / W) - top];
      if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
      if (!ink[y * cols + x]) {
        if (!strokes || !fits(now)) continue;
        if (besideInk(x, y)) {
          if (differs(now, at)) covered++;
        } else if (inside(x + left, y + top) && Math.abs(now.data[at] - picture.data[at]) > 96 && Math.abs(now.data[at] - paperAt(x + left, y + top)) > 96) {
          drawn++;
        }
        continue;
      }
      if (!fits(now) || hides(now, at, thinNow)) covered++;
      else if (fits(then) && then !== picture && hides(then, at, thinThen)) shown++;
    }
    return [covered, shown, drawn];
  }

  close() {
    destroyQuietly(...this.pages.values(), this.docs.beforeapp, this.docs.beforeap, this.docs.afterap);
  }
}

/** Gambar halaman terakhir yang dipakai, menurut sidik jari bahan gambarnya; tanda tangan berikutnya membandingkan versi yang sama lagi. */
const PICTURES = new Map();

/** Halaman dalam skala abu-abu, satu setengah piksel per titik, lebih renggang untuk halaman yang sangat besar. */
function pictureOf(mupdf, page, usage) {
  const [x0, y0, x1, y1] = page.getBounds();
  const scale = Math.min(1.5, Math.sqrt(2e6 / Math.max(1, (x1 - x0) * (y1 - y0))));
  const pixmap = core.pagePixmap(mupdf, page, [scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceGray, { usage });
  try {
    const [width, height, stride, parts] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride(), pixmap.getNumberOfComponents()];
    const pixels = pixmap.getPixels();
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = pixels[y * stride + x * parts];
    return { width, height, data, scale, x: pixmap.getX(), y: pixmap.getY() };
  } finally {
    destroyQuietly(pixmap);
  }
}

/** Indeks piksel yang berbeda nyata; Infinity bila ukuran halamannya pun berbeda. */
function differingPixels(a, b) {
  if (a.width !== b.width || a.height !== b.height || a.x !== b.x || a.y !== b.y) return Infinity;
  const out = [];
  for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i] - b.data[i]) > 40) out.push(i);
  return out;
}

const keysOf = (dict) => {
  const out = [];
  if (dict.isDictionary()) dict.forEach((_, key) => out.push(String(key)));
  return out;
};
/** /Type boleh tidak ditulis, tetapi objeknya tidak boleh berganti jenis. */
const sameType = (a, b, usual) => (nameOf(a.get('Type')) || usual) === (nameOf(b.get('Type')) || usual);
/** Objek yang isinya hanya rujukan ke objek lain. Rujukan ke stream tidak termasuk: resolve() memang mengembalikannya apa adanya. */
const isBareLink = (obj, resolved) => resolved.isIndirect() && !obj.isStream();
/** Rujukan balik dibandingkan sebagai tautan; objek yang ditujunya dibahas di tempatnya sendiri. */
const sameLink = (a, b, key) => a.get(key).toString(true, true) === b.get(key).toString(true, true);
const isTimestamp = (field) => nameOf(field.dict.get('V').get('SubFilter')) === 'ETSI.RFC3161';

const STREAM_KEYS = new Set(['Length', 'Filter', 'DecodeParms', 'DL']);
/** Kunci yang isinya dipakai untuk menggambar; halaman, katalog, atau kolom yang dirujuk dari sini tidak sekadar ditunjuk. */
const DRAWING_KEYS = new Set(['Resources', 'XObject', 'Font', 'ExtGState', 'Pattern', 'Shading', 'ColorSpace', 'Properties', 'CharProcs', 'AP', 'N', 'R']);
const DRAWING_LINK = `(?:^|/(?:${[...DRAWING_KEYS].join('|')}) )`;
/** Kunci yang menunjuk kolom formulir: urutan hitung, aksi atas kolom, pohon kolom, dan tag. */
const FIELD_LINK_KEYS = new Set(['CO', 'Fields', 'T', 'Kids', 'Parent', 'Obj']);
const CATALOG_KEY_KIND = {
  DSS: 'validation', Extensions: 'validation', Version: 'validation',
  Metadata: 'metadata', PieceInfo: 'metadata', LastModified: 'metadata',
  OpenAction: 'script', AA: 'script',
  AF: 'attachment', Collection: 'attachment',
  OCProperties: 'layer',
  StructTreeRoot: 'tags', MarkInfo: 'tags', Lang: 'tags',
  Outlines: 'navigation', PageLabels: 'navigation', PageMode: 'navigation', PageLayout: 'navigation', ViewerPreferences: 'navigation', Dests: 'navigation', Threads: 'navigation', URI: 'navigation',
};
const OUTLINE_KEYS = ['Title', 'Dest', 'A', 'C', 'F', 'SE'];
const NAMES_KEY_KIND = { AP: 'appearance-names', JavaScript: 'script', EmbeddedFiles: 'attachment', Dests: 'navigation', Pages: 'navigation', Templates: 'navigation' };
const PAGE_KEYS_IGNORED = new Set(['Type', 'Parent', 'Annots']);
const PAGE_KEYS_INHERITED = new Set(['Resources', 'MediaBox', 'CropBox', 'Rotate']);
const PAGE_KEY_KIND = { LastModified: 'metadata', PieceInfo: 'metadata', Metadata: 'metadata', Thumb: 'metadata', Tabs: 'tags', StructParents: 'tags', AA: 'script', AF: 'attachment', Trans: 'navigation', Dur: 'navigation', B: 'navigation' };
const ANNOTATION_KEYS_IGNORED = new Set(['P', 'Parent', 'StructParent']);
const FIELD_KEYS_IGNORED = new Set(['Type', 'T', 'Parent', 'Kids', 'P', 'StructParent']);
const FIELD_KEYS_INHERITED = new Set(['FT', 'Ff', 'V', 'DV', 'DA', 'Q', 'MaxLen', 'Opt']);
const GROUP_KEYS_IGNORED = new Set([...FIELD_KEYS_IGNORED, ...FIELD_KEYS_INHERITED]);
const FIELD_VALUE_KEYS = new Set(['V', 'AS', 'AP', 'I', 'TI', 'RV', 'M', 'DA', 'Q', 'MK', 'BS', 'Border', 'F']);
const SEAL_KEYS = new Set(['AP', 'AS', 'Rect', 'F', 'MK', 'BS', 'Border', 'Kids', 'Type', 'Subtype']);
/** Yang boleh berubah saat kolom yang disiapkan ditandatangani. */
const SIGNING_KEYS = new Set(['V', 'AP', 'AS', 'F', 'Lock', 'MK', 'M']);
const SIGNED_FIELD_KEYS_IGNORED = new Set([...FIELD_KEYS_IGNORED, 'V']);

/** Aksi yang menjalankan sesuatu saat diklik atau dibuka, bukan sekadar berpindah halaman. */
function hasRiskyAction(dict) {
  const actions = [dict.get('A'), ...keysOf(dict.get('AA')).map((k) => dict.get('AA').get(k))];
  return actions.some((a) => a.isDictionary() && ['JavaScript', 'Launch', 'SubmitForm', 'ImportData', 'Rendition'].includes(nameOf(a.get('S'))));
}

// ----------------------------------------------------------------------------
// Letak stempel terhadap isi yang sudah ada
// ----------------------------------------------------------------------------
/** Luas isi (titik persegi) yang boleh tersentuh tepi stempel, kira-kira seperempat huruf biasa, dihitung untuk satu tanda tangan. */
const COVERED_AREA = 4;
/** Luas (titik persegi) gambar baru di bagian dalam kolom kosong program lain yang sudah dianggap isi tambahan, kira-kira satu kata pendek. */
const DRAWN_AREA = 20;

/** Kotak pembatas titik-titik [x, y, x, y, …] setelah dikenai matriks. */
function hullOf(m, points) {
  const along = (i) => points.flatMap((x, k) => (k % 2 ? [] : [m[i] * x + m[i + 2] * points[k + 1] + m[i + 4]]));
  const [xs, ys] = [along(0), along(1)];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Tingkat abu-abu yang paling sering muncul. */
function commonShade(values) {
  const shades = new Array(16).fill(0);
  for (const v of values) shades[v >> 4]++;
  return shades.indexOf(Math.max(...shades)) * 16 + 8;
}

/**
 * Isi halaman lama yang terlihat di bagian gambar itu: 1 untuk tiap piksel tulisan, gambar, atau goresan. Latar polos, garis lurus, dan
 * titik-titik tidak dihitung, supaya stempel di tempat yang memang disediakan tidak disebut menutupi isi.
 */
function inkPixels(picture, [left, top, right, bottom], page) {
  const { width, data, scale } = picture;
  const [cols, rows] = [right - left, bottom - top];
  const grid = { cols, rows, scale };
  const ink = new Uint8Array(cols * rows);
  // Warna latar dinilai per petak kecil supaya bayangan di foto dokumen tidak disangka tulisan. Petak gelap di halaman yang warna dasarnya
  // terang adalah bagian gambar atau bidang berwarna, jadi ikut dihitung sebagai isi.
  const tile = Math.max(8, Math.round(12 * scale));
  for (let y0 = 0; y0 < rows; y0 += tile) {
    for (let x0 = 0; x0 < cols; x0 += tile) {
      const cells = [];
      for (let y = y0; y < Math.min(rows, y0 + tile); y++) for (let x = x0; x < Math.min(cols, x0 + tile); x++) cells.push(y * cols + x);
      const shade = (i) => data[(top + Math.floor(i / cols)) * width + left + (i % cols)];
      let paper = commonShade(cells.map(shade));
      if (paper < 160) {
        picture.backdrop ??= commonShade(data.filter((_, i) => i % 7 === 0));
        if (picture.backdrop - paper > 96) paper = picture.backdrop;
      }
      for (const i of cells) if (Math.abs(shade(i) - paper) > 64) ink[i] = 1;
    }
  }
  eraseLeaders(page, ink, grid, [scale, 0, 0, scale, -(picture.x + left), -(picture.y + top)]);
  eraseLines(ink, grid);
  eraseSpecks(ink, grid);
  return ink;
}

/** Deretan titik atau garis bawah tempat menulis nama, termasuk kurung pengapitnya: "(..............)". */
const LEADER = /[([]?\s*(?:[._\-–—…·*]\s*){3,}[)\]]?/g;

/**
 * Lapisan huruf hanya menunjuk tempatnya; yang dihapus hanya huruf yang gambarnya memang pipih (titik, garis bawah, strip), karena
 * lapisan huruf bisa mengaku titik-titik untuk angka yang tampil.
 */
function eraseLeaders(page, ink, { cols, rows, scale }, toGrid) {
  const stext = page.toStructuredText();
  let chars = [];
  const boxOf = (q) => {
    const [x0, y0, x1, y1] = hullOf(toGrid, q);
    return [clamp(Math.floor(x0), 0, cols), clamp(Math.floor(y0), 0, rows), clamp(Math.ceil(x1), 0, cols), clamp(Math.ceil(y1), 0, rows)];
  };
  const flat = ([left, top, right, bottom]) => {
    let [first, last] = [Infinity, -1];
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) if (ink[y * cols + x]) [first, last] = [Math.min(first, y), y];
    return last - first < 2 * scale;
  };
  try {
    stext.walk({
      beginLine: () => (chars = []),
      onChar: (c, _origin, font, _size, quad) => {
        destroyQuietly(font);
        chars.push([c, quad]);
      },
      endLine: () => {
        for (const m of chars.map(([c]) => c).join('').matchAll(LEADER)) {
          const marks = chars.slice(m.index, m.index + m[0].length).filter(([c]) => /\S/.test(c)).map(([c, q]) => ({ bracket: /[()[\]]/.test(c), box: boxOf(q) }));
          const dots = marks.filter((k) => !k.bracket);
          const pipih = dots.filter((k) => flat(k.box));
          if (pipih.length < 3 || pipih.length < dots.length * 0.8) continue;
          for (const { box } of [...pipih, ...marks.filter((k) => k.bracket)]) {
            for (let y = box[1]; y < box[3]; y++) ink.fill(0, y * cols + box[0], y * cols + box[2]);
          }
        }
      },
    });
  } finally {
    destroyQuietly(stext);
  }
}

/** Garis tanda tangan dan tepi tabel: deretan tinta yang panjang tetapi tipis hampir di seluruh panjangnya. */
function eraseLines(ink, { cols, rows, scale }) {
  const [long, thin] = [24 * scale, Math.ceil(3 * scale)];
  const eachRun = (count, length, at, visit) => {
    for (let line = 0; line < count; line++) {
      for (let i = 0; i < length; i++) {
        if (!ink[at(line, i)]) continue;
        const run = [];
        for (; i < length && ink[at(line, i)]; i++) run.push(at(line, i));
        visit(run);
      }
    }
  };
  const rowsOf = [rows, cols, (y, x) => y * cols + x];
  const colsOf = [cols, rows, (x, y) => y * cols + x];
  const lengths = (direction) => {
    const out = new Uint32Array(ink.length);
    eachRun(...direction, (run) => run.forEach((i) => (out[i] = run.length)));
    return out;
  };
  const [across, down] = [lengths(rowsOf), lengths(colsOf)];
  const lines = [];
  const collect = (direction, thickness) => eachRun(...direction, (run) => run.length >= long && run.filter((i) => thickness[i] <= thin).length > run.length * 0.6 && lines.push(run));
  collect(rowsOf, down);
  collect(colsOf, across);
  lines.forEach((run) => run.forEach((i) => (ink[i] = 0)));
}

/** Debu dan bintik hasil pindai: gumpalan yang lebar dan tingginya paling banyak satu setengah titik. */
function eraseSpecks(ink, { cols, rows, scale }) {
  const seen = new Uint8Array(ink.length);
  for (let start = 0; start < ink.length; start++) {
    if (!ink[start] || seen[start]) continue;
    const blob = [start];
    let [left, top, right, bottom] = [cols, rows, 0, 0];
    seen[start] = 1;
    for (const at of blob) {
      const [x, y] = [at % cols, Math.floor(at / cols)];
      [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
      for (let ny = Math.max(0, y - 1); ny <= Math.min(rows - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(cols - 1, x + 1); nx++) {
          const next = ny * cols + nx;
          if (!ink[next] || seen[next]) continue;
          seen[next] = 1;
          blob.push(next);
        }
      }
    }
    if (Math.max(right - left, bottom - top) < 1.5 * scale) for (const at of blob) ink[at] = 0;
  }
}

const isBlankBytes = (bytes) => bytes.every((b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c || b === 0);

/** Setelah bagian bertanda tangan hanya boleh ada revisi PDF yang lengkap dan benar-benar terpasang. */
function hasForeignTail(bytes, end) {
  const tail = bytes.subarray(end);
  const lastEof = tail.lastIndexOf('%%EOF', undefined, 'latin1');
  if (lastEof < 0 || !isBlankBytes(tail.subarray(lastEof + 5))) return true;
  const m = /startxref\s+(\d+)\s*$/.exec(tail.subarray(Math.max(0, lastEof - 80), lastEof).toString('latin1'));
  return !m || Number(m[1]) < end;
}

// ============================================================================
// 13. VERIFIKASI
// ============================================================================
/**
 * Rentang byte yang ditandatangani beserta isi /Contents. Keduanya dibaca dari berkas mentah:
 * celah di antara rentang hanya boleh berisi heksadesimal, supaya tidak ada data yang bisa diselipkan.
 */
function readSignedRange(bytes, sigDict) {
  const array = sigDict.get('ByteRange');
  const range = array.isArray() ? exactInts(array) : [];
  if (range.length !== 4 || !range.every(Number.isSafeInteger)) return { problem: 'Data tanda tangan tidak lengkap atau rusak.' };
  const [start, gapStart, gapEnd, rest] = range;
  const end = gapEnd + rest;
  if (start !== 0 || gapStart <= 0 || gapEnd <= gapStart || rest < 0) return { problem: 'Tanda tangan ini tidak mencakup seluruh isi dokumen, sehingga isinya tidak bisa dijamin.' };
  if (end > bytes.length) return { missingEnd: end, problem: 'File terpotong, sebagian isi yang ditandatangani sudah tidak ada.' };
  const gap = /^<?([0-9A-Fa-f\s\0]*)>?$/.exec(bytes.subarray(gapStart, gapEnd).toString('latin1'));
  if (!gap) return { end, problem: 'Ada data lain yang disisipkan di tempat nilai tanda tangan.' };
  const hex = gap[1].replace(/[\s\0]+/g, '');
  const contents = Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex');
  if (contents.every((b) => b === 0)) return { end, problem: 'Kolom ini baru disiapkan; nilai tanda tangannya belum pernah diisi.' };
  return { end, gapStart, gapEnd, contents };
}

/** Potong bantalan nol di belakang DER; bentuk yang tidak bisa diurai dikembalikan apa adanya. */
function trimPadding(contents) {
  try {
    return Buffer.from(readAsn1(contents).raw);
  } catch {
    return contents;
  }
}

/** Nama penanda tangan dari sertifikat di dalam kamus tanda tangan (nama yang ditulis sendiri hanya cadangan). */
function signerNameOf(sigDict) {
  try {
    const cms = parseCms(trimPadding(Buffer.from(sigDict.get('Contents').asByteString())));
    const cert = findSignerCertificate(cms.signers[0], cms.certificates);
    if (cert) return certName(cert);
  } catch {
    // data rusak atau format lama: pakai /Name
  }
  return textOf(sigDict.get('Name'));
}

/** Sertifikat di Document Security Store; sebagian pembuat menaruh perantaranya hanya di sana. */
function readSecurityStoreCertificates(pdfDoc) {
  const out = [];
  for (const ref of listOf(core.getCatalog(pdfDoc).get('DSS', 'Certs'))) {
    let buf = null;
    try {
      buf = ref.readStream();
      const cert = tryParseCertificate(Buffer.from(buf.asUint8Array()));
      if (cert) out.push(cert);
    } catch (err) {
      passOutOfMemory(err); // satu sertifikat rusak tidak menggagalkan yang lain
    } finally {
      destroyQuietly(buf);
    }
  }
  return out;
}

const KNOWN_SUBFILTERS = new Set(['adbe.pkcs7.detached', 'adbe.pkcs7.sha1', 'adbe.x509.rsa_sha1', 'ETSI.CAdES.detached', 'ETSI.RFC3161']);

/**
 * Pemeriksaan kriptografi satu tanda tangan, untuk semua SubFilter yang dikenal.
 * → { valid, digestMatches, cert, pool, signingTime, algorithm, digestName, signature, unsigned, timestamp, problem }
 */
function checkSignatureValue({ sigDict, subFilter, contents, parts, extraCertificates }) {
  const cache = new Map();
  const digestOf = (name) => {
    if (!cache.has(name)) cache.set(name, hashOf(name, ...parts));
    return cache.get(name);
  };
  const encoded = trimPadding(contents);

  if (subFilter === 'ETSI.RFC3161') {
    const token = verifyTimestampToken(encoded, digestOf, extraCertificates);
    return { valid: token.matches, digestMatches: !token.mismatch, cert: token.cert, pool: token.certificates, algorithmText: token.algorithm, digestName: token.digestName, timestamp: token, problem: token.matches ? null : token.error };
  }

  if (subFilter === 'adbe.x509.rsa_sha1') {
    const stored = sigDict.get('Cert');
    const pool = (stored.isArray() ? listOf(stored) : [stored]).filter((c) => c.isString()).map((c) => tryParseCertificate(Buffer.from(c.asByteString()))).filter(Boolean);
    if (!pool.length) return { valid: false, unverifiable: true, problem: 'Sertifikat penanda tangan tidak disertakan di dalam dokumen.' };
    const signature = readAsn1(encoded).octets();
    const algorithm = { oid: OID.rsa, params: null };
    const digestName = ['sha1', 'sha256', 'sha384', 'sha512'].find((d) => verifySignatureValue({ spki: pool[0].spki, algorithm, digestName: d, parts, signature }));
    return { valid: Boolean(digestName), digestMatches: Boolean(digestName), cert: pool[0], pool, algorithmText: algorithmLabel({ family: 'rsa', digest: digestName || 'sha1' }), digestName: digestName || 'sha1' };
  }

  const cms = parseCms(encoded);
  if (!cms.signers.length) return { valid: false, problem: 'Data tanda tangan tidak berisi penanda tangan.' };
  // adbe.pkcs7.sha1: yang ditandatangani adalah sidik jari dokumen yang disimpan di dalam CMS, bukan isinya langsung.
  // Format lain kadang ikut membawa salinan isi; salinan itu diabaikan dan yang diperiksa tetap byte di berkas.
  const enveloped = ['sha1', 'sha256', 'sha384', 'sha512'].find((name) => cms.content && hashOf(name).length === cms.content.length && cms.content.equals(digestOf(name)));
  if (subFilter === 'adbe.pkcs7.sha1' && cms.content && !enveloped) {
    const cert = findSignerCertificate(cms.signers[0], [...cms.certificates, ...extraCertificates]);
    return { valid: false, digestMatches: false, cert, pool: cms.certificates };
  }
  const results = cms.signers.map((signer) =>
    verifyCmsSigner(cms, signer, {
      digestOf: enveloped ? (name) => hashOf(name, cms.content) : digestOf,
      contentParts: enveloped ? [cms.content] : parts,
      extraCertificates,
    })
  );
  const main = results[0];
  const signer = cms.signers[0];
  const out = {
    valid: results.every((r) => r.digestMatches && r.signatureValid && !r.problem),
    digestMatches: results.every((r) => r.digestMatches),
    unverifiable: !main.cert,
    problem: results.find((r) => r.problem)?.problem || null,
    cert: main.cert,
    pool: cms.certificates,
    signingTime: main.signingTime,
    algorithmText: algorithmLabel(main.algorithm),
    digestName: enveloped || main.digestName,
    signatureDigest: main.algorithm.digest,
    otherSigners: results.slice(1).map((r) => (r.cert ? certName(r.cert) : 'tidak dikenal')),
    timestamp: null,
  };
  const tokens = (signer.unsigned.get(OID.timeStampToken) || []).map((t) => verifyTimestampToken(t.raw, (name) => hashOf(name, signer.signature), [...cms.certificates, ...extraCertificates]));
  if (tokens.length) out.timestamp = tokens.find((t) => t.valid) || tokens[0];
  return out;
}

/** Perubahan antara versi yang ditandatangani (`end` byte pertama) dan dokumen sekarang. */
function changesSince(mupdf, { bytes, end, password, pdfDoc, latest, latestCopy, field, rangeText }) {
  const only = (kind) => {
    const log = new ChangeLog();
    log.add(kind);
    return { changes: log.list() };
  };
  if (isBlankBytes(bytes.subarray(end))) return { changes: [] };
  if (hasForeignTail(bytes, end)) return only('unknown-data');
  if (pdfDoc.wasRepaired()) return only('unreadable');
  let signedDoc = null;
  try {
    signedDoc = openPdfBytes(mupdf, bytes.subarray(0, end), password);
    if (signedDoc.wasRepaired()) return only('unreadable');
    const before = new Revision(signedDoc);
    const own = [...before.fields.values()].find((f) => f.name === field.name && f.type === 'Sig' && isSigned(f));
    if (!own || own.dict.get('V').get('ByteRange').toString() !== rangeText) {
      return { changes: [], problem: 'Tanda tangan ini dipindahkan dari kolom atau dokumen lain.' };
    }
    const sources = { mupdf, before: () => openPdfBytes(mupdf, bytes.subarray(0, end), password), after: latestCopy, afterCopy: () => openPdfBytes(mupdf, bytes, password) };
    return { changes: new RevisionDiff(mupdf, before, latest(), sources).run() };
  } catch (err) {
    passOutOfMemory(err);
    return only('unreadable');
  } finally {
    destroyQuietly(signedDoc);
  }
}

/** Terapkan aturan sertifikasi dan penguncian tanda tangan itu pada daftar perubahan. */
function judgeChanges(changes, locks, ownField) {
  // Tanda tangan biasa mengizinkan isian, tanda tangan, dan komentar, sama seperti Acrobat.
  const level = Math.min(locks.certification || 3, locks.fieldLock?.permission || 3);
  const out = [];
  for (const c of changes) {
    if (c.kind === 'signature-removed' && c.fields.includes(ownField)) {
      out.push({ kind: c.kind, description: 'data tanda tangan ini sendiri diubah', allowed: false, pages: [], fields: [ownField] });
      if (c.fields.length === 1) continue;
      c.fields = c.fields.filter((f) => f !== ownField);
    }
    const locked = c.lockable.filter((f) => isFieldLocked(locks.fieldLock, f));
    const allowed = (CHANGE_LEVEL[c.kind] || Infinity) <= level;
    const report = (kind, change, ok) => out.push({ kind, description: CHANGE_TEXT[kind](change), allowed: ok, pages: change.pages.map((p) => p + 1), fields: change.fields });
    if (allowed && locked.length) {
      report('locked-field', { ...c, fields: locked }, false);
      const free = c.fields.filter((f) => !locked.includes(f));
      if (free.length) report(c.kind, { ...c, fields: free }, true);
    } else report(c.kind, c, allowed);
  }
  return out;
}

const CERTIFICATION_TEXT = {
  1: 'Dokumen disertifikasi; tidak ada perubahan yang diizinkan.',
  2: 'Dokumen disertifikasi; hanya mengisi formulir dan menandatangani yang diizinkan.',
  3: 'Dokumen disertifikasi; mengisi formulir, menandatangani, dan memberi komentar diizinkan.',
};

/** Status akhir dan kalimatnya. Urutannya dari masalah paling berat. */
function concludeSignature(s, check, rangeProblem) {
  const stamp = s.kind === 'timestamp';
  const set = (status, statusText) => Object.assign(s, { status, statusText });
  if (rangeProblem) return set('invalid', `Tidak sah. ${rangeProblem}`);
  if (check.unverifiable) return set('unverifiable', `Tidak bisa diperiksa. ${check.problem}`);
  if (!s.signatureValid) {
    if (check.digestMatches === false) return set('invalid', `Tidak sah. Isi dokumen sudah diubah atau rusak sejak ${stamp ? 'distempel' : 'ditandatangani'}.`);
    return set('invalid', `Tidak sah. ${check.problem || `Nilai tanda tangan tidak cocok dengan sertifikat "${s.certSubjectCN}", jadi bisa palsu atau rusak.`}`);
  }
  const since = stamp ? 'distempel' : 'ditandatangani';
  const forbidden = s.changesAfterSigning.filter((c) => !c.allowed);
  if (forbidden.some((c) => c.kind === 'unreadable')) {
    return set('unverifiable', `Tidak bisa dipastikan. Versi yang ${since} masih cocok, tetapi struktur file ini rusak sesudahnya sehingga perubahannya tidak bisa diperiksa.`);
  }
  const text = (list) => enumerate((list.length > 1 ? list.filter((c) => c.kind !== 'support') : list).map((c) => c.description), 6);
  if (forbidden.length) {
    const byRule = s.certificationLevel && forbidden.every((c) => CHANGE_LEVEL[c.kind]) ? ' Perubahan itu dilarang oleh sertifikasi dokumen.' : '';
    return set('invalid', `Tidak sah lagi. Setelah ${since}, ${sentence(text(forbidden))}${byRule} Versi yang ${since} masih utuh di dalam file.`);
  }

  const holder = stamp ? 'server stempel waktu' : 'penanda tangan';
  const reason = s.trust.detail.replace(/\.$/, '').replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
  const identity = s.trust.trusted ? `Identitas ${holder} terpercaya.` : `Identitas ${holder} belum terpercaya (${reason}).`;
  const verdict = stamp ? 'Stempel waktu sah' : 'Sah';
  const touched = s.changesAfterSigning.filter((c) => !HARMLESS_CHANGES.has(c.kind));
  if (touched.length) {
    return set('valid-changed', `${verdict} untuk versi yang ${since}. Sesudahnya ${text(touched)}; perubahan seperti ini diizinkan oleh tanda tangan ini. ${identity}`);
  }
  const later = s.changesAfterSigning.filter((c) => ['signature', 'validation', 'metadata'].includes(c.kind));
  const unchanged = sentence(`Isi dokumen tidak berubah sejak ${since}${later.length ? `; sesudahnya ${text(later)}` : ''}`);
  if (s.trust.trusted) return set('valid', `${verdict}. ${unchanged} ${identity}`);
  return set('valid-untrusted', `${verdict} tetapi identitas ${holder} belum terpercaya (${reason}). ${unchanged}`);
}

function timestampReport(token, trust) {
  if (!token) return null;
  return {
    valid: token.valid,
    time: token.time ? token.time.toISOString() : null,
    authority: token.authority,
    trusted: Boolean(trust?.trusted),
    trustDetail: trust?.detail || '',
    algorithm: token.algorithm || '',
    error: token.error,
  };
}

/** Periksa semua tanda tangan pada byte PDF. `trust` = { trustedCerts, trustedFingerprints, useSystemRoots }. */
function verifyBytes(mupdf, bytes, password = '', trust = {}) {
  const pdfDoc = openPdfBytes(mupdf, bytes, password);
  try {
    const fields = signatureFields(pdfDoc).filter(isSigned);
    const pages = fields.length ? mapAnnotationPages(pdfDoc) : new Map();
    const stored = fields.length ? readSecurityStoreCertificates(pdfDoc) : [];
    const items = fields
      .map((field) => ({ field, sigDict: field.dict.get('V') }))
      .map((item) => ({ ...item, range: readSignedRange(bytes, item.sigDict) }))
      .sort((a, b) => (a.range.end ?? Infinity) - (b.range.end ?? Infinity));
    let revision = null;
    let copy = null;
    const latest = () => (revision = revision || new Revision(pdfDoc));
    const latestCopy = () => (copy ??= openPdfBytes(mupdf, bytes, password)); // untuk digambar; dokumen yang dibandingkan tidak disentuh
    // Semua versi dibandingkan dulu: memuat halaman bisa membuat MuPDF mengganti tampilan yang masih akan dibandingkan.
    let changes;
    try {
      changes = items.map(({ field, sigDict, range }) =>
        range.problem ? { changes: [] } : changesSince(mupdf, { bytes, end: range.end, password, pdfDoc, latest, latestCopy, field, rangeText: sigDict.get('ByteRange').toString() })
      );
    } finally {
      destroyQuietly(copy);
    }
    const signatures = items.map((item, i) => verifyOne(mupdf, pdfDoc, { ...item, after: changes[i], index: i + 1, bytes, pages, stored, trust }));
    return summarize(pdfDoc, bytes, signatures, items.map(({ range }) => range.end ?? range.missingEnd));
  } finally {
    destroyQuietly(pdfDoc);
  }
}

function verifyOne(mupdf, pdfDoc, { field, sigDict, range, after, index, bytes, pages, stored, trust }) {
  const subFilter = nameOf(sigDict.get('SubFilter'));
  const locks = readSignatureLocks(sigDict);
  const widget = field.widgets[0];
  const pageIndex = widget ? pages.get(widget.isIndirect() ? widget.asIndirect() : 0) ?? null : null;
  const box = widget && pageIndex !== null ? widgetGeometry(mupdf, pdfDoc, widget, pageIndex).norm : null;
  const hidden = widget && widget.get('F').isNumber() ? (widget.get('F').asNumber() & 34) !== 0 : false;
  const s = {
    index,
    kind: subFilter === 'ETSI.RFC3161' || nameOf(sigDict.get('Type')) === 'DocTimeStamp' ? 'timestamp' : 'signature',
    fieldName: field.name,
    pageIndex,
    rect: box && box.wNorm > 0.0005 && box.hNorm > 0.0005 ? box : null,
    visible: Boolean(box && box.wNorm > 0.0005 && box.hNorm > 0.0005 && !hidden && widget.get('AP', 'N').isStream()),
    name: textOf(sigDict.get('Name')),
    reason: textOf(sigDict.get('Reason')),
    location: textOf(sigDict.get('Location')),
    contactInfo: textOf(sigDict.get('ContactInfo')),
    signDate: textOf(sigDict.get('M')),
    signedAt: null,
    signedAtSource: null,
    coversWholeDocument: !range.problem && isBlankBytes(bytes.subarray(range.end)),
    signedRevisionSize: range.end ?? null,
    intact: false,
    signatureValid: false,
    status: 'invalid',
    statusText: '',
    certSubjectCN: '',
    certOrganization: '',
    certIssuerCN: '',
    validFrom: '',
    validTo: '',
    certInfo: null,
    chain: [],
    trust: { status: 'unknown', trusted: false, detail: '', psre: '' },
    subFilter,
    signatureAlgorithm: '',
    digestAlgorithm: '',
    timestamp: null,
    certificationLevel: locks.certification,
    certificationText: CERTIFICATION_TEXT[locks.certification] || '',
    fieldLock: locks.fieldLock,
    changesAfterSigning: [],
    changesAllowed: true,
    notes: [],
    error: null,
  };

  let check = {};
  if (!range.problem) {
    try {
      const parts = [bytes.subarray(0, range.gapStart), bytes.subarray(range.gapEnd, range.end)];
      check = checkSignatureValue({ sigDict, subFilter, contents: range.contents, parts, extraCertificates: stored });
    } catch (err) {
      passOutOfMemory(err);
      if (err instanceof UnsupportedAlgorithm) check = { unverifiable: true, problem: err.message };
      else if (!KNOWN_SUBFILTERS.has(subFilter)) check = { unverifiable: true, problem: `Format tanda tangan "${subFilter || 'tidak disebutkan'}" tidak didukung.` };
      else check = { problem: 'Data tanda tangan rusak.' };
    }
  }
  s.signatureValid = Boolean(check.valid);
  s.signatureAlgorithm = check.algorithmText || '';
  s.digestAlgorithm = check.digestName ? DIGEST_LABEL(check.digestName) : '';

  const trustOf = (cert, pool, at, purpose = null) =>
    evaluateTrust(cert, [...pool, ...stored], { ...trust, at, purpose, event: purpose ? 'stempel waktu dibuat' : 'dokumen ditandatangani' });
  const { cert, timestamp } = check;
  const stampTrust = timestamp?.valid ? trustOf(timestamp.cert, timestamp.certificates, timestamp.time, 'timeStamping') : null;
  s.timestamp = timestampReport(timestamp, stampTrust);

  const claimed = check.signingTime || core.parsePdfDate(s.signDate);
  const signedAt = timestamp?.valid ? timestamp.time : claimed;
  if (signedAt) Object.assign(s, { signedAt: signedAt.toISOString(), signedAtSource: timestamp?.valid ? 'timestamp' : 'signer-clock' });

  if (cert) {
    const info = certificateInfo(cert);
    const verdict = (s.kind === 'timestamp' && stampTrust) || trustOf(cert, check.pool || [], signedAt || new Date(), s.kind === 'timestamp' ? 'timeStamping' : null);
    Object.assign(s, {
      certInfo: info,
      certSubjectCN: info.subjectCN,
      certOrganization: info.organization,
      certIssuerCN: info.issuerCN,
      validFrom: info.validFrom,
      validTo: info.validTo,
      chain: verdict.chain.map(certificateInfo),
      trust: trustReport(verdict),
    });
    addCertificateNotes(s, cert, check, signedAt);
  }

  s.changesAfterSigning = judgeChanges(after.changes, locks, field.name);
  s.changesAllowed = s.changesAfterSigning.every((c) => c.allowed);
  concludeSignature(s, check, range.problem || after.problem);
  // Sertifikat asli bisa disalin ke tanda tangan palsu, jadi nama penerbitnya tidak ditampilkan di tanda tangan yang tidak sah.
  if (!s.status.startsWith('valid')) s.trust.psre = '';
  s.intact = s.signatureValid && !after.problem && s.changesAllowed && s.changesAfterSigning.every((c) => HARMLESS_CHANGES.has(c.kind));
  s.error = s.intact ? null : s.statusText;
  return s;
}

function addCertificateNotes(s, cert, check, signedAt) {
  const weak = [check.digestName, check.signatureDigest].find((d) => WEAK_DIGESTS.has(d));
  if (weak) s.notes.push(`Memakai ${DIGEST_LABEL(weak)}, algoritme lama yang tidak lagi dianggap aman.`);
  const bits = /^RSA (\d+)/.exec(s.certInfo.keyAlgorithm);
  if (bits && Number(bits[1]) < 2048) s.notes.push(`Kunci RSA ${bits[1]} bit terlalu pendek untuk ukuran sekarang, jadi lebih mudah dipalsukan.`);
  if (check.otherSigners?.length) s.notes.push(`Satu tanda tangan ini dibuat bersama ${enumerate(check.otherSigners)}; rinciannya hanya menampilkan penanda tangan pertama.`);
  if (s.timestamp && !s.timestamp.valid) s.notes.push(`Stempel waktu tidak dipakai: ${s.timestamp.error}`);
  if (s.kind === 'signature' && s.timestamp?.valid && !s.timestamp.trusted) s.notes.push('Server stempel waktunya belum terpercaya di komputer ini, jadi waktu penandatanganan belum bisa dijadikan bukti.');
  if (s.visible && s.rect.wNorm * s.rect.hNorm > 0.3) s.notes.push(`Stempelnya menutupi sebagian besar halaman ${s.pageIndex + 1}, jadi isi di baliknya mungkin tidak terlihat.`);
  if (s.signedAtSource === 'signer-clock') {
    s.notes.push('Waktu penandatanganan berasal dari jam komputer penanda tangan, tidak dibuktikan oleh stempel waktu.');
    if (new Date() > cert.notAfter && isValidAt(cert, signedAt)) s.notes.push(`Sertifikat kini sudah kedaluwarsa (${dateOnly(cert.notAfter)}), tetapi masih berlaku pada waktu yang tercatat.`);
  }
  if (s.trust.trusted && !s.certInfo.isSelfSigned) s.notes.push('Status pencabutan sertifikat (CRL/OCSP) tidak diperiksa.');
}

/** Tanda tangan yang datanya masih ada di berkas tetapi tidak terpasang pada kolom mana pun, atau terpotong. */
function countDetachedSignatures(pdfDoc, bytes, attachedEnds) {
  const known = new Set(attachedEnds);
  const usage = core.getCatalog(pdfDoc).get('Perms', 'UR3');
  if (usage.isDictionary() && usage.get('ByteRange').isArray()) {
    const r = exactInts(usage.get('ByteRange'));
    known.add(r[2] + r[3]);
  }
  let count = 0;
  for (let at = bytes.indexOf('/ByteRange'); at >= 0; at = bytes.indexOf('/ByteRange', at + 10)) {
    const m = /^\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(bytes.toString('latin1', at, at + 120));
    if (!m) continue;
    const end = Number(m[2]) + Number(m[3]);
    if (!known.has(end) && (end > bytes.length || bytes[Number(m[1])] === 0x3c)) {
      known.add(end);
      count++;
    }
  }
  return count;
}

function summarize(pdfDoc, bytes, signatures, attachedEnds) {
  const signers = signatures.filter((s) => s.kind === 'signature');
  // Identitas yang dinilai adalah penanda tangannya; stempel waktu dokumen hanya menentukan bila berdiri sendiri.
  const judged = signers.length ? signers : signatures;
  const warnings = [];
  const detached = countDetachedSignatures(pdfDoc, bytes, attachedEnds);
  if (detached && signatures.length) warnings.push(`File ini masih menyimpan ${detached} tanda tangan lama yang sudah dilepas atau rusak, jadi tidak ikut diperiksa.`);
  const certified = signatures.find((s) => s.certificationLevel);
  const base = {
    ok: true,
    hasSignatures: signatures.length > 0,
    allIntact: signatures.length > 0 && signatures.every((s) => s.intact),
    allTrusted: judged.length > 0 && judged.every((s) => s.trust.trusted),
    signatures,
    certificationLevel: certified?.certificationLevel || 0,
    certificationText: certified?.certificationText || '',
    detachedSignatures: detached,
  };
  const finish = (status, statusText) => ({ ...base, status, statusText, ...(warnings.length ? { warnings } : {}) });
  if (!signatures.length) {
    return finish('unsigned', detached ? 'Dokumen ini berisi sisa tanda tangan digital yang sudah dilepas atau rusak, jadi tidak ada yang bisa diperiksa.' : 'Dokumen ini belum ditandatangani secara digital.');
  }
  if (signatures.length === 1) return finish(signatures[0].status, signatures[0].statusText);

  const worstOf = (list, order) => order.find((st) => list.some((s) => s.status === st));
  const worst = worstOf(signatures, ['invalid', 'unverifiable', 'valid-changed']) || worstOf(judged, ['valid-untrusted', 'valid']);
  const holder = (s) => s.certSubjectCN || s.name || s.fieldName;
  const listed = (st) => {
    const pick = (kind) => signatures.filter((s) => s.status === st && s.kind === kind);
    const names = enumerate(pick('signature').map((s) => `"${holder(s)}"`), 4);
    const stamps = enumerate(pick('timestamp').map(holder), 4);
    return [names && `tanda tangan ${names}`, stamps && `stempel waktu ${stamps}`].filter(Boolean).join(' dan ');
  };
  const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);
  const count = new Set(judged.map((s) => s.signedRevisionSize)).size;
  const noun = signers.length ? 'tanda tangan' : 'stempel waktu';
  const all = count > 1 ? `Semua ${count} ${noun}` : `${upper(noun)} di dokumen ini`;
  const who = signers.length ? 'penanda tangan' : 'server stempel waktu';
  const unknown = enumerate(judged.filter((s) => !s.trust.trusted).map((s) => `"${holder(s)}"`), 4);
  const sentences = {
    invalid: () => `${upper(listed('invalid'))} tidak sah. Periksa rinciannya sebelum memakai dokumen ini.`,
    unverifiable: () => `${upper(listed('unverifiable'))} tidak bisa diperiksa.`,
    'valid-changed': () => {
      // Yang berubah setelah tanda tangan tertua sudah mencakup semua perubahan berikutnya.
      const oldest = signatures.filter((s) => s.status === 'valid-changed').reduce((a, b) => (b.signedRevisionSize < a.signedRevisionSize ? b : a));
      const later = enumerate(oldest.changesAfterSigning.filter((c) => !HARMLESS_CHANGES.has(c.kind)).map((c) => c.description), 6);
      const since = `${oldest.kind === 'timestamp' ? 'stempel waktu' : 'tanda tangan'} "${holder(oldest)}"`;
      return `${all} sah untuk versi yang ditandatangani. Setelah ${since}, ${later}; perubahan seperti ini diizinkan.${unknown ? ` Identitas ${who} belum terpercaya (${unknown}).` : ''}`;
    },
    'valid-untrusted': () => `${all} sah tetapi identitas ${who} belum terpercaya (${unknown}). Isi dokumen tidak berubah.`,
    valid: () => `${all} sah. Isi dokumen tidak berubah dan identitas ${who} terpercaya.`,
  };
  return finish(worst, sentences[worst]());
}

/**
 * Periksa semua tanda tangan digital di sebuah PDF.
 * Opsi: trustedCertPaths (file CA/sertifikat yang dipercaya), trustedFingerprints (SHA-256), useSystemRoots.
 */
async function verifyDigitalSignatures(payload, onProgress) {
  const { filePath, trustedCertPaths = [], trustedFingerprints = [], useSystemRoots = true } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  try {
    onProgress?.({ current: 0, total: 1, stage: 'verify', message: 'Memeriksa tanda tangan digital…' });
    const mupdf = await getMuPDF();
    destroyQuietly(openSource(mupdf, filePath, password, { fromDisk: true })); // galat password/berkas yang seragam
    const warnings = [];
    const result = verifyBytes(mupdf, readPdfFile(filePath), password, { ...loadUserTrust(trustedCertPaths, trustedFingerprints, warnings), useSystemRoots });
    onProgress?.({ current: 1, total: 1, stage: 'verify', message: 'Selesai' });
    return withWarnings(result, warnings);
  } catch (err) {
    return friendlyFailure(err, 'Tanda tangan di PDF ini gagal diperiksa karena isinya tidak bisa diproses. Minta salinan asli dari pengirimnya.');
  }
}

// ============================================================================
// 14. KOLOM TANDA TANGAN
// ============================================================================
/** Kolom kosong diberi bingkai sendiri; tanpa itu sebagian pembaca menggambar penanda yang miring di halaman berotasi. */
function drawEmptyField(mupdf, pdfDoc, widget, pageIndex, label) {
  const { width: W, height: H, turn } = widgetGeometry(mupdf, pdfDoc, widget, pageIndex);
  if (W < 0.5 || H < 0.5) return;
  const tmp = new mupdf.PDFDocument();
  let painter = null;
  try {
    tmp.insertPage(-1, tmp.addPage([0, 0, Math.max(1, W), Math.max(1, H)], 0, tmp.newDictionary(), 'q Q'));
    const page = tmp.findPage(0);
    painter = core.createTextPainter(mupdf, tmp);
    const content = emptyFieldContent(painter, page, W, H, label);
    page.put('Contents', tmp.addStream(content, {}));
    if (painter.usedEmbeddedFonts()) tmp.subsetFonts();
    const ap = pdfDoc.newDictionary();
    ap.put('N', plainAppearance(pdfDoc, { W, H, turn, content, resources: pdfDoc.graftObject(page.get('Resources')) }));
    widget.put('AP', ap);
  } finally {
    painter?.destroy();
    destroyQuietly(tmp);
  }
}

/** Isi tampilan kolom kosong buatan aplikasi ini: bingkai putus-putus tipis, lalu label kecil abu-abu bila muat. */
function emptyFieldContent(painter, page, W, H, label) {
  const size = clamp(H * 0.18, 4, 8);
  const ops = [`q 0.58 0.64 0.72 RG 0.6 w [3 2] 0 d 0.5 0.5 ${num(W - 1)} ${num(H - 1)} re S Q`];
  let text = label;
  while (text && painter.measure(text, { family: 'Arial', size }) > W - 8) text = text.slice(0, -1);
  if (text && H > size * 1.8) ops.push(painter.ops(page, painter.layout(text, { family: 'Arial', size }), { x: 4, y: 3.5, color: '#64748b' }));
  return ops.join('\n');
}

/** Bentuk isi yang ditulis emptyFieldContent; penentunya tetap perbandingan gambar di isOwnEmptyLook. */
const OWN_EMPTY_LOOK = /^q 0\.58 0\.64 0\.72 RG 0\.6 w \[3 2\] 0 d 0\.5 0\.5 [\d.]+ [\d.]+ re S Q(?: q 0\.3922 0\.4549 0\.5451 rg 0\.3922 0\.4549 0\.5451 RG(?: BT \/[A-Za-z0-9_.+-]+ [\d.]+ Tf 0 Tr [-\d. ]+ Tm (?:<[0-9a-fA-F]*>|\((?:[^()\\]|\\.)*\)) Tj ET)+ Q)?$/;

/** Topeng titik yang tergambar (tidak tembus pandang) di halaman `page` pada skala `scale`. */
function maskOf(mupdf, page, scale) {
  const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, true, false);
  try {
    const [cols, rows, data] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getPixels()];
    const mask = new Uint8Array(cols * rows);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] > 64 ? 1 : 0;
    return { cols, rows, mask };
  } finally {
    destroyQuietly(pixmap);
  }
}

/**
 * Dokumen dan pelukis huruf untuk menggambar ulang tampilan kolom kosong. Dipakai ulang supaya huruf besar (misalnya huruf cadangan
 * Mandarin yang belasan MB) cukup dimuat sekali per proses. Tiap pakai hanya meninggalkan isi halaman kecil; dokumennya diganti baru
 * sesudah REDRAW_USES kali supaya sisa itu tidak menumpuk.
 */
let redrawKit = null;
const REDRAW_USES = 5000;

function dropRedrawKit() {
  if (!redrawKit) return;
  try {
    redrawKit.painter.destroy();
  } catch {
    // Pelukisnya sudah rusak; dokumennya tetap dilepas.
  }
  destroyQuietly(redrawKit.doc);
  redrawKit = null;
}

/** Topeng titik yang akan digambar tampilan kolom kosong aplikasi ini untuk kotak W x H dan `label` (lihat emptyFieldContent). */
function ownLookMask(mupdf, W, H, label, scale) {
  if (redrawKit && (redrawKit.mupdf !== mupdf || redrawKit.uses >= REDRAW_USES)) dropRedrawKit();
  if (!redrawKit) {
    const doc = new mupdf.PDFDocument();
    redrawKit = { mupdf, doc, painter: core.createTextPainter(mupdf, doc), uses: 0 };
  }
  redrawKit.uses++;
  const { doc, painter } = redrawKit;
  let page = null;
  try {
    doc.insertPage(-1, doc.addPage([0, 0, W, H], 0, doc.newDictionary(), 'q Q'));
    const pageObj = doc.findPage(doc.countPages() - 1);
    pageObj.put('Contents', doc.addStream(emptyFieldContent(painter, pageObj, W, H, label), {}));
    page = doc.loadPage(doc.countPages() - 1);
    return maskOf(mupdf, page, scale);
  } catch (err) {
    destroyQuietly(page);
    page = null;
    dropRedrawKit();
    throw err;
  } finally {
    if (page) {
      destroyQuietly(page);
      try {
        doc.deletePage(doc.countPages() - 1);
      } catch {
        dropRedrawKit();
      }
    }
  }
}

/** Huruf dari kanan ke kiri (Ibrani, Arab): MuPDF membacanya menurut urutan tampil, jadi bisa terbalik dari urutan tulisannya. */
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;

/**
 * Apakah `look` persis tampilan kolom kosong yang akan digambar aplikasi ini sendiri untuk kotak dan label itu? Tampilan itu digambar
 * di atas latar tembus pandang, lalu digambar ulang dari ukuran kotaknya dan teks labelnya dengan huruf Arial milik aplikasi; bentuk
 * keduanya harus sama, dengan kelonggaran setengah poin untuk beda kecil antarversi huruf. Labelnya dicoba dari `labels` (dari tooltip
 * kolom) lalu dari teks yang terbaca. Huruf tertanam yang bentuknya dipalsukan, goresan tambahan, coretan sewarna kertas, atau label
 * yang lebih besar dari biasanya membuatnya bukan tampilan aplikasi ini.
 */
function isOwnEmptyLook(mupdf, look, labels = []) {
  let tmp = null;
  let page = null;
  try {
    if (!look.isStream()) return false;
    const box = look.get('BBox');
    if (!box.isArray() || box.length !== 4) return false;
    const [x0, y0, W, H] = [0, 1, 2, 3].map((i) => box.get(i).asNumber());
    if (x0 !== 0 || y0 !== 0 || !(W >= 0.5 && H >= 0.5) || W * H > 4e6) return false;
    if (!OWN_EMPTY_LOOK.test(look.readStream().asString().replace(/\s+/g, ' ').trim())) return false;
    const resources = look.get('Resources');
    if (resources.isDictionary() && !keysOf(resources).every((key) => key === 'Font' || key === 'ProcSet')) return false;
    // Huruf Type3 menggambar dirinya sendiri, termasuk warnanya; label aplikasi ini tidak pernah memakainya.
    let plainFonts = true;
    const fonts = resources.isDictionary() ? resources.get('Font') : null;
    if (fonts?.isDictionary()) fonts.forEach((font) => (plainFonts &&= font.isDictionary() && nameOf(font.get('Subtype')) !== 'Type3' && isNil(font.get('CharProcs'))));
    if (!plainFonts) return false;
    tmp = new mupdf.PDFDocument();
    const copy = tmp.graftObject(look);
    copy.put('Matrix', [1, 0, 0, 1, 0, 0]);
    const shelf = tmp.newDictionary();
    shelf.put('L', copy);
    const holder = tmp.newDictionary();
    holder.put('XObject', shelf);
    tmp.insertPage(-1, tmp.addPage([0, 0, W, H], 0, holder, 'q /L Do Q'));
    page = tmp.loadPage(0);
    const words = page.toStructuredText();
    let read = '';
    try {
      read = words.asText().replace(/\s+$/, '');
    } finally {
      destroyQuietly(words);
    }
    const tries = [...new Set([...labels, read, RIGHT_TO_LEFT.test(read) ? [...read].reverse().join('') : read])].filter((text) => !text.includes('\n'));
    // Paling banyak sekitar enam juta titik per gambar; kotak yang lebih besar digambar lebih kasar.
    const scale = Math.min(3, Math.sqrt(6e6 / (W * H)));
    const real = maskOf(mupdf, page, scale);
    // Setiap titik yang digambar salah satunya harus berada paling jauh setengah poin dari gambar yang lain.
    const reach = Math.max(1, Math.ceil(scale / 2));
    const realNear = spread(real.mask, real.cols, real.rows, reach);
    const outside = (mask, near) => {
      let count = 0;
      for (let i = 0; i < mask.length; i++) if (mask[i] && !near[i]) count++;
      return count;
    };
    return tries.some((label) => {
      const redrawn = ownLookMask(mupdf, W, H, label, scale);
      if (real.cols !== redrawn.cols || real.rows !== redrawn.rows) return false;
      return outside(redrawn.mask, realNear) <= 2 && outside(real.mask, spread(redrawn.mask, real.cols, real.rows, reach)) <= 2;
    });
  } catch (err) {
    passOutOfMemory(err);
    return false;
  } finally {
    destroyQuietly(page);
    destroyQuietly(tmp);
  }
}

/** Topeng `mask` (cols x rows) yang diperlebar `reach` titik ke segala arah. */
function spread(mask, cols, rows, reach) {
  // Sekali mendatar, sekali menegak: setiap titik ditandai bila ada titik bertanda paling jauh `reach` di kiri atau kanannya.
  const pass = (from, lines, length, at) => {
    const out = new Uint8Array(from.length);
    for (let line = 0; line < lines; line++) {
      let last = -Infinity;
      for (let i = 0; i < length; i++) {
        if (from[at(line, i)]) last = i;
        if (i - last <= reach) out[at(line, i)] = 1;
      }
      last = Infinity;
      for (let i = length - 1; i >= 0; i--) {
        if (from[at(line, i)]) last = i;
        if (last - i <= reach) out[at(line, i)] = 1;
      }
    }
    return out;
  };
  return pass(pass(mask, rows, cols, (y, x) => y * cols + x), cols, rows, (x, y) => y * cols + x);
}

function plainAppearance(pdfDoc, { W, H, turn, content, resources }) {
  const d = pdfDoc.newDictionary();
  d.put('Type', pdfDoc.newName('XObject'));
  d.put('Subtype', pdfDoc.newName('Form'));
  d.put('BBox', [0, 0, +num(W), +num(H)]);
  d.put('Matrix', [...turn, 0, 0]);
  d.put('Resources', resources);
  return pdfDoc.addStream(content, d);
}

/** Simpan; bila dokumen bertanda tangan, pastikan tanda tangan yang tadinya sah tidak menjadi batal. */
function saveKeepingSignatures(mupdf, pdfDoc, { source, password, outputPath, fallbackPath, force = false, ignoreFields = new Set() }) {
  const { bytes, warnings } = core.serializePdf(pdfDoc);
  const before = verifyBytes(mupdf, source, password).signatures.filter((s) => s.status !== 'invalid' && !ignoreFields.has(s.fieldName));
  if (before.length) {
    const after = new Map(verifyBytes(mupdf, bytes, password).signatures.map((s) => [s.fieldName, s]));
    const broken = before.filter((s) => (after.get(s.fieldName)?.status || 'invalid') === 'invalid').map((s) => `"${s.certSubjectCN || s.fieldName}"`);
    if (broken.length && !force) throw new SignError('WOULD_BREAK', `Perubahan ini akan membatalkan tanda tangan ${enumerate(broken)}, jadi file tidak disimpan.`);
    if (broken.length) warnings.push(`Tanda tangan ${enumerate(broken)} tidak berlaku lagi karena perubahan ini.`);
  }
  return { ...saveResult(outputPath, fallbackPath, bytes), warnings };
}

const withWarnings = (result, warnings) => {
  const unique = [...new Set([...(result.warnings || []), ...warnings])];
  const out = { ...result };
  delete out.warnings;
  return unique.length ? { ...out, warnings: unique } : out;
};

/**
 * Siapkan satu atau beberapa kolom tanda tangan kosong untuk diisi orang lain.
 * `fields`: [{ name, pageIndex, xNorm, yNorm, wNorm, hNorm, tooltip, required, lock }]; satu kolom boleh langsung di payload.
 */
async function addSignatureField(payload) {
  const { filePath, fields = null, outputPath = null } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  let pdfDoc = null;
  try {
    const list = Array.isArray(fields) ? fields : [payload || {}];
    if (!list.length) throw new SignError('INVALID_INPUT', 'Tentukan letak kolom tanda tangan terlebih dahulu.');
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const source = readPdfFile(filePath);
    if (!isNil(core.getCatalog(pdfDoc).get('AcroForm', 'XFA'))) throw new SignError('XFA_FORM', 'Dokumen ini memakai formulir XFA (Adobe LiveCycle), sehingga kolom baru tidak akan dikenali Acrobat.');
    assertMayBeSigned(pdfDoc);
    const added = [];
    const addField = (spec) => {
      const pageIndex = resolvePageIndex(spec.pageIndex, pdfDoc.countPages());
      const box = sealBox({ ...spec, wNorm: finiteOr(spec.wNorm, 0.3), hNorm: finiteOr(spec.hNorm, 0.08) });
      if (box.wNorm < 0.005 || box.hNorm < 0.005) throw new SignError('INVALID_INPUT', 'Kotak kolom tanda tangan terlalu kecil.');
      const rect = withPageFrame(mupdf, pdfDoc, pageIndex, (frame) => frame.userRect(frame.boxFromNorm(box)));
      const name = uniqueFieldName(pdfDoc, spec.name || spec.fieldName);
      const tooltip = String(spec.tooltip || '').trim();
      const field = newSignatureField(pdfDoc, { name, pageIndex, rect, flags: 4, tooltip });
      if (spec.required) field.put('Ff', 2);
      const lock = normalizeLock(spec.lock);
      if (lock) field.put('Lock', pdfDoc.addObject(lockDictionary(pdfDoc, 'SigFieldLock', lock)));
      drawEmptyField(mupdf, pdfDoc, field, pageIndex, tooltip || 'Tanda tangan');
      const form = ensureAcroForm(pdfDoc);
      form.put('SigFlags', (form.get('SigFlags').isNumber() ? form.get('SigFlags').asNumber() : 0) | 1);
      added.push({ name, pageIndex, ...box });
    };
    keepingAppearances(pdfDoc, () => list.forEach(addField));
    // Kolom yang dikunci boleh disiapkan belakangan, jadi cukup diberitahukan.
    const missing = list.map((spec) => missingLockFields(pdfDoc, normalizeLock(spec.lock))).filter(Boolean);
    const warnings = missing.length ? [`Kolom ${enumerate(missing)} yang akan dikunci belum ada di dokumen ini.`] : [];
    const saved = saveKeepingSignatures(mupdf, pdfDoc, { source, password, outputPath, fallbackPath: core.siblingPath(filePath, '_kolom_ttd', '.pdf') });
    return withWarnings({ ok: true, ...saved, fieldName: added[0].name, fields: added }, warnings);
  } catch (err) {
    return friendlyFailure(err, 'Kolom tanda tangan gagal ditambahkan karena isi PDF ini tidak bisa diproses. Simpan ulang sebagai PDF baru, lalu coba lagi.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** Daftar kolom tanda tangan (terisi maupun kosong) untuk dipilih pengguna. */
async function listSignatureFields(payload) {
  const { filePath } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  let pdfDoc = null;
  try {
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password, { fromDisk: true });
    const all = signatureFields(pdfDoc);
    const locks = all.filter(isSigned).map((f) => readSignatureLocks(f.dict.get('V')).fieldLock);
    const pages = mapAnnotationPages(pdfDoc);
    const fields = all.map((f) => {
      const widget = f.widgets[0];
      const pageIndex = widget ? pages.get(widget.isIndirect() ? widget.asIndirect() : 0) ?? null : null;
      const box = widget && pageIndex !== null ? widgetGeometry(mupdf, pdfDoc, widget, pageIndex).norm : null;
      const ff = f.dict.getInheritable('Ff');
      return {
        name: f.name,
        signed: isSigned(f),
        signerName: isSigned(f) ? signerNameOf(f.dict.get('V')) : '',
        pageIndex,
        ...(box || { xNorm: 0, yNorm: 0, wNorm: 0, hNorm: 0 }),
        tooltip: textOf(f.dict.get('TU')),
        required: ff.isNumber() ? (ff.asNumber() & 2) !== 0 : false,
        locked: !isSigned(f) && locks.some((l) => isFieldLocked(l, f.name)),
      };
    });
    const pageCount = pdfDoc.countPages();
    core.confirmRead(pdfDoc);
    return { ok: true, fields, pageCount };
  } catch (err) {
    return friendlyFailure(err, 'Kolom tanda tangan gagal dibaca karena isi PDF ini tidak bisa diproses.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 15. MENGHAPUS TANDA TANGAN & MENGAMBIL VERSI YANG DITANDATANGANI
// ============================================================================
function chooseSignatures(report, { fieldName, signatureIndex, all }) {
  const list = report.signatures;
  if (!list.length) throw new SignError('NOT_SIGNED', 'Dokumen ini tidak memiliki tanda tangan digital.');
  if (all) return list;
  if (fieldName || signatureIndex) {
    const found = list.filter((s) => (fieldName ? s.fieldName === fieldName : s.index === Number(signatureIndex)));
    if (!found.length) throw new SignError('FIELD_NOT_FOUND', 'Tanda tangan yang dipilih tidak ditemukan di dokumen ini.');
    return found;
  }
  if (list.length > 1) throw new SignError('CHOOSE_SIGNATURE', `Dokumen ini memiliki ${list.length} tanda tangan. Pilih salah satu: ${enumerate(list.map((s) => `${s.index}. ${s.certSubjectCN || s.fieldName}`), 10)}.`);
  return list;
}

/**
 * Batas versi sebelum tanda tangan `target` dibuat, bila versi itu masih lengkap di dalam file dan
 * sesudahnya hanya ada penandatanganan. Mengembalikan 0 bila tidak bisa dikembalikan tanpa kehilangan isi.
 */
function previousRevisionEnd(mupdf, bytes, password, target, kept) {
  const eof = bytes.lastIndexOf('%%EOF', target.gapStart, 'latin1');
  if (eof < 0) return 0;
  let cut = eof + 5;
  if (bytes[cut] === 0x0d) cut++;
  if (bytes[cut] === 0x0a) cut++;
  cut = Math.max(cut, ...kept.map((s) => s.signedRevisionSize || 0));
  let older = null;
  let newer = null;
  try {
    older = openPdfBytes(mupdf, bytes.subarray(0, cut), password);
    newer = openPdfBytes(mupdf, bytes, password);
    if (older.wasRepaired() || newer.wasRepaired()) return 0;
    const changes = new RevisionDiff(mupdf, new Revision(older), new Revision(newer)).run();
    return changes.every((c) => HARMLESS_CHANGES.has(c.kind) || STAMP_CHANGES.has(c.kind)) ? cut : 0;
  } catch (err) {
    passOutOfMemory(err);
    return 0;
  } finally {
    destroyQuietly(older, newer);
  }
}

/**
 * Versi lama aplikasi ini menggambar stempel di isi halaman. Stempel itu ikut dibuang agar dokumen tidak
 * lagi mengaku bertanda tangan.
 */
function removeLegacySeal(pdfDoc, pageIndex, widget) {
  const contents = pdfDoc.findPage(pageIndex).get('Contents');
  const rect = listOf(widget.get('Rect')).map((v) => v.asNumber());
  if (!contents.isArray() || rect.length < 4) return;
  const corner = ` ${rect[0].toFixed(2)} ${rect[1].toFixed(2)} `;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (!contents.get(i).isStream()) continue;
    const buf = contents.get(i).readStream();
    const ops = Buffer.from(buf.asUint8Array()).toString('latin1');
    destroyQuietly(buf);
    if (!ops.includes('/PDFDSigB ') || !ops.includes(corner)) continue;
    contents.put(i, pdfDoc.addStream('\nQ\n', {})); // Q penutup pasangan "q" yang dipasang di depan isi asli
    return;
  }
}

/** Kosongkan kolom yang dipilih di dokumen terbuka. */
function clearSignatures(mupdf, pdfDoc, names, removeField) {
  const pages = mapAnnotationPages(pdfDoc);
  const root = core.getCatalog(pdfDoc);
  const certifier = root.get('Perms', 'DocMDP');
  const without = (list, number) => {
    for (let i = list.length - 1; i >= 0; i--) if (list.get(i).isIndirect() && list.get(i).asIndirect() === number) list.delete(i);
  };
  for (const f of signatureFields(pdfDoc)) {
    if (!names.has(f.name)) continue;
    const value = f.dict.get('V');
    const certified = !isNil(value) && (certifier.isIndirect() && value.isIndirect() ? certifier.asIndirect() === value.asIndirect() : readSignatureLocks(value).certification > 0);
    if (certified && root.get('Perms').isDictionary()) root.get('Perms').delete('DocMDP');
    f.dict.delete('V');
    for (const widget of f.widgets) {
      const pageIndex = pages.get(widget.isIndirect() ? widget.asIndirect() : 0);
      if (pageIndex !== undefined) removeLegacySeal(pdfDoc, pageIndex, widget);
      if (removeField && pageIndex !== undefined) {
        const annots = pdfDoc.findPage(pageIndex).get('Annots');
        if (annots.isArray()) without(annots, widget.asIndirect());
        continue;
      }
      widget.delete('AP');
      widget.put('F', 4);
      if (pageIndex !== undefined) drawEmptyField(mupdf, pdfDoc, widget, pageIndex, textOf(f.dict.get('TU')) || 'Tanda tangan');
    }
    if (removeField && f.num) {
      const parent = f.dict.get('Parent');
      const holder = isNil(parent) ? root.get('AcroForm', 'Fields') : parent.get('Kids');
      if (holder.isArray()) without(holder, f.num);
    }
  }
  const left = signatureFields(pdfDoc);
  const form = root.get('AcroForm');
  if (!left.some(isSigned)) {
    if (form.isDictionary()) form.put('SigFlags', left.length ? 1 : 0);
    root.delete('DSS');
  }
}

/**
 * Hapus tanda tangan digital. Bila tanda tangan itu adalah revisi terakhir, dokumen dikembalikan persis ke
 * versi sebelumnya; selain itu kolomnya dikosongkan. Tanda tangan lain yang akan batal menghentikan proses
 * kecuali `force`.
 */
async function removeSignature(payload) {
  const { filePath, fieldName = '', signatureIndex = null, all = false, removeField = false, force = false, outputPath = null } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  let pdfDoc = null;
  try {
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const source = readPdfFile(filePath);
    const report = verifyBytes(mupdf, source, password);
    const chosen = chooseSignatures(report, { fieldName, signatureIndex, all });
    const kept = report.signatures.filter((s) => !chosen.includes(s));
    const names = new Set(chosen.map((s) => s.fieldName));
    const removed = chosen.map((s) => ({ index: s.index, fieldName: s.fieldName, name: s.certSubjectCN || s.name }));
    const fallbackPath = core.siblingPath(filePath, '_tanpa_ttd', '.pdf');

    const first = chosen[0];
    const ranges = signatureFields(pdfDoc).filter((f) => f.name === first.fieldName).map((f) => readSignedRange(source, f.dict.get('V')));
    const last = kept.every((s) => s.signedRevisionSize && s.signedRevisionSize < first.signedRevisionSize);
    const cut = last && ranges[0]?.gapStart && !pdfDoc.wasRepaired() ? previousRevisionEnd(mupdf, source, password, ranges[0], kept) : 0;
    const base = cut ? source.subarray(0, cut) : source;
    if (cut) {
      destroyQuietly(pdfDoc);
      pdfDoc = openPdfBytes(mupdf, base, password);
      // Kolom yang disiapkan sebelum ditandatangani masih ada di versi lama dan harus dibuang sendiri bila diminta.
      const stays = signatureFields(pdfDoc).some((f) => names.has(f.name));
      if (!removeField || !stays) return { ok: true, ...saveResult(outputPath, fallbackPath, base), removed, mode: 'revert', signatureCount: kept.length };
    }
    const warnings = [];
    if (!cut && chosen.some((s) => s.fieldLock)) warnings.push('Kolom formulir yang dikunci oleh tanda tangan ini tetap hanya-baca. Buka kuncinya lewat pengaturan formulir bila perlu diisi lagi.');
    keepingAppearances(pdfDoc, () => clearSignatures(mupdf, pdfDoc, names, removeField));
    const saved = saveKeepingSignatures(mupdf, pdfDoc, { source: base, password, outputPath, fallbackPath, force, ignoreFields: names });
    return withWarnings({ ok: true, ...saved, removed, mode: cut ? 'revert' : 'clear', signatureCount: kept.length }, warnings);
  } catch (err) {
    return friendlyFailure(err, 'Tanda tangan gagal dihapus karena isi PDF ini tidak bisa diproses. File aslinya tidak berubah.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** Simpan dokumen persis seperti saat ditandatangani ("lihat versi yang ditandatangani"). */
async function extractSignedRevision(payload) {
  const { filePath, fieldName = '', signatureIndex = null, outputPath = null } = payload || {};
  const password = payload?.password || payload?.pdfPassword || '';
  try {
    const mupdf = await getMuPDF();
    destroyQuietly(openSource(mupdf, filePath, password));
    const source = readPdfFile(filePath);
    const [chosen] = chooseSignatures(verifyBytes(mupdf, source, password), { fieldName, signatureIndex });
    if (!chosen.signatureValid) throw new SignError('NOT_INTACT', `Versi yang ditandatangani tidak diambil karena keasliannya tidak bisa dipastikan. ${chosen.statusText}`);
    const saved = saveResult(outputPath, core.siblingPath(filePath, `_versi_ttd_${chosen.index}`, '.pdf'), source.subarray(0, chosen.signedRevisionSize));
    return { ok: true, ...saved, signerName: chosen.certSubjectCN, signedAt: chosen.signedAt };
  } catch (err) {
    return friendlyFailure(err, 'Versi yang ditandatangani gagal diambil karena isi PDF ini tidak bisa diproses.');
  }
}

module.exports = {
  generateSelfSignedP12,
  inspectCertificate,
  listWindowsCertificates,
  inspectIssuerFile,
  importIssuers,
  listIssuers,
  removeIssuer,
  signPdfWithCertificate,
  previewSeal,
  verifyDigitalSignatures,
  addSignatureField,
  listSignatureFields,
  removeSignature,
  extractSignedRevision,
  // Blok penyusun untuk pengujian (membuat CA, server stempel waktu, dan tanda tangan format lain).
  _internal: { der, readAsn1, OID, DIGEST_OID, attribute, buildCms, localSigner, loadIdentity, issueCertificate, buildPkcs12, useNationalSource, writeSignedRevision, newSignatureDictionary, newSignatureField, markSignaturesExist, generateKeyPair, windowsSigner, DAY_MS },
};
