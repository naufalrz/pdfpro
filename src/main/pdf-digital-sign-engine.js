const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const forge = require('node-forge');

let mupdfPromise = null;

async function getMuPDF() {
  if (!mupdfPromise) {
    mupdfPromise = import('mupdf').then((mod) => {
      const lib = mod.default || mod;
      if (typeof lib.setLog === 'function') {
        lib.setLog({ error() {}, warning() {} });
      }
      return lib;
    });
  }
  return mupdfPromise;
}

function destroyQuietly(...objs) {
  for (const obj of objs) {
    if (obj && typeof obj.destroy === 'function') {
      try {
        obj.destroy();
      } catch {
        // ignore
      }
    }
  }
}

function escapePdfLiteral(str) {
  return String(str || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, '?');
}

function formatPdfDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offMin = -date.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const absOff = Math.abs(offMin);
  return `D:${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${sign}${pad(Math.floor(absOff / 60))}'${pad(absOff % 60)}'`;
}

function getAttr(attrs, shortName) {
  const found = (attrs || []).find((a) => a.shortName === shortName || a.name === shortName);
  return found ? String(found.value || '') : '';
}

function loadPkcs12(certPath, password = '') {
  if (!certPath || !fs.existsSync(certPath)) {
    throw new Error('File sertifikat (.pfx / .p12) tidak ditemukan.');
  }
  const raw = fs.readFileSync(certPath);
  const asn1 = forge.asn1.fromDer(raw.toString('binary'), false);
  let p12;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, String(password || ''));
  } catch {
    throw new Error('Password sertifikat salah atau format .pfx/.p12 tidak valid.');
  }

  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  const plainKeyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
  const allKeys = [...keyBags, ...plainKeyBags].filter((b) => b && b.key);
  if (allKeys.length === 0) {
    throw new Error('Kunci privat (private key) tidak ditemukan di dalam sertifikat.');
  }

  const certBags = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || []).filter((b) => b && b.cert);
  if (certBags.length === 0) {
    throw new Error('Sertifikat X.509 tidak ditemukan di dalam file .pfx/.p12.');
  }

  const privateKey = allKeys[0].key;
  // Match leaf cert to private key modulus if multiple certs in chain
  let leafCert = certBags[0].cert;
  if (privateKey.n) {
    const matched = certBags.find((b) => b.cert?.publicKey?.n && b.cert.publicKey.n.equals(privateKey.n));
    if (matched) leafCert = matched.cert;
  }

  const chain = [leafCert, ...certBags.map((b) => b.cert).filter((c) => c !== leafCert)];
  const certDer = forge.asn1.toDer(forge.pki.certificateToAsn1(leafCert)).getBytes();
  const fingerprintSha256 = crypto
    .createHash('sha256')
    .update(Buffer.from(certDer, 'binary'))
    .digest('hex')
    .toUpperCase()
    .match(/.{2}/g)
    .join(':');

  const now = new Date();
  const info = {
    subjectCN: getAttr(leafCert.subject.attributes, 'CN') || '(Tanpa Nama)',
    organization: getAttr(leafCert.subject.attributes, 'O'),
    organizationalUnit: getAttr(leafCert.subject.attributes, 'OU'),
    country: getAttr(leafCert.subject.attributes, 'C'),
    email: getAttr(leafCert.subject.attributes, 'E') || getAttr(leafCert.subject.attributes, 'emailAddress'),
    issuerCN: getAttr(leafCert.issuer.attributes, 'CN') || 'Self-Signed',
    serialNumber: leafCert.serialNumber,
    validFrom: leafCert.validity.notBefore.toISOString(),
    validTo: leafCert.validity.notAfter.toISOString(),
    isExpired: now > leafCert.validity.notAfter || now < leafCert.validity.notBefore,
    fingerprintSha256,
  };

  return { privateKey, leafCert, chain, info };
}

// ============================================================================
// 1. GENERATE SELF-SIGNED DIGITAL ID (.P12 / .PFX) — ALA ADOBE ACROBAT PRO
// ============================================================================
async function generateSelfSignedP12({
  commonName = 'Nama Penandatangan',
  organization = 'Perusahaan',
  organizationalUnit = '',
  country = 'ID',
  email = '',
  validityDays = 365 * 3,
  password = '',
  outputPath = null,
}) {
  if (!String(commonName || '').trim()) {
    return { ok: false, error: 'Masukkan Nama Lengkap (Common Name) untuk sertifikat.' };
  }
  if (!password || String(password).length < 4) {
    return { ok: false, error: 'Password sertifikat minimal 4 karakter.' };
  }
  if (!outputPath) {
    return { ok: false, error: 'Tentukan lokasi penyimpanan file sertifikat (.p12).' };
  }

  try {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = crypto.randomBytes(12).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 60000);
    cert.validity.notAfter = new Date(Date.now() + Math.max(30, Number(validityDays) || 1095) * 86400000);

    const attrs = [{ name: 'commonName', value: String(commonName).trim() }];
    if (organization && String(organization).trim()) attrs.push({ name: 'organizationName', value: String(organization).trim() });
    if (organizationalUnit && String(organizationalUnit).trim()) attrs.push({ shortName: 'OU', value: String(organizationalUnit).trim() });
    if (country && String(country).trim()) attrs.push({ name: 'countryName', value: String(country).trim().slice(0, 2).toUpperCase() });
    if (email && String(email).trim()) attrs.push({ name: 'emailAddress', value: String(email).trim() });

    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, nonRepudiation: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], String(password), {
      algorithm: '3des',
      friendlyName: String(commonName).trim(),
    });
    const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
    const outBytes = Buffer.from(p12Der, 'binary');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, outBytes);

    const parsed = loadPkcs12(outputPath, password);
    return {
      ok: true,
      outputPath,
      outputFileName: path.basename(outputPath),
      outputSize: outBytes.length,
      certInfo: parsed.info,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membuat sertifikat digital .p12.' };
  }
}

// ============================================================================
// 2. INSPECT EXISTING .PFX / .P12 CERTIFICATE
// ============================================================================
async function inspectCertificate({ certPath, password = '' }) {
  try {
    const parsed = loadPkcs12(certPath, password);
    return { ok: true, certInfo: parsed.info };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membaca sertifikat.' };
  }
}

// ============================================================================
// 3. SIGN PDF WITH CRYPTOGRAPHIC PKCS#7 DETACHED SIGNATURE + OPTIONAL VISIBLE SEAL
// ============================================================================
async function signPdfWithCertificate({
  filePath,
  pdfPassword = '',
  certPath,
  certPassword = '',
  reason = 'Dokumen disetujui secara resmi',
  location = 'Indonesia',
  contactInfo = '',
  visibleSeal = { enabled: true, pageIndex: 0, xNorm: 0.56, yNorm: 0.78, wNorm: 0.36, hNorm: 0.1 },
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    const { privateKey, leafCert, chain, info } = loadPkcs12(certPath, certPassword);
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'File PDF tidak ditemukan.' };
    }

    const srcBytes = fs.readFileSync(filePath);
    const baseDoc = mupdf.Document.openDocument(srcBytes, 'application/pdf');
    if (!baseDoc || !baseDoc.isPDF()) {
      destroyQuietly(baseDoc);
      return { ok: false, error: 'File bukan dokumen PDF valid.' };
    }
    pdfDoc = baseDoc.asPDF();
    if (pdfDoc.needsPassword()) {
      if (!pdfPassword || pdfDoc.authenticatePassword(pdfPassword) === 0) {
        return { ok: false, error: 'Dokumen PDF terkunci password. Masukkan password buka PDF.' };
      }
    }

    const totalPages = pdfDoc.countPages();
    const sealPageIdx = Math.max(0, Math.min(Number(visibleSeal?.pageIndex) || 0, totalPages - 1));
    const signDate = new Date();
    const signDateDisplay = signDate.toLocaleString('id-ID', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    // Optional visible digital signature seal box rendered cleanly onto target page
    let widgetRectPdf = [0, 0, 0, 0];
    if (visibleSeal?.enabled) {
      const pageObj = pdfDoc.findPage(sealPageIdx);
      let box = pageObj.getInheritable('CropBox');
      if (!box || box.isNull()) box = pageObj.getInheritable('MediaBox');
      const rb = box && !box.isNull() ? (box.isIndirect() ? box.resolve() : box) : null;
      const [x0, y0, x1, y1] =
        rb && rb.isArray() && rb.length >= 4
          ? [rb.get(0).asNumber(), rb.get(1).asNumber(), rb.get(2).asNumber(), rb.get(3).asNumber()]
          : [0, 0, 595, 842];
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);

      const sw = Math.max(150, (Number(visibleSeal.wNorm) || 0.36) * pw);
      const sh = Math.max(58, (Number(visibleSeal.hNorm) || 0.095) * ph);
      const sx = x0 + Math.max(0, Math.min(pw - sw, (Number(visibleSeal.xNorm) || 0.56) * pw));
      const sy = y1 - Math.max(sh, Math.min(ph, (Number(visibleSeal.yNorm) || 0.8) * ph + sh));
      widgetRectPdf = [+sx.toFixed(2), +sy.toFixed(2), +(sx + sw).toFixed(2), +(sy + sh).toFixed(2)];

      const fBold = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
      const fReg = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica'));
      let res = pageObj.get('Resources');
      if (!res || res.isNull()) {
        res = pdfDoc.newDictionary();
        pageObj.put('Resources', res);
      } else if (res.isIndirect()) {
        res = res.resolve();
      }
      let fDict = res.get('Font');
      if (!fDict || fDict.isNull()) {
        fDict = pdfDoc.newDictionary();
        res.put('Font', fDict);
      } else if (fDict.isIndirect()) {
        const copy = pdfDoc.newDictionary();
        fDict.resolve().forEach((v, k) => copy.put(k, v));
        res.put('Font', copy);
        fDict = copy;
      }
      fDict.put('PDFDSigB', fBold);
      fDict.put('PDFDSigR', fReg);

      const sealLines = [
        `q 0.96 0.99 0.97 rg 0.04 0.52 0.36 RG 1.4 w ${sx.toFixed(2)} ${sy.toFixed(2)} ${sw.toFixed(2)} ${sh.toFixed(2)} re B`,
        `0.04 0.52 0.36 rg ${sx.toFixed(2)} ${(sy + sh - 16).toFixed(2)} ${sw.toFixed(2)} 16 re f`,
        `1 1 1 rg BT /PDFDSigB 8.5 Tf ${(sx + 7).toFixed(2)} ${(sy + sh - 11.5).toFixed(2)} Td (DITANDATANGANI SECARA DIGITAL) Tj ET`,
        `0.06 0.09 0.16 rg BT /PDFDSigB 10 Tf ${(sx + 7).toFixed(2)} ${(sy + sh - 29).toFixed(2)} Td (${escapePdfLiteral(info.subjectCN.slice(0, 34))}) Tj ET`,
        `0.28 0.33 0.41 rg BT /PDFDSigR 7.8 Tf ${(sx + 7).toFixed(2)} ${(sy + sh - 40).toFixed(2)} Td (${escapePdfLiteral((info.organization || reason || '').slice(0, 42))}) Tj ET`,
        `0.28 0.33 0.41 rg BT /PDFDSigR 7.5 Tf ${(sx + 7).toFixed(2)} ${(sy + 7).toFixed(2)} Td (${escapePdfLiteral(`${location ? `${location} | ` : ''}${signDateDisplay}`)}) Tj ET Q`,
      ].join('\n');

      const existing = pageObj.get('Contents');
      const arr = pdfDoc.newArray();
      arr.push(pdfDoc.addStream('q\n', {}));
      if (existing && !existing.isNull()) {
        if (existing.isArray()) {
          for (let i = 0; i < existing.length; i++) arr.push(existing.get(i));
        } else {
          arr.push(existing);
        }
      }
      arr.push(pdfDoc.addStream(`\nQ\nq\n${sealLines}\nQ\n`, {}));
      pageObj.put('Contents', arr);
    }

    // Create a clean AcroForm Signature Field & Placeholder Signature Dictionary directly via MuPDF
    const SIG_HEX_LEN = 16384; // 8192 bytes DER capacity (plenty for 2048-bit RSA + full chain)
    const sigDict = pdfDoc.newDictionary();
    sigDict.put('Type', pdfDoc.newName('Sig'));
    sigDict.put('Filter', pdfDoc.newName('Adobe.PPKLite'));
    sigDict.put('SubFilter', pdfDoc.newName('adbe.pkcs7.detached'));
    sigDict.put('Name', pdfDoc.newString(info.subjectCN));
    if (reason) sigDict.put('Reason', pdfDoc.newString(String(reason)));
    if (location) sigDict.put('Location', pdfDoc.newString(String(location)));
    if (contactInfo || info.email) sigDict.put('ContactInfo', pdfDoc.newString(String(contactInfo || info.email)));
    sigDict.put('M', pdfDoc.newString(formatPdfDate(signDate)));
    const brPlaceholder = pdfDoc.newArray();
    [0, 1111111111, 1111111112, 1111111113].forEach((n) => brPlaceholder.push(n));
    sigDict.put('ByteRange', brPlaceholder);
    // Unique sentinel marker filled with hex bytes (will be replaced in exact byte buffer)
    sigDict.put('Contents', pdfDoc.newString('__PDFPRO_SIG_MARKER__'));
    const sigRef = pdfDoc.addObject(sigDict);

    const pageObj = pdfDoc.findPage(sealPageIdx);
    const widgetDict = pdfDoc.newDictionary();
    widgetDict.put('Type', pdfDoc.newName('Annot'));
    widgetDict.put('Subtype', pdfDoc.newName('Widget'));
    widgetDict.put('FT', pdfDoc.newName('Sig'));
    widgetDict.put('T', pdfDoc.newString(`Signature_${Date.now()}`));
    widgetDict.put('F', 132); // Print + Locked
    widgetDict.put('P', pageObj);
    widgetDict.put('V', sigRef);
    const wRect = pdfDoc.newArray();
    widgetRectPdf.forEach((n) => wRect.push(n));
    widgetDict.put('Rect', wRect);
    const widgetRef = pdfDoc.addObject(widgetDict);

    let annots = pageObj.get('Annots');
    if (!annots || annots.isNull()) {
      annots = pdfDoc.newArray();
      pageObj.put('Annots', annots);
    } else if (annots.isIndirect()) {
      annots = annots.resolve();
    }
    annots.push(widgetRef);

    const root = pdfDoc.getTrailer().get('Root').resolve();
    let acroForm = root.get('AcroForm');
    if (!acroForm || acroForm.isNull()) {
      acroForm = pdfDoc.newDictionary();
      acroForm.put('Fields', pdfDoc.newArray());
      root.put('AcroForm', pdfDoc.addObject(acroForm));
    } else {
      acroForm = acroForm.resolve();
    }
    acroForm.put('SigFlags', 3); // SignaturesExist | AppendOnly
    let fields = acroForm.get('Fields');
    if (!fields || fields.isNull()) {
      fields = pdfDoc.newArray();
      acroForm.put('Fields', fields);
    } else if (fields.isIndirect()) {
      fields = fields.resolve();
    }
    fields.push(widgetRef);

    // Save clean classic xref (no object streams) so ByteRange & Contents are plain bytes at exact offsets!
    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    let pdfBuf = Buffer.from(savedBuf.asUint8Array());

    // Replace literal (__PDFPRO_SIG_MARKER__) with fixed-width hex <0000...0000> and update xref offsets cleanly!
    const markerBuf = Buffer.from('(__PDFPRO_SIG_MARKER__)', 'latin1');
    const markerPos = pdfBuf.indexOf(markerBuf);
    if (markerPos === -1) {
      throw new Error('Gagal menyiapkan slot tanda tangan kriptografi PDF.');
    }

    const hexPlaceholder = Buffer.from(`<${'0'.repeat(SIG_HEX_LEN)}>`, 'latin1');
    const brSentinel = Buffer.from('[0 1111111111 1111111112 1111111113]', 'latin1');
    const brSlotLen = 46; // plenty of space for [0 NNNNNNNN NNNNNNNN NNNNNNNN]

    // Rebuild pdfBuf with fixed-width ByteRange & fixed-width Contents, adjusting downstream xref offsets!
    const brPosOrig = pdfBuf.indexOf(brSentinel);
    if (brPosOrig === -1) {
      throw new Error('Gagal menyiapkan slot ByteRange PDF.');
    }

    const deltaBr = brSlotLen - brSentinel.length;
    const deltaCont = hexPlaceholder.length - markerBuf.length;

    // Replace both slots in order (determine which comes first)
    const edits = [
      { pos: brPosOrig, oldLen: brSentinel.length, replacement: Buffer.from('[0 0 0 0]'.padEnd(brSlotLen, ' '), 'latin1') },
      { pos: markerPos, oldLen: markerBuf.length, replacement: hexPlaceholder },
    ].sort((a, b) => a.pos - b.pos);

    const chunks = [];
    let cursor = 0;
    const shiftPoints = [];
    let cumulativeShift = 0;
    for (const e of edits) {
      chunks.push(pdfBuf.subarray(cursor, e.pos));
      chunks.push(e.replacement);
      cursor = e.pos + e.oldLen;
      const d = e.replacement.length - e.oldLen;
      cumulativeShift += d;
      shiftPoints.push({ afterOrigOffset: cursor, totalDelta: cumulativeShift });
    }
    chunks.push(pdfBuf.subarray(cursor));
    pdfBuf = Buffer.concat(chunks);

    // Fix classic xref table byte offsets & startxref after shifting!
    const pdfLatin = pdfBuf.toString('latin1');
    const startXrefMatch = pdfLatin.match(/startxref[\r\n]+(\d+)[\r\n]+%%EOF\s*$/);
    if (startXrefMatch) {
      const origXrefOff = parseInt(startXrefMatch[1], 10);
      const calcShift = (off) => {
        let s = 0;
        for (const sp of shiftPoints) {
          if (off >= sp.afterOrigOffset) s = sp.totalDelta;
        }
        return s;
      };
      const newXrefOff = origXrefOff + calcShift(origXrefOff);
      const xrefStart = pdfBuf.indexOf(Buffer.from('xref', 'latin1'), Math.max(0, newXrefOff - 4));
      const trailerStart = pdfBuf.indexOf(Buffer.from('trailer', 'latin1'), xrefStart);
      if (xrefStart !== -1 && trailerStart !== -1) {
        const xrefSection = pdfBuf.subarray(xrefStart, trailerStart).toString('latin1');
        const fixedXref = xrefSection.replace(/^(\d{10})( \d{5} [nf])/gm, (_m, offStr, rest) => {
          const origOff = parseInt(offStr, 10);
          if (origOff === 0) return `${offStr}${rest}`;
          const adj = origOff + calcShift(origOff);
          return `${String(adj).padStart(10, '0')}${rest}`;
        });
        const tailPrefix = pdfBuf.subarray(0, xrefStart);
        const trailerPart = pdfBuf.subarray(trailerStart).toString('latin1');
        const fixedTrailer = trailerPart.replace(
          /startxref[\r\n]+\d+([\r\n]+%%EOF\s*)$/,
          `startxref\n${newXrefOff}$1`
        );
        pdfBuf = Buffer.concat([tailPrefix, Buffer.from(fixedXref, 'latin1'), Buffer.from(fixedTrailer, 'latin1')]);
      }
    }

    // Locate exact `<0000...>` Contents placeholder & `[0 0 0 0]...` ByteRange slot in final pdfBuf
    const contentsStart = pdfBuf.indexOf(hexPlaceholder);
    const contentsEnd = contentsStart + hexPlaceholder.length; // byte right AFTER '>'
    const brSlotBuf = Buffer.from('[0 0 0 0]'.padEnd(brSlotLen, ' '), 'latin1');
    const brPos = pdfBuf.indexOf(brSlotBuf);
    if (contentsStart === -1 || brPos === -1) {
      throw new Error('Gagal memverifikasi offset ByteRange tanda tangan.');
    }

    const brValues = [0, contentsStart, contentsEnd, pdfBuf.length - contentsEnd];
    const brRealStr = `[${brValues.join(' ')}]`.padEnd(brSlotLen, ' ');
    if (brRealStr.length !== brSlotLen) {
      throw new Error('Ukuran ByteRange melebihi batas buffer.');
    }
    pdfBuf.write(brRealStr, brPos, brSlotLen, 'latin1');

    // Compute real PKCS#7 / CMS Detached Signature over exact ByteRange bytes!
    const bytesToSign = Buffer.concat([pdfBuf.subarray(0, contentsStart), pdfBuf.subarray(contentsEnd)]);
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(bytesToSign.toString('binary'));
    for (const c of chain) {
      p7.addCertificate(c);
    }
    p7.addSigner({
      key: privateKey,
      certificate: leafCert,
      digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
        { type: forge.pki.oids.messageDigest },
        { type: forge.pki.oids.signingTime, value: signDate },
      ],
    });
    p7.sign({ detached: true });

    const sigDerBytes = forge.asn1.toDer(p7.toAsn1()).getBytes();
    const sigHex = Buffer.from(sigDerBytes, 'binary').toString('hex').toUpperCase();
    if (sigHex.length > SIG_HEX_LEN) {
      throw new Error('Ukuran tanda tangan sertifikat melebihi slot buffer.');
    }
    const paddedHex = `<${sigHex.padEnd(SIG_HEX_LEN, '0')}>`;
    pdfBuf.write(paddedHex, contentsStart, paddedHex.length, 'latin1');

    const finalPath =
      outputPath ||
      path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}_digitally_signed.pdf`);
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.writeFileSync(finalPath, pdfBuf);

    // Self-verify right away to guarantee 100% cryptographic integrity!
    const verification = await verifyDigitalSignatures({ filePath: finalPath });

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: pdfBuf.length,
      certInfo: info,
      verification,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menandatangani PDF dengan sertifikat digital.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 4. VERIFY DIGITAL SIGNATURES IN ANY PDF (CRYPTOGRAPHIC INTEGRITY CHECK)
// ============================================================================
async function verifyDigitalSignatures({ filePath }) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File PDF tidak ditemukan.' };
  }
  try {
    const buf = fs.readFileSync(filePath);
    const latin = buf.toString('latin1');
    const signatures = [];

    // Locate all /ByteRange [a b c d] dictionaries
    const brRegex = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
    let match;
    let sigIdx = 0;

    while ((match = brRegex.exec(latin)) !== null) {
      sigIdx++;
      const br = [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10), parseInt(match[4], 10)];
      const coversWholeDocument = br[0] === 0 && br[2] + br[3] === buf.length;

      // Extract hex /Contents slice sitting strictly between br[1] and br[2]
      const contentsSlice = buf.subarray(br[1], br[2]).toString('latin1').trim();
      const hexClean = contentsSlice.replace(/^</, '').replace(/>$/, '').replace(/\s+/g, '');

      // Extract surrounding dictionary metadata (Name, Reason, Location, M)
      const dictWindow = latin.slice(Math.max(0, match.index - 600), Math.min(latin.length, match.index + 600));
      const extractStr = (key) => {
        const r = new RegExp(`\\/${key}\\s*\\(([^)]*)\\)`);
        const m = dictWindow.match(r);
        return m ? m[1] : '';
      };

      const sigReport = {
        index: sigIdx,
        name: extractStr('Name'),
        reason: extractStr('Reason'),
        location: extractStr('Location'),
        signDate: extractStr('M'),
        coversWholeDocument,
        intact: false,
        certSubjectCN: '',
        certOrganization: '',
        certIssuerCN: '',
        validFrom: '',
        validTo: '',
        error: null,
      };

      try {
        // Slice exact ASN.1 DER outer SEQUENCE TLV length to strip trailing 0x00 PDF /Contents padding
        const derFull = Buffer.from(hexClean, 'hex');
        let derClean = derFull;
        if (derFull.length >= 4 && derFull[0] === 0x30) {
          let headerLen = 2;
          let contentLen = derFull[1];
          if (contentLen & 0x80) {
            const lenBytes = contentLen & 0x7f;
            contentLen = 0;
            for (let k = 0; k < lenBytes; k++) {
              contentLen = (contentLen << 8) | derFull[2 + k];
            }
            headerLen = 2 + lenBytes;
          }
          if (headerLen + contentLen <= derFull.length && contentLen > 0) {
            derClean = derFull.subarray(0, headerLen + contentLen);
          }
        }
        const asn1 = forge.asn1.fromDer(derClean.toString('binary'), false);
        const p7 = forge.pkcs7.messageFromAsn1(asn1);

        const cert = p7.certificates?.[0];
        if (cert) {
          sigReport.certSubjectCN = getAttr(cert.subject.attributes, 'CN');
          sigReport.certOrganization = getAttr(cert.subject.attributes, 'O');
          sigReport.certIssuerCN = getAttr(cert.issuer.attributes, 'CN');
          sigReport.validFrom = cert.validity.notBefore.toISOString();
          sigReport.validTo = cert.validity.notAfter.toISOString();
        }

        // Recompute SHA-256 over the exact ByteRange bytes in the file
        const signedBytes = Buffer.concat([buf.subarray(br[0], br[0] + br[1]), buf.subarray(br[2], br[2] + br[3])]);
        const computedDigest = crypto.createHash('sha256').update(signedBytes).digest();

        // Extract messageDigest authenticated attribute & verify digest + RSA signature!
        const rawCapture = p7.rawCapture || {};
        const authAttrs = rawCapture.authenticatedAttributes || [];
        let embeddedDigestBuf = null;
        for (const attr of authAttrs) {
          const oid = forge.asn1.derToOid(attr.value?.[0]?.value || '');
          if (oid === forge.pki.oids.messageDigest) {
            const oct = attr.value?.[1]?.value?.[0]?.value;
            if (oct) embeddedDigestBuf = Buffer.from(oct, 'binary');
          }
        }

        const digestMatches = Boolean(embeddedDigestBuf && embeddedDigestBuf.equals(computedDigest));

        // Verify cryptographic RSA signature over SET OF authenticatedAttributes
        let cryptoSigValid = false;
        if (digestMatches && cert && rawCapture.signature && authAttrs.length > 0) {
          const setAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, authAttrs);
          const setDer = forge.asn1.toDer(setAsn1).getBytes();
          const md = forge.md.sha256.create();
          md.update(setDer);
          cryptoSigValid = cert.publicKey.verify(md.digest().getBytes(), rawCapture.signature);
        }

        sigReport.intact = Boolean(digestMatches && cryptoSigValid);
        if (!digestMatches) sigReport.error = 'Hash dokumen tidak cocok — file telah diubah setelah ditandatangani!';
        else if (!cryptoSigValid) sigReport.error = 'Verifikasi tanda tangan kriptografi RSA gagal.';
      } catch (parseErr) {
        sigReport.error = parseErr?.message || 'Format PKCS#7 tidak dapat diverifikasi.';
      }

      signatures.push(sigReport);
    }

    return {
      ok: true,
      hasSignatures: signatures.length > 0,
      allIntact: signatures.length > 0 && signatures.every((s) => s.intact),
      signatures,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal memverifikasi tanda tangan digital PDF.' };
  }
}

module.exports = {
  generateSelfSignedP12,
  inspectCertificate,
  signPdfWithCertificate,
  verifyDigitalSignatures,
};
