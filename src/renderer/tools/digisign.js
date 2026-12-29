// Tanda tangan digital: menandatangani dengan sertifikat, menyiapkan kolom untuk orang lain, dan memeriksa keasliannya.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { kit, showToast } = S;
  const { el, icon, iconButton, menu, dialog, prompt, confirm, debounce, baseName, clamp, formatDate } = S.ui;

  const REASONS = ['Saya menyetujui dokumen ini', 'Saya yang membuat dokumen ini', 'Saya sudah memeriksa dokumen ini', 'Mengetahui'];
  const CERT_FILES = [{ name: 'Sertifikat digital', extensions: ['p12', 'pfx'] }];
  const ISSUER_FILES = [{ name: 'Sertifikat penerbit', extensions: ['crt', 'cer', 'pem', 'p7b'] }];
  const DEFAULT_SEAL = { xNorm: 0.56, yNorm: 0.8, wNorm: 0.36, hNorm: 0.1 };
  const centred = (x, y, wNorm, hNorm) => ({ xNorm: clamp(x - wNorm / 2, 0, 1 - wNorm), yNorm: clamp(y - hNorm / 2, 0, 1 - hNorm), wNorm, hNorm });

  // ---------------------------------------------------------------------------
  // Sertifikat yang pernah dipakai dan yang dipercaya. Password-nya tidak pernah disimpan ke disk.
  // ---------------------------------------------------------------------------
  const passwords = new Map();
  const readList = async (key) => (await api.getSettings())[key] || [];
  const remember = async (certPath, { subjectCN, validTo }) => {
    const rest = (await readList('certificates')).filter((c) => c.path.toLowerCase() !== certPath.toLowerCase());
    await api.setSettings({ certificates: [{ path: certPath, name: subjectCN, validTo }, ...rest].slice(0, 8) });
  };
  const trustedPrints = async () => (await readList('trustedCertificates')).map((c) => c.fingerprint);
  async function setTrusted(info, on) {
    const rest = (await readList('trustedCertificates')).filter((c) => c.fingerprint !== info.fingerprintSha256);
    await api.setSettings({ trustedCertificates: on ? [...rest, { fingerprint: info.fingerprintSha256, name: info.subjectCN }] : rest });
  }
  /**
   * Yang dipercaya pengguna selain yang sudah dikenal aplikasi: penanda tangan tertentu, dan penerbit yang ia impor.
   * `problems` = penerbit yang sedang tidak bisa dibaca; tanpa keterangan itu, tanda tangannya terlihat seperti tidak pernah dipercaya.
   */
  const userTrust = async () => {
    const [trustedFingerprints, issuers] = await Promise.all([trustedPrints(), api.listIssuers()]);
    const trust = { trustedFingerprints, trustedCertPaths: issuers.ok ? issuers.items.map((i) => i.filePath) : [] };
    return { trust, problems: issuers.ok ? issuers.warnings || [] : [issuers.error] };
  };
  /** Penerbit di bawah PSrE Induk Indonesia, atau '' bila rantai sertifikatnya tidak terbukti sampai ke sana. */
  const registration = ({ psre }) => (psre ? `Terdaftar di PSrE Induk Indonesia: ${psre}` : '');
  /** Periksa tanda tangan dengan memperhitungkan yang sudah dipercaya pengguna. */
  S.verifySignatures = async ({ filePath, password }) => {
    const { trust, problems } = await userTrust();
    const res = await api.verifyDigitalSignatures({ filePath, password, ...trust });
    return problems.length ? { ...res, warnings: [...(res.warnings || []), ...problems] } : res;
  };

  /** Buka file .p12/.pfx, meminta password bila perlu. null = dibatalkan. */
  async function openCertificate(certPath) {
    const { trust } = await userTrust();
    let password = passwords.get(certPath) ?? '';
    let res = await api.inspectCertificate({ certPath, password, ...trust });
    if (res.code === 'CERT_PASSWORD_WRONG') {
      const typed = await prompt('Password sertifikat', {
        label: `Password untuk ${baseName(certPath)}`,
        type: 'password',
        ok: 'Buka',
        validate: async (value) => {
          res = await api.inspectCertificate({ certPath, password: value, ...trust });
          return res.ok ? '' : res.code === 'CERT_PASSWORD_WRONG' ? 'Password salah. Coba lagi.' : res.error;
        },
      });
      if (typed === null) return null;
      password = typed;
    }
    if (!res.ok) {
      showToast(res.error, 'error');
      return null;
    }
    passwords.set(certPath, password);
    await remember(certPath, res.certInfo);
    return { certPath, certPassword: password, info: res.certInfo, trust: res.trust, warnings: res.warnings || [] };
  }

  async function createCertificate() {
    const f = {
      name: kit.text({ label: 'Nama lengkap', value: S.reader.author, maxLength: 64 }),
      unit: kit.text({ label: 'Jabatan atau bagian', maxLength: 64 }),
      organization: kit.text({ label: 'Perusahaan atau instansi', maxLength: 64 }),
      email: kit.text({ label: 'Email', type: 'email', maxLength: 120 }),
      years: kit.number({ label: 'Berlaku selama', value: 3, min: 1, max: 30, unit: 'tahun' }),
      key: kit.select({ label: 'Jenis kunci', value: 'rsa2048', options: [['rsa2048', 'RSA 2048, paling cocok'], ['rsa3072', 'RSA 3072'], ['rsa4096', 'RSA 4096'], ['p256', 'ECDSA P-256'], ['p384', 'ECDSA P-384']] }),
      password: kit.password({ label: 'Password sertifikat', hint: 'Minimal 8 karakter. Tidak bisa dipulihkan bila lupa.' }),
      again: kit.password({ label: 'Ulangi password' }),
    };
    const error = el('div.field-error', { role: 'alert' });
    let made = null;
    await dialog({
      title: 'Buat Sertifikat Digital',
      width: 560,
      body: [
        el('p.dlg-text', {}, 'Sertifikat buatan sendiri membuktikan dokumen tidak diubah setelah ditandatangani. Orang lain perlu memercayainya dulu, karena identitas Anda belum dijamin penerbit resmi.'),
        kit.pair(f.name, f.unit),
        kit.pair(f.organization, f.email),
        kit.pair(f.years, f.key),
        kit.pair(f.password, f.again),
        error,
      ],
      actions: [
        { label: 'Batal', value: null },
        {
          label: 'Buat dan Simpan',
          primary: true,
          value: true,
          run: async () => {
            const name = f.name.value.trim();
            const problem = !name ? 'Isi nama lengkap.' : f.password.value.length < 8 ? 'Password minimal 8 karakter.' : f.password.value !== f.again.value ? 'Kedua password belum sama.' : '';
            error.textContent = problem;
            if (problem) return false;
            const outputPath = await api.pickSave({ title: 'Simpan Sertifikat', defaultName: `${name.replace(/[\\/:*?"<>|]/g, ' ')}.p12`, filters: CERT_FILES });
            if (!outputPath) return false;
            const res = await api.generateSelfSignedP12({ commonName: name, organization: f.organization.value, organizationalUnit: f.unit.value, email: f.email.value, validityDays: f.years.value * 365, keyType: f.key.value, password: f.password.value, outputPath });
            error.textContent = res.ok ? '' : res.error;
            if (!res.ok) return false;
            passwords.set(res.outputPath, f.password.value);
            made = res.outputPath;
            return true;
          },
        },
      ],
    });
    return made;
  }

  async function pickWindowsCertificate() {
    const res = await api.listWindowsCertificates((await userTrust()).trust);
    if (!res.ok || !res.certificates.length) {
      showToast(res.ok ? 'Tidak ada sertifikat pribadi di penyimpanan Windows komputer ini.' : res.error, res.ok ? 'info' : 'error');
      return null;
    }
    let entry = null;
    const rows = res.certificates.map((c) =>
      el(
        'button.dg-cert',
        { type: 'button', disabled: !c.usable, onclick: () => entry.close(c) },
        icon('shield', 18),
        el('span', {}, el('strong', {}, c.subjectCN), el('small', {}, `${c.issuerCN}, sampai ${formatDate(c.validTo, false)}`), c.usable ? null : el('small.bad', {}, c.warnings[0] || 'Tidak bisa dipakai menandatangani.'))
      )
    );
    const chosen = await dialog({ title: 'Sertifikat di Windows', width: 480, body: el('div.dg-certs', {}, rows), onOpen: (e) => (entry = e), actions: [{ label: 'Batal', value: null }] });
    return chosen && { windowsCertificate: chosen.fingerprintSha256, info: chosen, trust: chosen.trust, warnings: chosen.warnings || [] };
  }

  // ---------------------------------------------------------------------------
  // Kartu hasil pemeriksaan, dipakai juga oleh panel Tanda Tangan di pembaca
  // ---------------------------------------------------------------------------
  const LOOKS = { valid: ['good', 'check'], 'valid-untrusted': ['warn', 'shield'], 'valid-changed': ['warn', 'warning'], invalid: ['bad', 'close'], unverifiable: ['warn', 'warning'] };
  const lookOf = (s) => LOOKS[s.status] || LOOKS.unverifiable;
  S.signatureTone = (s) => lookOf(s)[0];
  S.signatureCard = (s, actions = []) => {
    const [tone, glyph] = lookOf(s);
    const stamp = s.timestamp && (s.timestamp.valid ? `${formatDate(s.timestamp.time)} oleh ${s.timestamp.authority || 'server waktu'}` : 'tidak berlaku');
    const facts = [
      ['Alasan', s.reason],
      ['Lokasi', s.location],
      ['Kontak', s.contactInfo],
      ['Instansi', s.certOrganization],
      ['Penerbit', s.certIssuerCN],
      ['Berlaku', s.validTo && `${formatDate(s.validFrom, false)} sampai ${formatDate(s.validTo, false)}`],
      ['Stempel waktu', stamp],
      ['Algoritme', [s.signatureAlgorithm, s.digestAlgorithm].filter(Boolean).join(', ')],
      ['Kolom', s.fieldName],
    ].filter(([, value]) => value);
    return el(
      `article.sgc.${tone}`,
      {},
      el('div.sgc-head', {}, icon(glyph, 18), el('div', {}, el('strong', {}, s.certSubjectCN || s.name || 'Penanda tangan tidak dikenal'), s.signedAt ? el('time', { dateTime: s.signedAt }, formatDate(s.signedAt)) : null)),
      el('p', {}, s.statusText),
      s.trust.psre ? el('p.sgc-by', {}, el('strong', {}, registration(s.trust)), el('small', {}, 'Ini menjelaskan siapa yang menerbitkan sertifikatnya, bukan jaminan bahwa isi dokumennya benar.')) : null,
      s.certificationText ? el('p', {}, s.certificationText) : null,
      el('details.sgc-more', {}, el('summary', {}, icon('right', 12), 'Rincian'), el('dl', {}, facts.map(([name, value]) => [el('dt', {}, name), el('dd', {}, value)])), s.notes?.length ? el('ul', {}, s.notes.map((n) => el('li', {}, n))) : null),
      actions.length ? el('div.sgc-actions', {}, actions) : null
    );
  };

  // ---------------------------------------------------------------------------
  // Menandatangani
  // ---------------------------------------------------------------------------
  const LAYOUTS = [['badge', 'Lencana'], ['classic', 'Dua kolom'], ['text', 'Teks'], ['image', 'Gambar']];

  const sealOptions = ({ seal: f }) => ({
    layout: f.layout.value,
    ...(f.art ? { imageDataUrl: f.art } : {}),
    ...Object.fromEntries(Object.entries(f.show).map(([key, box]) => [key, box.value])),
    accentColor: f.accent.value,
  });

  /** Isi kotak di layar adalah stempel yang digambar mesin, jadi sama dengan hasil tanda tangannya. */
  async function drawSeal(t, box, node) {
    const image = el('img.dg-art', { alt: '', draggable: false });
    const text = el('span.dg-wait', {}, t.cert ? '' : 'Stempel muncul setelah sertifikat dipilih');
    node.append(image, text);
    if (!t.cert || !t.doc) return;
    const page = t.viewer.pages[box.pageIndex];
    const request = { width: box.wNorm * page.width, height: box.hNorm * page.height, visibleSeal: sealOptions(t), certInfo: t.cert.info, reason: t.seal.reason.value.trim(), location: t.seal.location.value.trim() };
    const key = JSON.stringify(request);
    if (t.sealShown?.res.ok) image.src = t.sealShown.res.dataUrl;
    if (t.sealShown?.key === key) return;
    const turn = (t.sealTurn = (t.sealTurn || 0) + 1);
    const res = await api.previewSeal(request);
    if (turn !== t.sealTurn) return;
    t.sealShown = { key, res };
    if (res.ok) image.src = res.dataUrl;
    else image.removeAttribute('src');
    text.textContent = res.ok ? '' : res.error;
    t.setPreviewError(res.ok ? res.warnings?.[0] || '' : res.error);
  }

  function showCertificate(t) {
    const { cert } = t;
    const use = async (found) => {
      const next = await found;
      if (!next) return;
      t.cert = next;
      showCertificate(t);
      t.redrawSeal();
      t.sync();
    };
    const choose = async (event) => {
      const anchor = event.currentTarget;
      const recent = await readList('certificates');
      menu(anchor, [
        ...recent.map((c) => ({ label: `${c.name} (${baseName(c.path)})`, icon: 'shield', action: () => use(openCertificate(c.path)) })),
        ...(recent.length ? ['-'] : []),
        {
          label: 'Buka File .p12 atau .pfx',
          icon: 'folder',
          action: async () => {
            const [file] = await api.pickFiles({ title: 'Pilih Sertifikat', filters: CERT_FILES });
            if (file) use(openCertificate(file));
          },
        },
        { label: 'Ambil dari Penyimpanan Windows', icon: 'lock', action: () => use(pickWindowsCertificate()) },
        {
          label: 'Buat Sertifikat Baru',
          icon: 'plus',
          action: async () => {
            const file = await createCertificate();
            if (file) use(openCertificate(file));
          },
        },
      ]);
    };
    t.seal.certBox.replaceChildren(
      cert
        ? el(
            'div.dg-now',
            {},
            icon('shield', 20),
            el('span', {}, el('strong', {}, cert.info.subjectCN), el('small', {}, [cert.info.organization, `berlaku sampai ${formatDate(cert.info.validTo, false)}`].filter(Boolean).join(', ')), el('small', {}, registration(cert.trust) || (cert.trust.trusted ? 'Penerbitnya terpercaya' : cert.info.isSelfSigned ? 'Dibuat sendiri, belum dijamin penerbit resmi' : cert.trust.detail))),
            el('button.btn.btn-sm', { type: 'button', onclick: choose }, 'Ganti')
          )
        : el('button.btn', { type: 'button', onclick: choose }, icon('shield', 15), 'Pilih Sertifikat'),
      ...(cert?.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), w))
    );
  }

  /** Gambar pada stempel: tanda tangan tersimpan, file gambar, atau tanpa gambar. */
  async function drawArt(t) {
    const items = await S.signatures.list();
    const f = t.seal;
    if (f.artFrom === 'saved' && !items.some((i) => i.dataUrl === f.art)) Object.assign(f, { art: null, artFrom: null });
    const card = (dataUrl, from) => {
      const on = f.art === dataUrl;
      return el(`button.sg-card${on ? '.on' : ''}`, { type: 'button', 'aria-pressed': String(on), 'aria-label': 'Pakai gambar ini di stempel', onclick: () => setArt(t, on ? null : dataUrl, from) }, el('img', { src: dataUrl, alt: '', draggable: false }));
    };
    f.artBox.replaceChildren(...items.map((i) => card(i.dataUrl, 'saved')), ...(f.artFrom === 'file' ? [card(f.art, 'file')] : []));
    f.artBox.hidden = !f.artBox.children.length;
  }
  function setArt(t, dataUrl, from) {
    Object.assign(t.seal, { art: dataUrl, artFrom: dataUrl ? from : null });
    drawArt(t);
    t.sync();
  }

  const sign = {
    label: 'Tanda Tangani',
    icon: 'sign',
    runLabel: 'Tanda Tangani Dokumen',
    options(t) {
      const reasons = el('datalist', { id: 'dg-alasan' }, REASONS.map((r) => el('option', { value: r })));
      const f = (t.seal = {
        art: null,
        artFrom: null,
        certBox: el('div.tl-sec'),
        artBox: el('div.sg-saved', { hidden: true }),
        place: kit.select({ label: 'Tempat', options: [['new', 'Kotak baru di halaman'], ['none', 'Tidak tampil di halaman']] }),
        layout: kit.segments({ label: 'Bentuk', options: LAYOUTS }),
        accent: kit.color({ label: 'Warna', value: '#1d4ed8' }),
        show: { showName: kit.check('Nama', true), showDate: kit.check('Tanggal', true), showOrganization: kit.check('Instansi', true), showReason: kit.check('Alasan', true), showLocation: kit.check('Lokasi', true), showLabels: kit.check('Label baris', true) },
        reason: kit.text({ label: 'Alasan', maxLength: 160, placeholder: 'Boleh dikosongkan' }),
        location: kit.text({ label: 'Lokasi', maxLength: 80, placeholder: 'Misalnya Medan' }),
        contact: kit.text({ label: 'Kontak', maxLength: 120, hint: 'Tersimpan di data tanda tangan, tidak tercetak.' }),
        certify: kit.select({ label: 'Perubahan sesudah ditandatangani', options: [['0', 'Tidak dibatasi'], ['3', 'Hanya isi formulir, tanda tangan, komentar'], ['2', 'Hanya isi formulir dan tanda tangan'], ['1', 'Tidak boleh diubah sama sekali']] }),
        lock: kit.check('Kunci kolom formulir setelah ditandatangani'),
        format: kit.select({ label: 'Format', options: [['pkcs7', 'Acrobat (PKCS#7)'], ['pades', 'Eropa (PAdES)']] }),
        digest: kit.select({ label: 'Sidik jari', options: [['', 'Otomatis'], ['sha256', 'SHA-256'], ['sha384', 'SHA-384'], ['sha512', 'SHA-512']] }),
        tsa: kit.text({ label: 'Server stempel waktu', type: 'url', placeholder: 'https://', hint: 'Membuktikan kapan dokumen ditandatangani. Butuh internet; kosongkan bila tidak dipakai.' }),
      });
      f.reason.input.setAttribute('list', 'dg-alasan');
      const newArt = kit.button('Buat Tanda Tangan', 'plus', async () => {
        const made = await S.signatures.create();
        if (made) setArt(t, made.dataUrl, 'saved');
      });
      const fileArt = kit.button('Pilih Gambar', 'image', async () => {
        const [picked] = await api.pickFiles({ title: 'Pilih Gambar untuk Stempel', filters: kit.IMAGES });
        const file = picked && (await S.pictureFile(picked));
        const dataUrl = file && (await api.readImageDataUrl(file));
        if (dataUrl) setArt(t, dataUrl, 'file');
      });
      f.place.addEventListener('change', () => movePlace(t));
      showCertificate(t);
      drawArt(t);
      document.addEventListener('app:signatures', () => drawArt(t));
      f.look = el('div.tl-sec', {}, f.layout, f.artBox, el('div.tl-chips', {}, newArt, fileArt), f.accent, el('div.dg-show', {}, Object.values(f.show)));
      return [
        kit.section('Sertifikat', f.certBox),
        kit.section('Stempel', f.place, f.look),
        kit.section('Keterangan', f.reason, reasons, f.location),
        kit.more('Opsi lanjutan', f.certify, f.lock, f.contact, kit.pair(f.format, f.digest), f.tsa),
      ];
    },
    enter(t) {
      t.boxes.options.multi = false;
      movePlace(t, { quiet: true });
    },
    leave: (t) => keepSeal(t),
    sync(t) {
      const f = t.seal;
      const layout = f.layout.value;
      f.look.hidden = f.place.value === 'none';
      f.accent.hidden = layout !== 'badge';
      f.show.showName.parentElement.hidden = layout === 'image';
      f.certify.hidden = t.signedBefore > 0; // hanya penanda tangan pertama yang bisa membatasi perubahan
      t.redrawSeal();
    },
    problem(t) {
      const f = t.seal;
      const place = f.place.value;
      if (!t.cert) return 'Pilih sertifikat dulu.';
      if (t.cert.info.isExpired) return 'Sertifikat ini tidak berlaku hari ini. Pilih sertifikat lain.';
      if (place === 'new' && !t.boxes.boxes.length) return 'Klik di halaman untuk menaruh stempel.';
      if (place !== 'none' && f.layout.value === 'image' && !f.art) return 'Pilih gambar untuk stempel.';
      const tsa = f.tsa.value.trim();
      return tsa && !/^https?:\/\/\S+$/i.test(tsa) ? 'Alamat server stempel waktu harus diawali https://.' : '';
    },
    note: (t) => (t.signedBefore ? `Dokumen ini sudah punya ${t.signedBefore} tanda tangan. Semuanya tetap berlaku.` : `Ditandatangani sebagai ${t.cert.info.subjectCN}`),
    async run(t) {
      const { seal: f, cert } = t;
      const outputPath = await t.saveAs('_ttd');
      if (!outputPath) return null;
      const place = f.place.value;
      const [box] = t.boxes.boxes;
      const { pageIndex, xNorm, yNorm, wNorm, hNorm } = box || {};
      return t.job('signPdfWithCertificate', {
        ...t.source,
        ...(cert.windowsCertificate ? { windowsCertificate: cert.windowsCertificate } : { certPath: cert.certPath, certPassword: cert.certPassword }),
        reason: f.reason.value.trim(),
        location: f.location.value.trim(),
        contactInfo: f.contact.value.trim(),
        existingFieldName: place.startsWith('field:') ? place.slice(6) : '',
        visibleSeal: place === 'none' ? { enabled: false } : { enabled: true, ...sealOptions(t), ...(place === 'new' ? { pageIndex, xNorm, yNorm, wNorm, hNorm } : {}) },
        certify: t.signedBefore ? 0 : Number(f.certify.value),
        lock: f.lock.value || null,
        signatureFormat: f.format.value,
        digestAlgorithm: f.digest.value,
        timestamp: f.tsa.value.trim() ? { url: f.tsa.value.trim() } : null,
        outputPath,
      });
    },
    describe: (t, res) => `Ditandatangani oleh ${res.certInfo.subjectCN}`,
  };

  const pickSlot = (t) => {
    const found = Boolean(t.wanted) && t.slots.some((s) => s.name === t.wanted);
    if (found) t.seal.place.value = `field:${t.wanted}`;
    if (found) t.wanted = null;
    return found;
  };
  const keepSeal = (t) => {
    const now = t.boxes.boxes.find((b) => b.kind === 'seal');
    if (now) t.sealBox = { ...now };
  };
  /** Pindah antara kotak baru, kolom yang sudah disiapkan, dan tanpa tampilan. */
  function movePlace(t, { quiet = false } = {}) {
    if (!t.doc) return;
    keepSeal(t);
    const place = t.seal.place.value;
    const field = t.slots.find((s) => `field:${s.name}` === place);
    const pageIndex = Math.min(t.sealBox?.pageIndex ?? t.viewer.current, t.doc.pageCount - 1);
    const box = place === 'none' ? null : field ? { ...field, kind: 'slot' } : { ...DEFAULT_SEAL, ...t.sealBox, pageIndex, kind: 'seal' };
    t.boxes.set(box ? [box] : []);
    if (box && !quiet) t.viewer.reveal(box.pageIndex, box);
    if (box?.kind === 'seal') t.boxes.select([t.boxes.boxes[0].id]);
    t.sync();
  }

  // ---------------------------------------------------------------------------
  // Menyiapkan kolom tanda tangan untuk diisi orang lain
  // ---------------------------------------------------------------------------
  const freeName = (t, made = []) => {
    const taken = new Set([...t.boxes.boxes, ...t.slots, ...made].map((b) => b.name));
    let n = 1;
    while (taken.has(`TandaTangan${n}`)) n++;
    return `TandaTangan${n}`;
  };
  const newField = (t, area) => ({ ...area, kind: 'field', name: freeName(t), tooltip: '', required: false });
  function addField(t, pageIndex, x, y) {
    const { width, height } = t.viewer.pages[pageIndex];
    t.boxes.add(newField(t, { pageIndex, ...centred(x, y, Math.min(0.6, 170 / width), Math.min(0.3, 56 / height)) }));
  }

  const prepare = {
    label: 'Siapkan Kolom',
    icon: 'form',
    runLabel: 'Simpan Kolom',
    options(t) {
      const f = (t.prep = {
        name: kit.text({ label: 'Nama kolom', maxLength: 80 }),
        tooltip: kit.text({ label: 'Petunjuk untuk penanda tangan', maxLength: 120, placeholder: 'Misalnya Manajer Kebun' }),
        required: kit.check('Wajib ditandatangani'),
      });
      const set = (patch, merge = null) => t.boxes.selected().length && t.boxes.update(t.boxes.selected().map((b) => b.id), patch, { merge });
      f.name.addEventListener('input', () => set({ name: f.name.value }, 'name'));
      f.tooltip.addEventListener('input', () => set({ tooltip: f.tooltip.value }, 'tooltip'));
      f.required.addEventListener('change', () => set({ required: f.required.value }));
      f.chosen = el('div.tl-sec', { hidden: true }, el('div.tl-sec-head', {}, el('h2', {}, 'Kolom yang dipilih'), iconButton('copy', 'Gandakan (Ctrl+D)', () => t.boxes.duplicate()), iconButton('trash', 'Hapus (Delete)', () => t.boxes.remove())), f.name, f.tooltip, f.required);
      return [
        kit.section(
          'Kolom tanda tangan',
          kit.hint('Klik di halaman untuk menaruh kolom, atau seret untuk menentukan ukurannya. Penerima cukup mengklik kolom itu di Acrobat, Foxit, atau aplikasi ini.'),
          kit.button('Tambah Kolom', 'plus', () => addField(t, t.viewer.current, 0.5, 0.75))
        ),
        f.chosen,
      ];
    },
    enter(t) {
      t.boxes.options.multi = true;
      t.boxes.set(t.newFields);
      t.boxes.draw((area) => newField(t, area));
    },
    leave(t) {
      t.newFields = t.boxes.boxes;
      t.boxes.draw(null);
    },
    problem(t) {
      const { boxes } = t.boxes;
      if (!boxes.length) return 'Klik di halaman untuk menaruh kolom tanda tangan.';
      const names = [...boxes.map((b) => b.name.trim()), ...t.slots.map((s) => s.name)];
      return names.includes('') ? 'Setiap kolom harus punya nama.' : new Set(names).size < names.length ? 'Ada nama kolom yang sama.' : '';
    },
    note: (t) => `${t.boxes.boxes.length} kolom baru`,
    async run(t) {
      const outputPath = await t.saveAs('_kolom_ttd');
      if (!outputPath) return null;
      const fields = t.boxes.boxes.map(({ name, tooltip, required, pageIndex, xNorm, yNorm, wNorm, hNorm }) => ({ name: name.trim(), tooltip, required, pageIndex, xNorm, yNorm, wNorm, hNorm }));
      return t.job('addSignatureField', { ...t.source, fields, outputPath });
    },
    describe: (t, res) => `${res.fields.length} kolom siap ditandatangani`,
  };

  // ---------------------------------------------------------------------------
  // Memeriksa
  // ---------------------------------------------------------------------------
  const check = {
    label: 'Periksa Keaslian',
    icon: 'shield',
    options(t) {
      t.report = el('div.tl-sec');
      t.issuers = el('div.tl-sec');
      return [
        t.report,
        kit.section('Penerbit lain yang Anda percayai', kit.hint('Untuk sertifikat dari lembaga yang belum dikenal aplikasi ini, misalnya milik kantor Anda sendiri.'), t.issuers, kit.button('Impor Sertifikat Penerbit', 'plus', () => importIssuer(t))),
      ];
    },
    enter(t) {
      t.boxes.options.multi = false;
      t.boxes.set([]);
      showIssuers(t);
      runCheck(t);
    },
    runLabel: '',
    note: '',
  };

  async function runCheck(t) {
    const { doc, report } = t;
    report.replaceChildren(el('div.rd-wait', {}, el('span.spinner'), 'Memeriksa tanda tangan'));
    const res = await S.verifySignatures(t.source);
    if (t.doc !== doc || t.mode !== 'check') return;
    if (!res.ok || !res.signatures.length) {
      report.replaceChildren(res.ok ? el('p.tl-hint', {}, res.statusText) : el('p.field-error', {}, res.error));
      return;
    }
    const cards = res.signatures.map((s) => {
      const more = iconButton('more', 'Tindakan lain', () => signatureMenu(t, s, more));
      const go = s.rect ? el('button.btn.btn-sm', { type: 'button', onclick: () => t.viewer.reveal(s.pageIndex, s.rect) }, `Lihat di halaman ${s.pageIndex + 1}`) : el('span.tl-hint', {}, 'Tidak tampil di halaman');
      return S.signatureCard(s, [go, more]);
    });
    report.replaceChildren(
      res.signatures.length > 1 ? el('p.dg-sum', {}, res.statusText) : '',
      ...cards,
      ...(res.warnings || []).map((w) => el('p.tl-warn', {}, icon('warning', 14), w))
    );
    t.boxes.set(res.signatures.map((s, i) => ({ s, card: cards[i] })).filter(({ s }) => s.rect).map(({ s, card }) => ({ ...s.rect, pageIndex: s.pageIndex, kind: 'mark', tone: lookOf(s)[0], card, title: s.certSubjectCN })));
  }

  // ---- Penerbit yang diimpor ----
  const issuerText = (c, ...more) => el('span', {}, el('strong', {}, c.subjectCN), el('small', {}, [c.organization, `berlaku sampai ${formatDate(c.validTo, false)}`].filter(Boolean).join(', ')), more);

  async function showIssuers(t) {
    const res = await api.listIssuers();
    t.issuers.replaceChildren(
      ...(res.ok ? res.items.map((c) => el('div.dg-now', {}, icon('shield', 18), issuerText(c), iconButton('trash', `Hapus ${c.subjectCN} dari daftar`, () => removeIssuer(t, c)))) : [el('p.field-error', {}, res.error)])
    );
  }

  /** Memercayai penerbit berarti memercayai semua sertifikat yang dibuatnya, jadi isinya diperlihatkan dulu. */
  async function importIssuer(t) {
    const [filePath] = await api.pickFiles({ title: 'Pilih Sertifikat Penerbit', filters: ISSUER_FILES });
    if (!filePath) return;
    const found = await api.inspectIssuerFile({ filePath });
    const items = found.ok ? found.items.filter((c) => !c.known) : [];
    if (!items.length) {
      showToast(found.ok ? 'Penerbit di file ini sudah dikenal, jadi tidak perlu diimpor.' : found.error, found.ok ? 'info' : 'error');
      return;
    }
    const agreed = await dialog({
      title: 'Percayai penerbit ini?',
      width: 540,
      body: [
        el('div.dg-certs', {}, items.map((c) => el('div.dg-now', {}, icon('shield', 18), issuerText(c, el('small.dg-print', {}, `SHA-256 ${c.fingerprintSha256}`))))),
        el('p.dlg-text', {}, 'Semua tanda tangan dengan sertifikat dari penerbit ini akan dianggap terpercaya di aplikasi ini.'),
        el('p.dlg-text', {}, 'Impor hanya sertifikat yang Anda terima langsung dari lembaganya, lalu cocokkan sidik jari di atas dengan yang mereka berikan.'),
      ],
      actions: [
        { label: 'Batal', value: false },
        { label: 'Percayai', value: true, primary: true },
      ],
    });
    if (!agreed) return;
    const res = await api.importIssuers({ filePath, fingerprints: items.map((c) => c.fingerprintSha256) });
    showToast(res.ok ? `${res.items.map((c) => c.subjectCN).join(', ')} sekarang dipercaya.` : res.error, res.ok ? 'success' : 'error');
    if (res.ok) recheck(t);
  }

  async function removeIssuer(t, c) {
    if (!(await confirm('Hapus penerbit ini?', `Tanda tangan dengan sertifikat dari ${c.subjectCN} tidak lagi dianggap terpercaya di aplikasi ini.`, { ok: 'Hapus', danger: true }))) return;
    const res = await api.removeIssuer({ fingerprint: c.fingerprintSha256 });
    if (res.ok) recheck(t);
    else showToast(res.error, 'error');
  }

  const recheck = (t) => {
    showIssuers(t);
    if (t.doc && t.mode === 'check') runCheck(t);
  };

  async function signatureMenu(t, s, anchor) {
    const trusted = Boolean(s.certInfo) && (await trustedPrints()).includes(s.certInfo.fingerprintSha256);
    const trust = async () => {
      if (!trusted && !(await confirm('Percayai sertifikat ini?', `Dokumen yang ditandatangani dengan sertifikat ini akan dianggap berasal dari ${s.certSubjectCN} di komputer ini. Cocokkan dulu ujung sidik jarinya dengan pemiliknya: ${s.certInfo.fingerprintSha256.slice(-23)}`, { ok: 'Percayai' }))) return;
      await setTrusted(s.certInfo, !trusted);
      runCheck(t);
    };
    menu(anchor, [
      { label: 'Simpan Versi yang Ditandatangani', icon: 'save', disabled: !s.signatureValid, action: () => saveRevision(t, s) },
      ...(s.certInfo && (trusted || !s.trust.trusted) ? [{ label: trusted ? 'Berhenti Memercayai Sertifikat Ini' : 'Percayai Sertifikat Ini', icon: 'shield', action: trust }] : []),
      '-',
      { label: 'Hapus Tanda Tangan', icon: 'trash', danger: true, action: () => removeOne(t, s) },
    ]);
  }
  async function saveRevision(t, s) {
    const outputPath = await t.saveAs(`_versi_ttd_${s.index}`);
    if (outputPath) await t.work(() => t.job('extractSignedRevision', { ...t.source, signatureIndex: s.index, outputPath }), { describe: (res) => `Isi dokumen saat ditandatangani ${res.signerName}` });
  }
  async function removeOne(t, s) {
    if (!(await confirm('Hapus tanda tangan ini?', `Tanda tangan ${s.certSubjectCN || s.name} tidak ada lagi di file hasil. File asli tidak diubah.`, { ok: 'Hapus', danger: true }))) return;
    const outputPath = await t.saveAs('_tanpa_ttd');
    if (!outputPath) return;
    const request = { ...t.source, signatureIndex: s.index, outputPath };
    const remove = async () => {
      const res = await t.job('removeSignature', request);
      if (res.code !== 'WOULD_BREAK') return res;
      return (await confirm('Tanda tangan lain ikut batal', res.error, { ok: 'Tetap Hapus', danger: true })) ? t.job('removeSignature', { ...request, force: true }) : null;
    };
    await t.work(remove, { describe: () => 'Tanda tangan dihapus' });
  }

  S.tool('digisign', {
    startTitle: 'Pilih PDF yang akan ditandatangani atau diperiksa',
    changes: false,
    modes: { sign, prepare, check },

    setup(t) {
      Object.assign(t, { slots: [], newFields: [], signedBefore: 0 });
      t.redrawSeal = debounce(() => {
        for (const box of t.boxes.boxes) if (box.kind === 'seal' || box.kind === 'slot') t.boxes.refresh(box.id);
      }, 200);
      const editable = (b) => b.kind === 'seal' || b.kind === 'field';
      t.boxes = new S.BoxLayer(t.viewer, {
        className: (b) => `dg-${b.kind} ${b.tone || ''}`.trim(),
        label: (b) => ({ seal: 'Stempel tanda tangan', slot: 'Kolom tanda tangan', field: `Kolom ${b.name}`, mark: `Tanda tangan ${b.title}` })[b.kind],
        content: (b, node) => {
          if (b.kind === 'seal' || b.kind === 'slot') drawSeal(t, b, node);
          else if (b.kind === 'field') node.append(el('span.dg-name', {}, b.tooltip || b.name));
        },
        movable: editable,
        resizable: editable,
        minPt: 14,
        clone: (b, made) => ({ ...b, name: freeName(t, made) }),
        onSelect: (list) => {
          if (t.mode === 'check') {
            t.report.querySelectorAll('.sgc.now').forEach((n) => n.classList.remove('now'));
            list[0]?.card.classList.add('now');
            list[0]?.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          }
          const f = t.prep;
          if (!f) return;
          f.chosen.hidden = t.mode !== 'prepare' || !list.length;
          if (f.chosen.hidden) return;
          const one = list.length === 1;
          const fillIn = (control, value) => document.activeElement !== control.input && (control.value = value);
          fillIn(f.name, one ? list[0].name : '');
          fillIn(f.tooltip, one ? list[0].tooltip : '');
          f.name.input.disabled = !one;
          f.required.value = list.every((b) => b.required);
        },
        onChange: (kind) => {
          if (t.mode === 'sign' && kind === 'remove') t.seal.place.value = 'none';
          if (t.mode === 'prepare') t.setDirty(t.boxes.boxes.length > 0);
          t.hideResult();
          t.sync();
        },
        onEmptyClick: ({ page, x, y }) => {
          if (t.mode === 'prepare') addField(t, page, x, y);
          if (t.mode !== 'sign' || t.seal.place.value.startsWith('field:')) return;
          const { wNorm, hNorm } = t.boxes.boxes[0] || { ...DEFAULT_SEAL, ...t.sealBox };
          t.boxes.set([]);
          t.sealBox = { pageIndex: page, ...centred(x, y, wNorm, hNorm) };
          t.seal.place.value = 'new';
          movePlace(t, { quiet: true });
        },
      });
    },

    async opened(t) {
      const { doc } = t;
      t.boxes.set([]);
      Object.assign(t, { slots: [], newFields: [], sealBox: null, signedBefore: 0, sealShown: null });
      const res = await api.listSignatureFields(t.source);
      if (t.doc !== doc) return;
      const fields = res.ok ? res.fields : [];
      t.slots = fields.filter((f) => !f.signed && !f.locked && f.wNorm > 0.001);
      t.signedBefore = fields.filter((f) => f.signed).length;
      const { input } = t.seal.place;
      input.replaceChildren(...t.slots.map((f) => el('option', { value: `field:${f.name}` }, `Kolom: ${f.tooltip || f.name}`)), el('option', { value: 'new' }, 'Kotak baru di halaman'), el('option', { value: 'none' }, 'Tidak tampil di halaman'));
      pickSlot(t);
      if (t.mode === 'sign') movePlace(t, { quiet: !t.slots.length });
      t.sync();
    },
    /** Dibuka dari kolom tanda tangan di pembaca: langsung siap mengisi kolom itu. */
    loaded(t, { field }) {
      if (!field) return;
      t.wanted = field;
      t.setMode('sign');
      if (pickSlot(t)) movePlace(t);
    },
    cleared: (t) => t.boxes.set([]),
    // Hanya kolom baru dari Siapkan Kolom yang hilang bila tidak disimpan. Sertifikat dan password-nya tidak pernah ikut dicatat.
    draft(t) {
      const fields = t.mode === 'prepare' ? t.boxes.boxes : t.newFields;
      return fields.length ? { fields } : null;
    },
    restore(t, { fields }) {
      t.setMode('prepare');
      const { fits, lost } = S.drafts.sift(t, fields, (b) => `kolom tanda tangan "${b.name}"`);
      if (fits.length) t.boxes.restore(fits);
      return lost;
    },

    undo: ({ boxes, mode }) => mode === 'prepare' && boxes.undo(),
    redo: ({ boxes, mode }) => mode === 'prepare' && boxes.redo(),
    selectAll: ({ boxes, mode }) => mode === 'prepare' && boxes.select(boxes.boxes.map((b) => b.id)),
  });
})();
