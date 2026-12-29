// Kepercayaan pada penerbit di bawah PSrE Induk Indonesia, dan penerbit yang diimpor pengguna.
//
// Uji pertama mengunci sidik jari yang ikut dirilis. Uji lainnya memakai induk, penerbit, dan penanda tangan buatan sendiri yang
// menggantikan daftar itu. Penyimpanan sertifikat Windows ditiru, jadi komputer yang menjalankan uji ini tidak dibaca atau diubah.
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

// Dipasang sebelum mesinnya dimuat: jawaban PowerShell saat membaca penyimpanan sertifikat Windows.
let windowsStore = '';
let windowsAnswer = null; // (skrip) => [galat, keluaran]; null = isi windowsStore
childProcess.execFile = (_exe, args, _options, done) => {
  setImmediate(done, ...(windowsAnswer?.(args.at(-1)) || [null, windowsStore]));
  return { stdin: new PassThrough() };
};
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-digital-sign-engine');
const shipped = require('../src/main/psre-indonesia');
const { setReportSink } = require('../src/main/error-report');

const { issueCertificate, buildPkcs12, buildCms, localSigner, loadIdentity, useNationalSource, readAsn1, der, OID, DAY_MS } = engine._internal;

/** SHA-256 seluruh sertifikat yang ikut dirilis. Mengubah daftar ini berarti sidik jarinya sudah dicocokkan lagi dengan sumber resminya. */
const PINNED = {
  root: 'b5f36672fd7cfd401e01ef640b2fe61f816f32f447b280b76f536244cf42fcdf',
  issuers: [
    ['Privy', 'e0cc332df3fef19eab3426d0413ac5c4599f9b10bb31de866dc384e9c8f59ef8'],
    ['Privy', '2f40c9d594d365220fae03d76d0bf95c18f42770bb8d4e94ae4904daf9591698'],
    ['VIDA', '13de120d6c663906146fd945619b0f79ae666b5b9cf83ada356532a7cb5276cc'],
    ['Tilaka', '01c2779040ff3c711de7e987dd6cb4a094b05239df61e70a1428ab55664a5763'],
    ['Digital Tandatangan Asli', 'bd29fae6597963f426ad901ba4a4907b943314c847e22e653701e5e351601225'],
    ['Peruri', '3ec5a62d2002431135104106d999f8049a45e3606690717d6d2bdc36f22da196'],
    ['BSrE (BSSN)', '4a3ab062c4d24f60417fa28f6543ac7151c9f1fde5817bbe67f49c55ce5ffed5'],
    ['eSign (PT Solusi Identitas Global Net)', '61082a177a5156c25ff3fa2dd1c4f1983de835aa7044517aa5efb8b73ca98f46'],
    ['Vinotek (PT Vipas Inovasi Teknologi)', '5d6629b17142465ae1bde03ebb7c479011716664df3d0d39ce9f9e6580ef3718'],
    ['Digisign', '854877318c0e16820362458a678697b1e76f7960898335190accc39a12f81b04'],
    ['Digisign', 'f560dcae3899058bc37937f096ce572508cd669f839a74877a4f67a0f43cfccd'],
    ['Digisign', 'aa35d21e5c8c2a44e6b8a2924affb02e5fd321a583c6fbea99eecafe777ca82d'],
    ['idtrust.id (PT Grahadi Digital Technology)', '3d9c9ead942258a6ab6f9cb95d0018a2b49f9caba205992358a1195cfbba0376'],
    ['idtrust.id (PT Grahadi Digital Technology)', 'ec336abfae82e36a3a8f1abeb1272362a4647a09f5b78b94539157b0c3ca2209'],
    ['IDAS (PT Indonesia Digital Security)', '979657b2a8ff6ff8f305c7bab4d3bbe9a24fc7abf2ba2024053b68eb6648da63'],
  ],
};

async function runTests() {
  process.exitCode = 1; // Node keluar diam-diam bila ada janji yang tidak pernah selesai; itu juga kegagalan
  const mupdf = await core.getMuPDF();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-psre-test-'));
  const p = (name) => path.join(tmp, name);
  process.env.PDFPRO_ISSUERS_DIR = p('penerbit');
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
    } finally {
      useNationalSource(null);
    }
  }
  const ok = (result) => {
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 600));
    return result;
  };
  const refused = (result, code) => {
    assert.deepEqual([result.ok, result.code], [false, code], JSON.stringify(result));
    assert.ok(!/undefined|null|Error|ENOENT/.test(result.error), result.error);
    return result.error;
  };
  const save = (name, bytes) => {
    fs.writeFileSync(p(name), bytes);
    return p(name);
  };

  // ---- Sertifikat buatan sendiri ----
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const days = (n) => new Date(Date.now() + n * DAY_MS);
  const pemOf = (cert) => `-----BEGIN CERTIFICATE-----\n${cert.der.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`;
  /** Sertifikat baru beserta kuncinya. `by` = pasangan { cert, key } penerbitnya; tanpa itu ditandatangani sendiri. */
  function make(subject, { by = null, ca = false, from = -30, to = 365, eku = null } = {}) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const cert = issueCertificate({ subject, publicKey, signerKey: by ? by.key : privateKey, issuer: by?.cert, notBefore: days(from), notAfter: days(to), ca, extKeyUsage: eku });
    return { cert, key: privateKey };
  }
  const ROOT_NAME = { commonName: 'Induk Uji', organization: 'Kementerian Uji', country: 'ID' };
  const ISSUER_NAME = { commonName: 'Penerbit Uji G1', organization: 'Lembaga Uji', country: 'ID' };
  const root = make(ROOT_NAME, { ca: true, from: -3000, to: 3000 });
  const issuer = make(ISSUER_NAME, { by: root, ca: true, from: -1000, to: 1000 });
  const listed = ({ cert }, label = 'Penerbit Uji') => ({ label, pem: pemOf(cert), sha256: sha256(cert.der) });
  const source = ({ top = root, issuers = [listed(issuer)], withdrawn = [] } = {}) => ({ root: listed(top), issuers, withdrawn });

  let made = 0;
  /** PDF yang ditandatangani `who`; `carried` = sertifikat penerbit yang ikut dibawa di dokumennya. */
  async function signed(who, carried = [], extra = {}) {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) } }), 'BT /F1 16 Tf 60 700 Td (Nilai kontrak 100) Tj ET'));
    const filePath = save(`dokumen-${++made}.pdf`, doc.saveToBuffer('').asUint8Array());
    doc.destroy();
    const certPath = save(`identitas-${made}.p12`, buildPkcs12({ privateKey: who.key, certs: [who.cert, ...carried.map(({ cert }) => cert)], password: 'uji1234', friendlyName: 'uji' }));
    return { certPath, filePath: ok(await engine.signPdfWithCertificate({ filePath, certPath, certPassword: 'uji1234', outputPath: p(`dokumen-${made}-ttd.pdf`), visibleSeal: false, ...extra })).outputPath };
  }
  const check = async (filePath, extra = {}) => ok(await engine.verifyDigitalSignatures({ filePath, ...extra })).signatures[0];
  /** [kesimpulan tanda tangan, penilaian identitas, penerbit yang ditampilkan] */
  const verdict = async (...args) => {
    const s = await check(...args);
    return [s.status, s.trust.status, s.trust.psre];
  };

  console.log('\nMenjalankan pengujian penerbit Indonesia...\n');
  try {
    // ---- Daftar yang ikut dirilis ----
    await test('sertifikat yang ikut dirilis persis yang sudah dicocokkan dengan sumber resminya', () => {
      const top = new crypto.X509Certificate(shipped.root.pem);
      const print = (cert) => cert.fingerprint256.replace(/:/g, '').toLowerCase();
      assert.equal(print(top), PINNED.root);
      assert.equal(shipped.root.sha256, PINNED.root);
      assert.ok(top.ca && top.verify(top.publicKey));
      assert.deepEqual(shipped.issuers.map((i) => [i.label, print(new crypto.X509Certificate(i.pem))]), PINNED.issuers);
      for (const { name, pem, sha256: noted } of shipped.issuers) {
        const cert = new crypto.X509Certificate(pem);
        assert.equal(print(cert), noted, name);
        assert.ok(cert.ca && cert.issuer === top.subject && cert.verify(top.publicKey), `${name} tidak diterbitkan sertifikat induk`);
        assert.ok(cert.subject.includes(`CN=${name}`), `${name}: ${cert.subject}`);
        assert.ok(!shipped.withdrawn.some(({ serial }) => serial === cert.serialNumber.toLowerCase()), `${name} sudah dicabut`);
      }
    });

    await test('daftar yang dirilis benar-benar dimuat mesin, dan nama penerbit asli saja tidak cukup', async () => {
      const known = ok(await engine.inspectIssuerFile({ filePath: save('resmi.pem', [shipped.root, ...shipped.issuers].map((c) => c.pem).join('\n')) })).items;
      assert.equal(known.length, 16);
      assert.ok(known.every((c) => c.known), 'ada yang dibuang mesin');
      // Penipu bisa menulis "diterbitkan BSrE" di sertifikatnya, tetapi tidak bisa membuat tanda tangan BSrE.
      const pem = shipped.issuers.find((i) => i.label === 'BSrE (BSSN)').pem;
      const [, , , , , subject, spki] = readAsn1(Buffer.from(pem.replace(/-----.*-----|\s/g, ''), 'base64')).children[0].children;
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const fake = { key: privateKey, cert: issueCertificate({ subject: { commonName: 'Pejabat Palsu' }, publicKey, signerKey: privateKey, issuer: { subjectRaw: subject.raw, spki: spki.raw }, notBefore: days(-1), notAfter: days(365) }) };
      assert.deepEqual(await verdict((await signed(fake)).filePath), ['valid-untrusted', 'untrusted-issuer', '']);
    });

    // ---- Rantai ----
    const signer = make({ commonName: 'Sari Pejabat' }, { by: issuer });

    await test('rantai yang terbukti sampai ke sertifikat induk dipercaya, dan penerbitnya disebut', async () => {
      const { filePath } = await signed(signer, [issuer, root]);
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      useNationalSource(source());
      assert.deepEqual(await verdict(filePath), ['valid', 'trusted', 'Penerbit Uji']);
      assert.deepEqual((await check(filePath, { useSystemRoots: false })).trust.status, 'untrusted-issuer');
    });

    await test('penerbit yang tidak dibawa dokumennya dilengkapi dari daftar', async () => {
      const { filePath } = await signed(signer);
      useNationalSource(source({ issuers: [] }));
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      useNationalSource(source());
      assert.deepEqual(await verdict(filePath), ['valid', 'trusted', 'Penerbit Uji']);
      assert.deepEqual((await check(filePath)).chain.map((c) => c.subjectCN), ['Sari Pejabat', 'Penerbit Uji G1', 'Induk Uji']);
    });

    await test('penerbit di bawah induk yang belum ada di daftar disebut dengan nama di sertifikatnya', async () => {
      useNationalSource(source({ issuers: [] }));
      assert.deepEqual(await verdict((await signed(signer, [issuer])).filePath), ['valid', 'trusted', 'Penerbit Uji G1, Lembaga Uji']);
    });

    await test('penerbit yang sudah kedaluwarsa tidak dipercaya', async () => {
      const old = make(ISSUER_NAME, { by: root, ca: true, from: -900, to: -5 });
      const { filePath } = await signed(make({ commonName: 'Sari Pejabat' }, { by: old }), [old]);
      useNationalSource(source({ issuers: [listed(old)] }));
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'expired', '']);
    });

    await test('penerbit di daftar tidak pernah dipercaya dengan sendirinya bila bukan terbitan sertifikat induk', async () => {
      const other = make({ commonName: 'Induk Lain' }, { ca: true, from: -3000, to: 3000 });
      for (const stranger of [make(ISSUER_NAME, { ca: true, from: -1000, to: 1000 }), make(ISSUER_NAME, { by: other, ca: true, from: -1000, to: 1000 })]) {
        const { filePath } = await signed(make({ commonName: 'Sari Pejabat' }, { by: stranger }), [stranger]);
        useNationalSource(source({ issuers: [listed(stranger)] }));
        assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      }
      const { filePath } = await signed(signer, [issuer, root]);
      useNationalSource(source({ top: other }));
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
    });

    await test('sertifikat buatan sendiri dengan nama yang sama dengan induk dan penerbit asli tetap tidak dipercaya', async () => {
      const fakeRoot = make(ROOT_NAME, { ca: true, from: -3000, to: 3000 });
      const fakeIssuer = make(ISSUER_NAME, { by: fakeRoot, ca: true, from: -1000, to: 1000 });
      const fake = make({ commonName: 'Sari Pejabat' }, { by: fakeIssuer });
      assert.ok(fakeIssuer.cert.subjectRaw.equals(issuer.cert.subjectRaw), 'namanya harus sama persis');
      useNationalSource(source());
      for (const carried of [[], [fakeIssuer], [fakeIssuer, fakeRoot], [fakeIssuer, fakeRoot, issuer, root]]) {
        assert.deepEqual(await verdict((await signed(fake, carried)).filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      }
      assert.deepEqual(await verdict((await signed(make(ISSUER_NAME), [root])).filePath), ['valid-untrusted', 'self-signed', '']);
    });

    await test('pemilik sertifikat biasa tidak bisa bertindak sebagai penerbit', async () => {
      const { filePath } = await signed(make({ commonName: 'Direktur Palsu' }, { by: signer }), [signer]);
      useNationalSource(source());
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'invalid-chain', '']);
    });

    await test('sertifikat yang isinya tidak cocok dengan sidik jari di daftar dianggap tidak ada', async () => {
      const { filePath } = await signed(signer);
      useNationalSource(source({ issuers: [{ ...listed(issuer), sha256: sha256('lain') }] }));
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      useNationalSource({ ...source(), root: { ...listed(root), sha256: sha256('lain') } });
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
    });

    await test('penerbit yang sudah dicabut induknya tidak dipercaya, juga bila pengguna mengimpornya', async () => {
      const { filePath } = await signed(signer, [issuer]);
      useNationalSource(source({ withdrawn: [{ serial: issuer.cert.serial.toString('hex').toUpperCase(), since: '2025-02-13T05:54:42Z' }] }));
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'withdrawn-issuer', '']);
      assert.match((await check(filePath)).statusText, /"Penerbit Uji G1" sudah dicabut PSrE Induk Indonesia sejak 13 Februari 2025/);
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: [save('dicabut.crt', issuer.cert.der)] }), ['valid-untrusted', 'withdrawn-issuer', '']);
    });

    await test('nama penerbit tidak ditampilkan di tanda tangan yang tidak sah walaupun sertifikatnya asli', async () => {
      const { filePath } = await signed(signer, [issuer]);
      useNationalSource(source());
      const bytes = fs.readFileSync(filePath);
      const at = bytes.indexOf('kontrak 100');
      assert.ok(at > 0);
      bytes.write('900', at + 'kontrak '.length, 'latin1');
      const s = await check(save('diubah.pdf', bytes));
      assert.deepEqual([s.status, s.trust.trusted, s.trust.psre], ['invalid', true, '']);
    });

    // ---- Tempat lain yang menilai kepercayaan ----
    await test('sertifikat di file dan di penyimpanan Windows dinilai dengan daftar yang sama', async () => {
      const { certPath } = await signed(signer);
      windowsStore = `My ${signer.cert.der.toString('base64')}\r\n`;
      const judged = async (extra = {}) => {
        const file = ok(await engine.inspectCertificate({ certPath, password: 'uji1234', ...extra }));
        const { certificates } = ok(await engine.listWindowsCertificates(extra));
        return [file, ...certificates].map(({ trust }) => [trust.trusted, trust.psre]);
      };
      assert.deepEqual(await judged(), [[false, ''], [false, '']]);
      assert.deepEqual(await judged({ trustedCertPaths: [save('sendiri.crt', issuer.cert.der)] }), [[true, ''], [true, '']]);
      useNationalSource(source());
      assert.deepEqual(await judged(), [[true, 'Penerbit Uji'], [true, 'Penerbit Uji']]);
      windowsStore = '';
    });

    await test('sebab gagal memakai sertifikat Windows dan menyimpan hasilnya tercatat, tanpa nama file atau nama di sertifikatnya', async () => {
      const { filePath } = await signed(signer);
      const logged = [];
      const store = [null, `My ${signer.cert.der.toString('base64')}`];
      const sign = (outputPath) => engine.signPdfWithCertificate({ filePath, windowsCertificate: sha256(signer.cert.der), visibleSeal: false, outputPath });
      setReportSink((_source, entry) => logged.push(entry));
      try {
        // Kebijakan kantor sering melarang PowerShell; kunci di kartu pintar bisa ditolak Windows; drive tujuannya bisa sudah dicabut.
        windowsAnswer = () => [Object.assign(new Error('spawn EACCES'), { code: 'EACCES', syscall: 'spawn' }), ''];
        refused(await engine.listWindowsCertificates({}), 'WINDOWS_STORE');
        windowsAnswer = (script) => (/SignData/.test(script) ? [null, `X ${0x80090016 | 0}`] : store);
        refused(await sign(p('kartu.pdf')), 'WINDOWS_STORE');
        const { certPath } = await signed(signer);
        refused(await engine.signPdfWithCertificate({ filePath, certPath, certPassword: 'uji1234', visibleSeal: false, outputPath: path.join(filePath, 'hasil.pdf') }), 'WRITE_FAILED');
      } finally {
        windowsAnswer = null;
        setReportSink(null);
      }
      const causes = logged.flatMap((entry) => entry.split('\n').filter((line) => /^ *Sebab:/.test(line)));
      assert.equal(causes.length, 3, logged.join('\n'));
      [/spawn EACCES/, /kode 0x80090016/, /EEXIST|ENOTDIR|ENOENT/].forEach((expected, i) => assert.match(causes[i], expected));
      assert.doesNotMatch(logged.join('\n'), /dokumen-\d|Sari Pejabat|Penerbit Uji/);
    });

    await test('penyedia stempel waktu di bawah penerbit itu ikut dipercaya', async () => {
      const service = make({ commonName: 'Layanan Waktu Uji' }, { by: issuer, eku: ['1.3.6.1.5.5.7.3.8'] });
      const by = loadIdentity((await signedIdentity(service)), 'uji1234');
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          const query = readAsn1(Buffer.concat(chunks)).children;
          const now = new Date(Math.floor(Date.now() / 1000) * 1000);
          const time = Buffer.from(`${now.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`, 'latin1');
          const content = der.seq(der.int(1), der.oid('1.2.3.4'), query[1].raw, der.int(7), Buffer.concat([Buffer.from([0x18, time.length]), time]), query.find((n) => n.isUniversal(2) && n.body.length > 1).raw);
          const { assemble } = await buildCms({ identity: by, hash: 'sha256', contentDigest: crypto.createHash('sha256').update(content).digest(), signingTime: now, cades: false, sign: localSigner(by), contentType: OID.tstInfo, content });
          res.end(der.seq(der.seq(der.int(0)), assemble()));
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { filePath } = await signed(signer, [], { timestamp: { url: `http://127.0.0.1:${server.address().port}/` } });
        const stamp = async () => {
          const { timestamp } = await check(filePath);
          return [timestamp.valid, timestamp.authority, timestamp.trusted];
        };
        assert.deepEqual(await stamp(), [true, 'Layanan Waktu Uji', false]);
        useNationalSource(source());
        assert.deepEqual(await stamp(), [true, 'Layanan Waktu Uji', true]);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
    function signedIdentity({ cert, key }) {
      return save('waktu.p12', buildPkcs12({ privateKey: key, certs: [cert], password: 'uji1234', friendlyName: 'waktu' }));
    }

    // ---- Penerbit yang diimpor pengguna ----
    const office = make({ commonName: 'CA Kantor', organization: 'PT Kantor' }, { ca: true, from: -1000, to: 1000 });
    const staff = make({ commonName: 'Tono Pegawai' }, { by: office });
    const p7b = (...list) => der.seq(der.oid(OID.signedData), der.ctx(0, der.seq(der.int(1), der.setOf(), der.seq(der.oid(OID.data)), der.ctx(0, ...list.map(({ cert }) => cert.der)), der.setOf())));
    const printOf = ({ cert }) => sha256(cert.der).toUpperCase().match(/../g).join(':');
    const paths = async () => ok(await engine.listIssuers()).items.map((i) => i.filePath);

    await test('penerbit dibaca dari .cer, .crt, .pem, dan .p7b; sertifikat pribadi di dalamnya dilewati', async () => {
      const files = {
        'der.cer': office.cert.der,
        'teks.crt': pemOf(office.cert),
        'rantai.pem': `Penerbit kantor\n${pemOf(staff.cert)}${pemOf(office.cert)}${pemOf(office.cert)}`,
        // Seperti hasil `openssl x509 -text`: keterangannya lebih dari 4 KB dan mendahului sertifikatnya.
        'keterangan.pem': `Certificate:\n${'            00:c3:5a:11:7e:90:4d:2f:88:61:0b:aa:37:5e:19:\n'.repeat(120)}${pemOf(office.cert)}`,
        'rantai.p7b': p7b(staff, office),
        'rantai-teks.p7b': `-----BEGIN PKCS7-----\n${p7b(staff, office).toString('base64')}\n-----END PKCS7-----\n`,
      };
      for (const [name, bytes] of Object.entries(files)) {
        const { items } = ok(await engine.inspectIssuerFile({ filePath: save(name, bytes) }));
        assert.deepEqual(items.map((i) => [i.subjectCN, i.organization, i.fingerprintSha256, i.known]), [['CA Kantor', 'PT Kantor', printOf(office), false]], name);
      }
      assert.match(refused(await engine.inspectIssuerFile({ filePath: save('pegawai.cer', staff.cert.der) }), 'NOT_ISSUER'), /milik "Tono Pegawai".*Percayai Sertifikat Ini/);
      assert.match(refused(await engine.inspectIssuerFile({ filePath: save('kosong.cer', 'bukan sertifikat') }), 'CERT_INVALID'), /kosong\.cer/);
      refused(await engine.inspectIssuerFile({ filePath: p('tidak-ada.cer') }), 'CERT_NOT_FOUND');
      assert.deepEqual(await paths(), [], 'tersimpan padahal baru dilihat');
    });

    await test('penerbit yang diimpor diingat tanpa file asalnya, terdaftar, dan bisa dihapus', async () => {
      const { filePath } = await signed(staff, [office]);
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: await paths() }), ['valid-untrusted', 'untrusted-issuer', '']);
      const original = save('kantor.p7b', p7b(office, issuer, staff));
      const saved = ok(await engine.importIssuers({ filePath: original, fingerprints: [printOf(office), printOf(staff)] }));
      assert.deepEqual(saved.items.map((i) => i.subjectCN), ['CA Kantor'], 'yang tidak disetujui atau bukan penerbit ikut tersimpan');
      fs.rmSync(original);
      const { items } = ok(await engine.listIssuers());
      assert.deepEqual(items.map((i) => [i.subjectCN, i.fingerprintSha256]), [['CA Kantor', printOf(office)]]);
      // Dipercaya karena pilihan pengguna, bukan karena terdaftar di PSrE Induk.
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: await paths() }), ['valid', 'trusted', '']);
      ok(await engine.removeIssuer({ fingerprint: items[0].fingerprintSha256 }));
      assert.deepEqual(await paths(), []);
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: await paths() }), ['valid-untrusted', 'untrusted-issuer', '']);
      ok(await engine.removeIssuer({ fingerprint: items[0].fingerprintSha256 }));
    });

    await test('impor menolak file yang isinya sudah berganti, dan salinan yang rusak tidak pernah dipakai', async () => {
      const file = save('ganti.crt', office.cert.der);
      const { items } = ok(await engine.inspectIssuerFile({ filePath: file }));
      fs.writeFileSync(file, make({ commonName: 'CA Penyusup' }, { ca: true }).cert.der);
      refused(await engine.importIssuers({ filePath: file, fingerprints: items.map((i) => i.fingerprintSha256) }), 'FILE_CHANGED');
      refused(await engine.importIssuers({ filePath: file }), 'FILE_CHANGED');
      assert.deepEqual(await paths(), []);
      ok(await engine.importIssuers({ filePath: save('ganti.crt', office.cert.der), fingerprints: [printOf(office)] }));
      const [copy] = await paths();
      fs.writeFileSync(copy, issuer.cert.der);
      assert.deepEqual(await paths(), []);
      for (const fingerprint of [undefined, '', '..\\..\\settings', printOf(office).slice(3)]) refused(await engine.removeIssuer({ fingerprint }), 'INVALID_INPUT');
      ok(await engine.removeIssuer({ fingerprint: printOf(office) }));
      assert.deepEqual(fs.readdirSync(process.env.PDFPRO_ISSUERS_DIR), []);
    });

    await test('satu salinan yang tidak bisa dibaca diberitahukan, dan penerbit lainnya tetap dipakai', async () => {
      const branch = make({ commonName: 'CA Cabang' }, { ca: true });
      for (const who of [office, branch]) ok(await engine.importIssuers({ filePath: save('dua.pem', pemOf(who.cert)), fingerprints: [printOf(who)] }));
      const blocked = path.join(process.env.PDFPRO_ISSUERS_DIR, `${sha256(branch.cert.der)}.cer`);
      fs.rmSync(blocked);
      fs.mkdirSync(blocked); // folder tidak bisa dibaca sebagai file, sama seperti file yang dikunci program lain
      const { items, warnings } = ok(await engine.listIssuers());
      assert.deepEqual(items.map((i) => i.subjectCN), ['CA Kantor']);
      assert.match(warnings.join(), /^1 penerbit yang pernah Anda impor sedang tidak bisa dibaca/);
      assert.deepEqual(await verdict((await signed(staff)).filePath, { trustedCertPaths: items.map((i) => i.filePath) }), ['valid', 'trusted', '']);
      fs.rmdirSync(blocked);
      ok(await engine.removeIssuer({ fingerprint: printOf(office) }));
      assert.deepEqual(await engine.listIssuers(), { ok: true, items: [] });
    });

    await test('penerbit resmi yang lebih baru dari daftarnya bisa diimpor dan tetap disebut terdaftar', async () => {
      const next = make({ commonName: 'Penerbit Uji G2', organization: 'Lembaga Uji' }, { by: root, ca: true });
      const { filePath } = await signed(make({ commonName: 'Sari Pejabat' }, { by: next }));
      useNationalSource(source());
      assert.deepEqual(await verdict(filePath), ['valid-untrusted', 'untrusted-issuer', '']);
      const file = save('baru.p7b', p7b(next, issuer, root));
      assert.deepEqual(ok(await engine.inspectIssuerFile({ filePath: file })).items.map((i) => i.known), [false, true, true]);
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: [file] }), ['valid', 'trusted', 'Penerbit Uji G2, Lembaga Uji']);
    });

    await test('masa berlaku penerbit yang diimpor tetap diperiksa', async () => {
      const old = make({ commonName: 'CA Cabang' }, { by: office, ca: true, from: -900, to: -5 });
      const { filePath } = await signed(make({ commonName: 'Tono Pegawai' }, { by: old }));
      assert.deepEqual(await verdict(filePath, { trustedCertPaths: [save('cabang.crt', old.cert.der)] }), ['valid-untrusted', 'expired', '']);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian penerbit Indonesia lolos.\n`);
  process.exitCode = passed === total ? 0 : 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
