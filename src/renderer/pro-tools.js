(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { showToast, pushHistory, formatBytes, escapeHtml, runVerification } = window.pdfStudio;

  function renderResultBanner(containerId, { title, subtitle, outputPath, isPdf = true }) {
    const el = $(containerId);
    if (!el) return;
    el.innerHTML = `
      <div class="result-card">
        <div style="min-width:0;">
          <div style="font-weight:800; color:var(--success); font-size:14px;">${escapeHtml(title)}</div>
          <div style="font-size:12.5px; color:var(--text-secondary); margin-top:2px;">${escapeHtml(subtitle)}</div>
          <div class="meta-mono" style="font-size:11.5px; color:var(--text-muted); margin-top:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(outputPath)}</div>
        </div>
        <div style="display:flex; gap:6px; flex-shrink:0;">
          ${isPdf ? `<button class="btn btn-sm" data-res-verify="${escapeHtml(outputPath)}">Verifikasi</button>` : ''}
          <button class="btn btn-sm btn-primary" data-res-open="${escapeHtml(outputPath)}">Buka</button>
          <button class="btn btn-sm" data-res-folder="${escapeHtml(outputPath)}">Explorer</button>
        </div>
      </div>`;

    el.querySelector('[data-res-open]')?.addEventListener('click', (e) => window.pdfApi.openPath(e.currentTarget.dataset.resOpen));
    el.querySelector('[data-res-folder]')?.addEventListener('click', (e) => window.pdfApi.showInFolder(e.currentTarget.dataset.resFolder));
    el.querySelector('[data-res-verify]')?.addEventListener('click', (e) => runVerification(e.currentTarget.dataset.resVerify));
  }

  function fileBaseName(p) {
    return (p || '').split(/[\\/]/).pop();
  }

  function stripExt(p) {
    return fileBaseName(p).replace(/\.pdf$/i, '');
  }

  // =========================================================================
  // 1. PROTECT / ENCRYPT PDF
  // =========================================================================
  const protectState = { filePath: null, info: null };

  async function pickProtectPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    protectState.filePath = file;
    protectState.info = info;
    $('protect-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('protect-file-name').style.color = 'var(--text-primary)';
    $('protect-src-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('protect-result').innerHTML = '';
  }

  $('btn-protect-pick').addEventListener('click', pickProtectPdf);
  $('btn-protect-change').addEventListener('click', pickProtectPdf);

  $('btn-protect-run').addEventListener('click', async () => {
    if (!protectState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const userPassword = $('protect-user-pw').value;
    const ownerPassword = $('protect-owner-pw').value;
    if (!userPassword && !ownerPassword) {
      showToast('Isi minimal Password Buka atau Password Izin (Owner).', 'warning');
      return;
    }

    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(protectState.filePath)}_protected.pdf`);
    if (!savePath) return;

    const btn = $('btn-protect-run');
    btn.disabled = true;
    btn.textContent = 'Mengenkripsi...';

    try {
      const res = await window.pdfApi.protectPdf({
        filePath: protectState.filePath,
        openPassword: $('protect-src-pw').value || '',
        userPassword,
        ownerPassword,
        encryption: $('protect-alg').value,
        permissions: {
          print: $('perm-print').checked,
          printHighQuality: $('perm-printhq').checked,
          copy: $('perm-copy').checked,
          edit: $('perm-edit').checked,
          annotate: $('perm-annotate').checked,
          fillForms: $('perm-form').checked,
          assemble: $('perm-assemble').checked,
          accessibility: $('perm-access').checked,
        },
        outputPath: savePath,
      });

      if (res.ok) {
        renderResultBanner('protect-result', {
          title: `Berhasil Dienkripsi (${res.verification?.encryptionMethod || $('protect-alg').value.toUpperCase()})`,
          subtitle: `Ukuran: ${formatBytes(res.outputSize)} • ${userPassword ? 'Dilindungi Password Buka & Izin' : 'Dilindungi Kunci Izin (Owner Password)'}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Terenkripsi ${$('protect-alg').value.toUpperCase()}`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF berhasil diproteksi dengan enkripsi!', 'success');
      } else {
        showToast(res.error || 'Gagal mengenkripsi PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Enkripsi & Simpan PDF';
    }
  });

  // =========================================================================
  // 2. PERMANENT REDACTION (ACROBAT PRO REDACT)
  // =========================================================================
  const redactState = { filePath: null, info: null };

  const REDACT_PRESETS = {
    email: '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}',
    phone: '(?:\\+62|62|0)8[1-9][0-9-]{6,12}',
    nik: '\\b\\d{16}\\b',
    card: '\\b(?:\\d[ -]?){13,19}\\b',
  };

  async function pickRedactPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    redactState.filePath = file;
    redactState.info = info;
    $('redact-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('redact-file-name').style.color = 'var(--text-primary)';
    $('redact-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
  }

  $('btn-redact-pick').addEventListener('click', pickRedactPdf);
  $('btn-redact-change').addEventListener('click', pickRedactPdf);

  document.querySelectorAll('[data-redact-preset]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const pattern = REDACT_PRESETS[chip.dataset.redactPreset];
      if (!pattern) return;
      $('redact-regex').checked = true;
      const ta = $('redact-patterns');
      ta.value = ta.value.trim() ? `${ta.value.trim()}\n${pattern}` : pattern;
      showToast('Preset Regex ditambahkan & Mode Regex diaktifkan.', 'info');
    });
  });

  function getRedactPatterns() {
    return $('redact-patterns')
      .value.split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  }

  $('btn-redact-search').addEventListener('click', async () => {
    if (!redactState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const patterns = getRedactPatterns();
    if (patterns.length === 0) {
      showToast('Masukkan minimal satu kata atau pola Regex untuk dicari.', 'warning');
      return;
    }

    const panel = $('redact-output-panel');
    panel.innerHTML = `<div class="card-label"><span>Hasil Pemindaian</span></div><div style="padding:18px; color:var(--text-muted);"><span class="spinner"></span> Memindai seluruh halaman...</div>`;

    const res = await window.pdfApi.searchRedactMatches({
      filePath: redactState.filePath,
      password: $('redact-pw').value || '',
      patterns,
      useRegex: $('redact-regex').checked,
      caseSensitive: $('redact-case').checked,
    });

    if (!res.ok) {
      panel.innerHTML = `<div class="card-label"><span>Hasil Pemindaian</span></div><div class="file-message error">${escapeHtml(res.error)}</div>`;
      return;
    }

    if (res.totalMatches === 0) {
      panel.innerHTML = `<div class="card-label"><span>Hasil Pemindaian</span></div><div style="color:var(--text-secondary);">Tidak ditemukan kecocokan pada ${res.totalPages} halaman.</div>`;
      return;
    }

    const rows = res.perPage
      .map(
        (p) => `
        <div class="check-row" style="justify-content:space-between;">
          <div>
            <strong>Halaman ${p.pageNumber}</strong> &mdash; ${p.count} kecocokan ditemukan
            <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px; font-family:var(--font-mono);">${escapeHtml(p.samples.join(', '))}</div>
          </div>
          <span class="badge badge-danger">${p.count}x</span>
        </div>`
      )
      .join('');

    panel.innerHTML = `
      <div class="card-label"><span>Ditemukan ${res.totalMatches} Kecocokan (${res.perPage.length} Halaman)</span></div>
      <div class="checklist">${rows}</div>
      <div style="font-size:12px; color:var(--warning); margin-top:4px;">Klik <strong>2. Sensor Permanen</strong> untuk menghapus teks di atas secara permanen ke file PDF baru (file asli tetap utuh).</div>`;
  });

  $('btn-redact-apply').addEventListener('click', async () => {
    if (!redactState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const patterns = getRedactPatterns();
    if (patterns.length === 0) {
      showToast('Masukkan minimal satu kata atau pola untuk disensor.', 'warning');
      return;
    }

    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(redactState.filePath)}_redacted.pdf`);
    if (!savePath) return;

    const btn = $('btn-redact-apply');
    btn.disabled = true;
    btn.textContent = 'Menyensor...';

    try {
      const res = await window.pdfApi.applyRedaction({
        filePath: redactState.filePath,
        password: $('redact-pw').value || '',
        patterns,
        useRegex: $('redact-regex').checked,
        caseSensitive: $('redact-case').checked,
        outputPath: savePath,
      });

      if (res.ok) {
        const panel = $('redact-output-panel');
        panel.innerHTML = `
          <div class="card-label"><span>Redaksi Permanen Selesai (${res.totalRedacted} Area Disensor)</span></div>
          <div id="redact-done-banner"></div>
          ${res.previewDataUrl ? `<div class="preview-frame" style="margin-top:8px;"><img src="${res.previewDataUrl}" alt="Pratinjau hasil redaksi" /></div>` : ''}`;
        renderResultBanner('redact-done-banner', {
          title: `${res.totalRedacted} area teks dihapus secara permanen`,
          subtitle: `Teks asli telah dibuang dari aliran PDF & diganti kotak sensor hitam (${formatBytes(res.outputSize)}).`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Redaksi (${res.totalRedacted} area)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast(`Redaksi selesai! ${res.totalRedacted} area berhasil dihapus permanen.`, 'success');
      } else {
        showToast(res.error || 'Gagal menyensor PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '2. Sensor Permanen';
    }
  });

  // =========================================================================
  // 3. MERGE PDF
  // =========================================================================
  const mergeState = { items: [] };

  async function addMergePdfs(paths) {
    const pdfs = await window.pdfApi.collectPdfsFromPaths(paths);
    for (const filePath of pdfs) {
      const info = await window.pdfApi.inspectPdf(filePath);
      mergeState.items.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        filePath,
        fileName: fileBaseName(filePath),
        fileSize: info.fileSize || 0,
        pageCount: info.pageCount || null,
        needsPassword: Boolean(info.needsUserPassword),
        previewDataUrl: info.previewDataUrl || null,
        pageRange: '',
        password: '',
      });
    }
    renderMergeList();
  }

  function renderMergeList() {
    const list = $('merge-list');
    $('merge-dropzone').classList.toggle('compact', mergeState.items.length > 0);
    const totalKnownPages = mergeState.items.reduce((acc, i) => acc + (i.pageCount || 0), 0);
    $('merge-summary').textContent =
      mergeState.items.length === 0
        ? 'Tambahkan minimal 2 file PDF untuk digabungkan'
        : `${mergeState.items.length} file siap digabungkan${totalKnownPages ? ` (total ~${totalKnownPages} halaman)` : ''}`;
    $('btn-merge-run').disabled = mergeState.items.length < 2;

    list.innerHTML = mergeState.items
      .map(
        (item, idx) => `
      <div class="file-card">
        <div class="file-thumb" style="cursor:default;">
          ${item.previewDataUrl ? `<img src="${item.previewDataUrl}" alt="Hal 1" />` : `<div class="file-thumb-placeholder clean"><span>#${idx + 1}</span></div>`}
        </div>
        <div class="file-info">
          <div class="file-name-row">
            <span class="badge badge-neutral">#${idx + 1}</span>
            <span class="file-name">${escapeHtml(item.fileName)}</span>
            ${item.pageCount ? `<span class="badge badge-success">${item.pageCount} hal</span>` : ''}
          </div>
          <div class="file-meta"><span class="meta-mono">${formatBytes(item.fileSize)}</span></div>
          <div style="display:flex; gap:8px; margin-top:4px; flex-wrap:wrap;">
            <input type="text" class="input mono merge-range-input" data-id="${item.id}" value="${escapeHtml(item.pageRange)}" placeholder="Rentang hal (kosong = semua, mis. 1-3, 5)" style="max-width:290px; padding:5px 9px; font-size:12px;" />
            ${
              item.needsPassword
                ? `<input type="password" class="input merge-pw-input" data-id="${item.id}" value="${escapeHtml(item.password)}" placeholder="Password file ini..." style="max-width:180px; padding:5px 9px; font-size:12px;" />`
                : ''
            }
          </div>
        </div>
        <div class="file-actions">
          <button class="btn btn-sm btn-icon" data-merge-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Naikkan">&uarr;</button>
          <button class="btn btn-sm btn-icon" data-merge-move="down" data-idx="${idx}" ${idx === mergeState.items.length - 1 ? 'disabled' : ''} title="Turunkan">&darr;</button>
          <button class="btn btn-sm btn-ghost btn-icon" data-merge-remove="${item.id}" title="Hapus">&times;</button>
        </div>
      </div>`
      )
      .join('');
  }

  const pickMergeFiles = async () => {
    const files = await window.pdfApi.pickPdfFiles();
    if (files.length > 0) await addMergePdfs(files);
  };
  $('btn-merge-add').addEventListener('click', pickMergeFiles);
  $('btn-merge-drop-add').addEventListener('click', (e) => {
    e.stopPropagation();
    pickMergeFiles();
  });
  $('merge-dropzone').addEventListener('click', pickMergeFiles);
  $('btn-merge-clear').addEventListener('click', () => {
    mergeState.items = [];
    $('merge-result').innerHTML = '';
    renderMergeList();
  });

  // Drag-drop on Merge view
  const mergeView = $('view-merge');
  ['dragenter', 'dragover'].forEach((ev) =>
    mergeView.addEventListener(ev, (e) => {
      e.preventDefault();
      $('merge-dropzone').classList.add('drag-over');
    })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    mergeView.addEventListener(ev, (e) => {
      e.preventDefault();
      $('merge-dropzone').classList.remove('drag-over');
    })
  );
  mergeView.addEventListener('drop', async (e) => {
    const paths = Array.from(e.dataTransfer?.files || [])
      .map((f) => window.pdfApi.getPathForFile(f))
      .filter(Boolean);
    if (paths.length) await addMergePdfs(paths);
  });

  $('merge-list').addEventListener('input', (e) => {
    const item = mergeState.items.find((i) => i.id === e.target.dataset.id);
    if (!item) return;
    if (e.target.classList.contains('merge-range-input')) item.pageRange = e.target.value;
    if (e.target.classList.contains('merge-pw-input')) item.password = e.target.value;
  });

  $('merge-list').addEventListener('click', (e) => {
    const mv = e.target.closest('[data-merge-move]');
    if (mv) {
      const idx = Number(mv.dataset.idx);
      const swapIdx = mv.dataset.mergeMove === 'up' ? idx - 1 : idx + 1;
      if (swapIdx >= 0 && swapIdx < mergeState.items.length) {
        [mergeState.items[idx], mergeState.items[swapIdx]] = [mergeState.items[swapIdx], mergeState.items[idx]];
        renderMergeList();
      }
      return;
    }
    const rm = e.target.closest('[data-merge-remove]');
    if (rm) {
      mergeState.items = mergeState.items.filter((i) => i.id !== rm.dataset.mergeRemove);
      renderMergeList();
    }
  });

  $('btn-merge-run').addEventListener('click', async () => {
    if (mergeState.items.length < 2) return;
    const savePath = await window.pdfApi.pickSavePdfPath('gabungan-dokumen.pdf');
    if (!savePath) return;

    const btn = $('btn-merge-run');
    btn.disabled = true;
    btn.textContent = 'Menggabungkan...';
    try {
      const res = await window.pdfApi.mergePdfs({
        items: mergeState.items.map((i) => ({ filePath: i.filePath, password: i.password, pageRange: i.pageRange })),
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('merge-result', {
          title: `Berhasil Menggabungkan ${res.sourceCount} File (${res.totalPages} Halaman)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Gabung (${res.totalPages} hal)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast(`${res.sourceCount} PDF berhasil digabungkan!`, 'success');
      } else {
        showToast(res.error || 'Gagal menggabungkan PDF.', 'error');
      }
    } finally {
      btn.disabled = mergeState.items.length < 2;
      btn.textContent = 'Gabungkan & Simpan PDF';
    }
  });

  // =========================================================================
  // 4. SPLIT & EXTRACT PDF
  // =========================================================================
  const splitState = { filePath: null, info: null, mode: 'every' };

  async function pickSplitPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    splitState.filePath = file;
    splitState.info = info;
    $('split-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} halaman` : ''})`;
    $('split-file-name').style.color = 'var(--text-primary)';
    $('split-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('split-result').innerHTML = '';
  }

  $('btn-split-pick').addEventListener('click', pickSplitPdf);
  $('btn-split-change').addEventListener('click', pickSplitPdf);

  document.querySelectorAll('[data-split-mode]').forEach((card) => {
    card.addEventListener('click', () => {
      splitState.mode = card.dataset.splitMode;
      document.querySelectorAll('[data-split-mode]').forEach((c) => c.classList.toggle('active', c === card));
      $('split-every-field').classList.toggle('hidden', splitState.mode !== 'every');
      $('split-range-field').classList.toggle('hidden', splitState.mode === 'every');
      $('split-range-label').textContent =
        splitState.mode === 'extract'
          ? 'Halaman yang Diekstrak (contoh: 1, 3, 5-8)'
          : 'Rentang Bagian dipisah titik koma (contoh: 1-3; 4-6; 7-end)';
      $('split-range-text').placeholder = splitState.mode === 'extract' ? '1, 3, 5-8' : '1-3; 4-6; 7-end';
    });
  });

  $('btn-split-run').addEventListener('click', async () => {
    if (!splitState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const outputMode = $('split-output-mode').value;
    let outputDir = null;
    let zipPath = null;
    if (outputMode === 'zip') {
      zipPath = await window.pdfApi.pickSaveZipPath(`${stripExt(splitState.filePath)}_split.zip`);
      if (!zipPath) return;
    } else {
      outputDir = await window.pdfApi.pickOutputFolder();
      if (!outputDir) return;
    }

    const btn = $('btn-split-run');
    btn.disabled = true;
    btn.textContent = 'Memisahkan...';
    try {
      const res = await window.pdfApi.splitPdf({
        filePath: splitState.filePath,
        password: $('split-pw').value || '',
        mode: splitState.mode,
        everyN: Number($('split-every-n').value) || 1,
        rangeText: $('split-range-text').value,
        outputMode,
        outputDir,
        zipPath,
      });

      if (res.ok) {
        const target = res.outputMode === 'zip' ? res.zipPath : res.files[0]?.outputPath || res.outputDir;
        renderResultBanner('split-result', {
          title: `Berhasil Memisahkan Menjadi ${res.fileCount} File PDF`,
          subtitle: res.outputMode === 'zip' ? `Dikemas dalam arsip ZIP (${formatBytes(res.zipSize)})` : `Disimpan ke folder tujuan`,
          outputPath: target,
          isPdf: res.outputMode !== 'zip' && res.fileCount === 1,
        });
        pushHistory({
          kind: res.outputMode === 'zip' ? 'zip' : 'pdf',
          badgeText: `Pisah (${res.fileCount} file)`,
          fileName: fileBaseName(target),
          outputPath: target,
          outputSize: res.zipSize || res.files.reduce((a, f) => a + f.size, 0),
          count: res.fileCount,
        });
        showToast(`PDF berhasil dipisah menjadi ${res.fileCount} file!`, 'success');
      } else {
        showToast(res.error || 'Gagal memisahkan PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Proses Pemisahan PDF';
    }
  });

  // =========================================================================
  // 5. ORGANIZE PAGES (VISUAL THUMBNAIL GRID)
  // =========================================================================
  const orgState = { filePath: null, originalPages: [], pages: [] };

  async function loadOrganizePages(filePath) {
    orgState.filePath = filePath;
    $('org-file-name').textContent = `${fileBaseName(filePath)} — memuat thumbnail...`;
    $('org-file-name').style.color = 'var(--text-primary)';
    $('org-grid').innerHTML = `<div style="grid-column:1/-1; padding:32px; text-align:center; color:var(--text-muted);"><span class="spinner"></span> Merender pratinjau semua halaman...</div>`;

    const res = await window.pdfApi.getPageThumbnails({
      filePath,
      password: $('org-pw').value || '',
    });

    if (!res.ok) {
      $('org-pw').classList.remove('hidden');
      $('btn-org-reload').classList.remove('hidden');
      $('org-grid').innerHTML = `<div style="grid-column:1/-1; padding:24px; color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }

    $('org-pw').classList.add('hidden');
    $('btn-org-reload').classList.add('hidden');
    orgState.originalPages = res.pages.map((p) => ({ ...p, extraRotation: 0, uid: `p-${p.sourceIndex}` }));
    orgState.pages = orgState.originalPages.map((p) => ({ ...p }));
    $('org-file-name').textContent = `${res.fileName} (${res.totalPages} halaman asal)`;
    renderOrgGrid();
  }

  function renderOrgGrid() {
    const hasPages = orgState.pages.length > 0;
    $('btn-org-rot-all').disabled = !hasPages;
    $('btn-org-reverse').disabled = !hasPages;
    $('btn-org-reset').disabled = !hasPages;
    $('btn-org-save').disabled = !hasPages;
    $('org-summary').textContent = hasPages
      ? `Menampilkan ${orgState.pages.length} halaman (asal ${orgState.originalPages.length} halaman)`
      : 'Belum ada dokumen yang dimuat';

    $('org-grid').innerHTML = orgState.pages
      .map(
        (p, idx) => `
      <div class="org-page-card">
        <div class="org-thumb-box">
          <img src="${p.dataUrl}" alt="Hal ${p.pageNumber}" style="transform: rotate(${p.extraRotation}deg);" />
        </div>
        <div class="org-page-footer">
          <span>Hal ${idx + 1} <span style="font-weight:400; color:var(--text-muted);">(asal #${p.pageNumber})</span></span>
          ${p.extraRotation ? `<span class="badge badge-warning">${p.extraRotation}&deg;</span>` : ''}
        </div>
        <div class="org-actions">
          <button class="org-btn" data-org="left" data-idx="${idx}" title="Geser Kiri">&larr;</button>
          <button class="org-btn" data-org="right" data-idx="${idx}" title="Geser Kanan">&rarr;</button>
          <button class="org-btn" data-org="rotL" data-idx="${idx}" title="Putar -90°">&#8634;</button>
          <button class="org-btn" data-org="rotR" data-idx="${idx}" title="Putar +90°">&#8635;</button>
          <button class="org-btn" data-org="dup" data-idx="${idx}" title="Duplikat Halaman">+</button>
          <button class="org-btn danger" data-org="del" data-idx="${idx}" title="Hapus Halaman">&times;</button>
        </div>
      </div>`
      )
      .join('');
  }

  $('btn-org-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (file) {
      $('org-pw').value = '';
      await loadOrganizePages(file);
    }
  });
  $('org-pw').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && orgState.filePath) loadOrganizePages(orgState.filePath);
  });
  $('btn-org-reload').addEventListener('click', () => {
    if (orgState.filePath) loadOrganizePages(orgState.filePath);
  });
  $('btn-org-rot-all').addEventListener('click', () => {
    orgState.pages.forEach((p) => {
      p.extraRotation = (p.extraRotation + 90) % 360;
    });
    renderOrgGrid();
  });
  $('btn-org-reverse').addEventListener('click', () => {
    orgState.pages.reverse();
    renderOrgGrid();
  });
  $('btn-org-reset').addEventListener('click', () => {
    orgState.pages = orgState.originalPages.map((p) => ({ ...p }));
    renderOrgGrid();
  });

  $('org-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-org]');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    const act = btn.dataset.org;
    if (act === 'left' && idx > 0) {
      [orgState.pages[idx - 1], orgState.pages[idx]] = [orgState.pages[idx], orgState.pages[idx - 1]];
    } else if (act === 'right' && idx < orgState.pages.length - 1) {
      [orgState.pages[idx + 1], orgState.pages[idx]] = [orgState.pages[idx], orgState.pages[idx + 1]];
    } else if (act === 'rotL') {
      orgState.pages[idx].extraRotation = (orgState.pages[idx].extraRotation + 270) % 360;
    } else if (act === 'rotR') {
      orgState.pages[idx].extraRotation = (orgState.pages[idx].extraRotation + 90) % 360;
    } else if (act === 'dup') {
      orgState.pages.splice(idx + 1, 0, { ...orgState.pages[idx] });
    } else if (act === 'del') {
      if (orgState.pages.length <= 1) {
        showToast('Minimal 1 halaman harus tersisa.', 'warning');
        return;
      }
      orgState.pages.splice(idx, 1);
    }
    renderOrgGrid();
  });

  $('btn-org-save').addEventListener('click', async () => {
    if (!orgState.filePath || orgState.pages.length === 0) return;
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(orgState.filePath)}_organized.pdf`);
    if (!savePath) return;

    const btn = $('btn-org-save');
    btn.disabled = true;
    btn.textContent = 'Menyimpan...';
    try {
      const res = await window.pdfApi.organizePages({
        filePath: orgState.filePath,
        password: $('org-pw').value || '',
        operations: orgState.pages.map((p) => ({ sourceIndex: p.sourceIndex, extraRotation: p.extraRotation })),
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('org-result', {
          title: `Susunan ${res.pageCount} Halaman Berhasil Disimpan`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Atur Hal (${res.pageCount} hal)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Susunan halaman berhasil disimpan!', 'success');
      } else {
        showToast(res.error || 'Gagal menyimpan susunan halaman.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Simpan PDF Hasil Susunan';
    }
  });

  // =========================================================================
  // 6. COMPRESS / OPTIMIZE PDF
  // =========================================================================
  const compressState = { filePath: null, info: null, level: 'lossless' };

  async function pickCompressPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    compressState.filePath = file;
    compressState.info = info;
    $('compress-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('compress-file-name').style.color = 'var(--text-primary)';
    $('compress-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('compress-result').innerHTML = '';
  }

  $('btn-compress-pick').addEventListener('click', pickCompressPdf);
  $('btn-compress-change').addEventListener('click', pickCompressPdf);

  document.querySelectorAll('[data-compress-level]').forEach((card) => {
    card.addEventListener('click', () => {
      compressState.level = card.dataset.compressLevel;
      document.querySelectorAll('[data-compress-level]').forEach((c) => c.classList.toggle('active', c === card));
    });
  });

  $('btn-compress-run').addEventListener('click', async () => {
    if (!compressState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(compressState.filePath)}_compressed.pdf`);
    if (!savePath) return;

    const btn = $('btn-compress-run');
    btn.disabled = true;
    btn.textContent = 'Mengompresi...';
    try {
      const res = await window.pdfApi.compressPdf({
        filePath: compressState.filePath,
        password: $('compress-pw').value || '',
        level: compressState.level,
        outputPath: savePath,
      });
      if (res.ok) {
        const container = $('compress-result');
        const savedText = res.savedPercent >= 0 ? `Hemat ${res.savedPercent}%` : `Perubahan ${res.savedPercent}%`;
        container.innerHTML = `
          <div class="card form-stack">
            <div class="size-compare">
              <div class="size-metric"><div class="size-metric-label">Ukuran Awal</div><div class="size-metric-val">${formatBytes(res.originalSize)}</div></div>
              <div class="size-metric"><div class="size-metric-label">Ukuran Hasil</div><div class="size-metric-val" style="color:var(--accent);">${formatBytes(res.outputSize)}</div></div>
              <div class="size-metric"><div class="size-metric-label">Penghematan</div><div class="size-metric-val" style="color:var(--success);">${savedText}</div></div>
            </div>
            <div id="compress-result-banner"></div>
          </div>`;
        renderResultBanner('compress-result-banner', {
          title: `Optimasi PDF Selesai (${res.level.toUpperCase()})`,
          subtitle: `${res.pageCount} halaman diproses`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Kompres (${savedText})`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast(`Kompresi selesai! ${savedText}`, 'success');
      } else {
        showToast(res.error || 'Gagal mengompresi PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Kompres & Simpan PDF';
    }
  });

  // =========================================================================
  // 7. CONVERT (PDF <-> IMAGES & TEXT)
  // =========================================================================
  document.querySelectorAll('#convert-subtabs .subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.subtab;
      document.querySelectorAll('#convert-subtabs .subtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      ['pdf2word', 'pdf2excel', 'pdf2pptx', 'pdf2html', 'office2pdf', 'pdf2img', 'img2pdf', 'pdf2txt'].forEach((k) => {
        $(`subtab-${k}`)?.classList.toggle('hidden', k !== target);
      });
    });
  });

  // 7A: PDF -> Images
  const p2iState = { filePath: null };
  $('btn-p2i-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    p2iState.filePath = file;
    $('p2i-file-name').textContent = `${fileBaseName(file)} (${info.pageCount ? `${info.pageCount} hal` : formatBytes(info.fileSize || 0)})`;
    $('p2i-file-name').style.color = 'var(--text-primary)';
    $('p2i-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
  });

  $('btn-p2i-run').addEventListener('click', async () => {
    if (!p2iState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const outputMode = $('p2i-output-mode').value;
    let outputDir = null;
    let zipPath = null;
    if (outputMode === 'zip') {
      zipPath = await window.pdfApi.pickSaveZipPath(`${stripExt(p2iState.filePath)}_images.zip`);
      if (!zipPath) return;
    } else {
      outputDir = await window.pdfApi.pickOutputFolder();
      if (!outputDir) return;
    }

    const btn = $('btn-p2i-run');
    btn.disabled = true;
    btn.textContent = 'Mengonversi...';
    try {
      const res = await window.pdfApi.pdfToImages({
        filePath: p2iState.filePath,
        password: $('p2i-pw').value || '',
        format: $('p2i-format').value,
        dpi: Number($('p2i-dpi').value) || 150,
        pageRange: $('p2i-range').value,
        outputMode,
        outputDir,
        zipPath,
      });
      if (res.ok) {
        const target = res.outputMode === 'zip' ? res.zipPath : res.files[0]?.outputPath || res.outputDir;
        renderResultBanner('p2i-result', {
          title: `${res.count} Gambar Berhasil Dibuat (${$('p2i-format').value.toUpperCase()} • ${$('p2i-dpi').value} DPI)`,
          subtitle: res.outputMode === 'zip' ? `Arsip ZIP (${formatBytes(res.zipSize)})` : `Tersimpan di folder tujuan`,
          outputPath: target,
          isPdf: false,
        });
        pushHistory({
          kind: res.outputMode === 'zip' ? 'zip' : 'img',
          badgeText: `PDF → ${$('p2i-format').value.toUpperCase()} (${res.count})`,
          fileName: fileBaseName(target),
          outputPath: target,
          outputSize: res.zipSize || res.files.reduce((a, f) => a + f.size, 0),
        });
        showToast(`${res.count} halaman berhasil dikonversi ke gambar!`, 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi ke gambar.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke Gambar';
    }
  });

  // 7B: Images -> PDF
  const i2pState = { paths: [] };
  function renderI2PList() {
    $('i2p-count-label').textContent = i2pState.paths.length
      ? `${i2pState.paths.length} gambar siap digabungkan ke PDF`
      : 'Belum ada gambar dipilih...';
    $('i2p-list').innerHTML = i2pState.paths
      .map(
        (p, idx) => `
      <div class="selected-file-bar" style="padding:8px 12px;">
        <div class="selected-file-info">
          <span class="badge badge-neutral">#${idx + 1}</span>
          <span class="file-name" style="font-size:13px;">${escapeHtml(fileBaseName(p))}</span>
        </div>
        <div style="display:flex; gap:4px;">
          <button class="btn btn-sm btn-icon" data-i2p-mv="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''}>&uarr;</button>
          <button class="btn btn-sm btn-icon" data-i2p-mv="down" data-idx="${idx}" ${idx === i2pState.paths.length - 1 ? 'disabled' : ''}>&darr;</button>
          <button class="btn btn-sm btn-ghost btn-icon" data-i2p-del="${idx}">&times;</button>
        </div>
      </div>`
      )
      .join('');
  }

  $('btn-i2p-pick').addEventListener('click', async () => {
    const imgs = await window.pdfApi.pickImageFiles();
    if (imgs.length) {
      i2pState.paths.push(...imgs);
      renderI2PList();
    }
  });
  $('btn-i2p-clear').addEventListener('click', () => {
    i2pState.paths = [];
    $('i2p-result').innerHTML = '';
    renderI2PList();
  });
  $('i2p-list').addEventListener('click', (e) => {
    const mv = e.target.closest('[data-i2p-mv]');
    if (mv) {
      const idx = Number(mv.dataset.idx);
      const sw = mv.dataset.i2pMv === 'up' ? idx - 1 : idx + 1;
      if (sw >= 0 && sw < i2pState.paths.length) {
        [i2pState.paths[idx], i2pState.paths[sw]] = [i2pState.paths[sw], i2pState.paths[idx]];
        renderI2PList();
      }
      return;
    }
    const del = e.target.closest('[data-i2p-del]');
    if (del) {
      i2pState.paths.splice(Number(del.dataset.i2pDel), 1);
      renderI2PList();
    }
  });

  $('btn-i2p-run').addEventListener('click', async () => {
    if (i2pState.paths.length === 0) {
      showToast('Pilih minimal 1 gambar terlebih dahulu.', 'warning');
      return;
    }
    const savePath = await window.pdfApi.pickSavePdfPath('gambar-ke-pdf.pdf');
    if (!savePath) return;

    const btn = $('btn-i2p-run');
    btn.disabled = true;
    btn.textContent = 'Membuat PDF...';
    try {
      const res = await window.pdfApi.imagesToPdf({
        imagePaths: i2pState.paths,
        pageSize: $('i2p-pagesize').value,
        orientation: $('i2p-orientation').value,
        marginPt: Number($('i2p-margin').value) || 0,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('i2p-result', {
          title: `PDF Berhasil Dibuat (${res.pageCount} Halaman)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Gambar → PDF (${res.pageCount} hal)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Gambar berhasil digabungkan menjadi PDF!', 'success');
      } else {
        showToast(res.error || 'Gagal membuat PDF dari gambar.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Buat PDF dari Gambar';
    }
  });

  // 7C: Extract Text
  const txtState = { filePath: null, lastText: '' };
  $('btn-txt-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    txtState.filePath = file;
    $('txt-file-name').textContent = `${fileBaseName(file)} (${info.pageCount ? `${info.pageCount} hal` : ''})`;
    $('txt-file-name').style.color = 'var(--text-primary)';
    $('txt-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
  });

  $('btn-txt-extract').addEventListener('click', async () => {
    if (!txtState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const res = await window.pdfApi.extractText({
      filePath: txtState.filePath,
      password: $('txt-pw').value || '',
      pageRange: $('txt-range').value,
      includePageHeaders: $('txt-headers').checked,
    });
    if (res.ok) {
      txtState.lastText = res.text;
      $('txt-output').value = res.text;
      $('txt-stats').textContent = `Diekstrak dari ${res.pageCount} halaman • ${res.wordCount.toLocaleString('id-ID')} kata • ${res.charCount.toLocaleString('id-ID')} karakter`;
      $('btn-txt-copy').disabled = !res.text;
      $('btn-txt-save').disabled = !res.text;
      showToast('Teks berhasil diekstrak!', 'success');
    } else {
      showToast(res.error || 'Gagal mengekstrak teks.', 'error');
    }
  });

  $('btn-txt-copy').addEventListener('click', async () => {
    if (!txtState.lastText) return;
    await navigator.clipboard.writeText(txtState.lastText);
    showToast('Seluruh teks berhasil disalin ke clipboard!', 'success');
  });

  $('btn-txt-save').addEventListener('click', async () => {
    if (!txtState.filePath) return;
    const saveTxt = await window.pdfApi.pickSaveTxtPath(`${stripExt(txtState.filePath)}.txt`);
    if (!saveTxt) return;
    const res = await window.pdfApi.extractText({
      filePath: txtState.filePath,
      password: $('txt-pw').value || '',
      pageRange: $('txt-range').value,
      includePageHeaders: $('txt-headers').checked,
      saveTxtPath: saveTxt,
    });
    if (res.ok) {
      pushHistory({
        kind: 'txt',
        badgeText: 'Ekstrak .TXT',
        fileName: fileBaseName(res.outputPath),
        outputPath: res.outputPath,
        outputSize: res.charCount,
      });
      showToast('File .TXT berhasil disimpan!', 'success');
    }
  });

  // =========================================================================
  // 8. WATERMARK & PAGE NUMBERS (LIVE PREVIEW)
  // =========================================================================
  const wmState = { filePath: null, timer: null };

  function buildWatermarkPayload(previewOnly, outputPath = null) {
    return {
      filePath: wmState.filePath,
      password: $('wm-pw').value || '',
      previewOnly,
      previewPageIndex: 0,
      outputPath,
      watermark: {
        enabled: $('wm-enabled').checked,
        text: $('wm-text').value,
        position: $('wm-pos').value,
        color: $('wm-color').value,
        fontSize: Number($('wm-size').value) || 54,
        opacity: (Number($('wm-opacity').value) || 22) / 100,
        angle: Number($('wm-angle').value) || 0,
      },
      pageNumbers: {
        enabled: $('pn-enabled').checked,
        format: $('pn-format').value,
        position: $('pn-pos').value,
        startNumber: Number($('pn-start').value) || 1,
        fontSize: Number($('pn-size').value) || 11,
        color: '#334155',
        margin: 26,
      },
    };
  }

  async function refreshWatermarkPreview() {
    if (!wmState.filePath) return;
    $('wm-preview-box').innerHTML = `<span class="spinner"></span>`;
    const res = await window.pdfApi.applyWatermark(buildWatermarkPayload(true));
    if (res.ok && res.previewDataUrl) {
      $('wm-preview-box').innerHTML = `<img src="${res.previewDataUrl}" alt="Pratinjau Watermark" style="max-height:520px;" />`;
    } else {
      $('wm-preview-box').innerHTML = `<span style="color:var(--danger); padding:16px;">${escapeHtml(res.error || 'Gagal merender pratinjau')}</span>`;
    }
  }

  function scheduleWmPreview() {
    if (!wmState.filePath) return;
    clearTimeout(wmState.timer);
    wmState.timer = setTimeout(refreshWatermarkPreview, 240);
  }

  async function pickWmPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    wmState.filePath = file;
    $('wm-file-name').textContent = `${fileBaseName(file)} (${info.pageCount ? `${info.pageCount} halaman` : formatBytes(info.fileSize || 0)})`;
    $('wm-file-name').style.color = 'var(--text-primary)';
    $('wm-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('wm-result').innerHTML = '';
    if (!info.needsUserPassword) await refreshWatermarkPreview();
  }

  $('btn-wm-pick').addEventListener('click', pickWmPdf);
  $('btn-wm-change').addEventListener('click', pickWmPdf);
  $('btn-wm-preview').addEventListener('click', refreshWatermarkPreview);

  ['wm-size', 'wm-opacity', 'wm-angle'].forEach((id) => {
    $(id).addEventListener('input', () => {
      $(`${id}-val`).textContent = $(id).value;
      scheduleWmPreview();
    });
  });
  ['wm-enabled', 'wm-text', 'wm-pos', 'wm-color', 'pn-enabled', 'pn-format', 'pn-pos', 'pn-start', 'pn-size'].forEach((id) => {
    $(id).addEventListener('change', scheduleWmPreview);
  });

  $('btn-wm-save').addEventListener('click', async () => {
    if (!wmState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(wmState.filePath)}_stamped.pdf`);
    if (!savePath) return;

    const btn = $('btn-wm-save');
    btn.disabled = true;
    btn.textContent = 'Menerapkan...';
    try {
      const res = await window.pdfApi.applyWatermark(buildWatermarkPayload(false, savePath));
      if (res.ok) {
        renderResultBanner('wm-result', {
          title: `Berhasil Diterapkan pada ${res.pageCount} Halaman`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: 'Watermark / Nomor',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Watermark & nomor halaman berhasil disimpan!', 'success');
      } else {
        showToast(res.error || 'Gagal menyimpan PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Terapkan & Simpan PDF';
    }
  });

  // =========================================================================
  // 9. SIGN PDF (INTERACTIVE SIGNATURE PAD + CLICK/DRAG ON PAGE)
  // =========================================================================
  const signState = {
    filePath: null,
    pageIndex: 0,
    pageCount: 0,
    inkColor: '#0f172a',
    drawing: false,
    hasDrawn: false,
    sigDataUrl: null,
    sigAspect: 2.6,
    placements: [], // { pageIndex, xNorm, yNorm, wNorm, hNorm, imageDataUrl, caption }
  };

  const padCanvas = $('sign-pad-canvas');
  const padCtx = padCanvas.getContext('2d');
  padCtx.lineCap = 'round';
  padCtx.lineJoin = 'round';
  padCtx.lineWidth = 3.2;

  function padPos(evt) {
    const rect = padCanvas.getBoundingClientRect();
    return {
      x: ((evt.clientX - rect.left) / rect.width) * padCanvas.width,
      y: ((evt.clientY - rect.top) / rect.height) * padCanvas.height,
    };
  }

  padCanvas.addEventListener('pointerdown', (e) => {
    signState.drawing = true;
    signState.hasDrawn = true;
    padCanvas.setPointerCapture(e.pointerId);
    const pt = padPos(e);
    padCtx.strokeStyle = signState.inkColor;
    padCtx.beginPath();
    padCtx.moveTo(pt.x, pt.y);
  });
  padCanvas.addEventListener('pointermove', (e) => {
    if (!signState.drawing) return;
    const pt = padPos(e);
    padCtx.lineTo(pt.x, pt.y);
    padCtx.stroke();
  });
  padCanvas.addEventListener('pointerup', () => {
    if (signState.drawing) {
      signState.drawing = false;
      signState.sigDataUrl = padCanvas.toDataURL('image/png');
      signState.sigAspect = padCanvas.width / padCanvas.height;
    }
  });

  $('btn-sign-clear-pad').addEventListener('click', () => {
    padCtx.clearRect(0, 0, padCanvas.width, padCanvas.height);
    signState.hasDrawn = false;
    signState.sigDataUrl = null;
    signState.placements = [];
    renderSignOverlay();
  });

  document.querySelectorAll('.sign-color-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      signState.inkColor = btn.dataset.ink;
      document.querySelectorAll('.sign-color-btn').forEach((b) => (b.style.borderColor = ''));
      btn.style.borderColor = signState.inkColor;
    });
  });

  $('btn-sign-use-pad').addEventListener('click', () => {
    if (!signState.hasDrawn) {
      showToast('Gambar tanda tangan terlebih dahulu di kotak putih.', 'warning');
      return;
    }
    signState.sigDataUrl = padCanvas.toDataURL('image/png');
    signState.sigAspect = padCanvas.width / padCanvas.height;
    showToast('Tanda tangan siap! Klik di halaman PDF sebelah kanan untuk menempatkan.', 'success');
  });

  $('btn-sign-upload-img').addEventListener('click', async () => {
    const imgPath = await window.pdfApi.pickSingleImage();
    if (!imgPath) return;
    const dataUrl = await window.pdfApi.readImageDataUrl(imgPath);
    if (!dataUrl) return;
    const img = new Image();
    img.onload = () => {
      signState.sigDataUrl = dataUrl;
      signState.sigAspect = Math.max(0.4, img.width / Math.max(1, img.height));
      padCtx.clearRect(0, 0, padCanvas.width, padCanvas.height);
      const scale = Math.min((padCanvas.width - 20) / img.width, (padCanvas.height - 20) / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      padCtx.drawImage(img, (padCanvas.width - dw) / 2, (padCanvas.height - dh) / 2, dw, dh);
      signState.hasDrawn = true;
      showToast('Gambar tanda tangan dimuat! Klik halaman PDF untuk menempatkannya.', 'success');
    };
    img.src = dataUrl;
  });

  $('sign-width-range').addEventListener('input', () => {
    $('sign-width-val').textContent = $('sign-width-range').value;
    const cur = signState.placements.find((p) => p.pageIndex === signState.pageIndex);
    if (cur) {
      const imgEl = $('sign-page-stage').querySelector('img.stage-page-img');
      const rect = imgEl ? imgEl.getBoundingClientRect() : { width: 595, height: 842 };
      const pageAspect = rect.width / Math.max(1, rect.height);
      cur.wNorm = Number($('sign-width-range').value) / 100;
      cur.hNorm = (cur.wNorm * pageAspect) / signState.sigAspect;
      renderSignOverlay();
    }
  });

  async function renderSignPage() {
    if (!signState.filePath) return;
    const res = await window.pdfApi.renderPagePreview({
      filePath: signState.filePath,
      password: $('sign-pw').value || '',
      pageIndex: signState.pageIndex,
      scale: 1.3,
    });
    if (!res.ok) {
      $('sign-page-stage').innerHTML = `<div style="padding:48px; color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }
    signState.pageCount = res.pageCount;
    $('sign-page-label').textContent = `Hal ${signState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-sign-prev').disabled = signState.pageIndex <= 0;
    $('btn-sign-next').disabled = signState.pageIndex >= res.pageCount - 1;
    $('sign-page-stage').innerHTML = `<img class="stage-page-img" src="${res.dataUrl}" alt="Halaman PDF" />`;
    renderSignOverlay();
  }

  function renderSignOverlay() {
    const stage = $('sign-page-stage');
    stage.querySelectorAll('.sign-overlay-box').forEach((n) => n.remove());

    const pagePlacements = signState.placements.filter((p) => p.pageIndex === signState.pageIndex);
    for (const pl of pagePlacements) {
      const box = document.createElement('div');
      box.className = 'sign-overlay-box';
      box.style.left = `${pl.xNorm * 100}%`;
      box.style.top = `${pl.yNorm * 100}%`;
      box.style.width = `${pl.wNorm * 100}%`;
      box.style.height = `${pl.hNorm * 100}%`;
      box.innerHTML = `<img src="${pl.imageDataUrl}" alt="Tanda tangan" />${pl.caption ? `<div class="sign-overlay-caption">${escapeHtml(pl.caption)}</div>` : ''}`;
      stage.appendChild(box);
    }

    $('sign-placements-info').textContent =
      signState.placements.length > 0
        ? `${signState.placements.length} tanda tangan ditempatkan. Klik area lain pada halaman untuk memindahkan posisi.`
        : 'Gambar tanda tangan di atas, lalu klik titik mana saja pada halaman PDF di sebelah kanan.';
  }

  $('sign-page-stage').addEventListener('click', (e) => {
    if (!signState.filePath) return;
    if (!signState.sigDataUrl) {
      showToast('Gambar atau unggah tanda tangan terlebih dahulu.', 'warning');
      return;
    }
    const imgEl = $('sign-page-stage').querySelector('img.stage-page-img');
    if (!imgEl) return;
    const rect = imgEl.getBoundingClientRect();
    const wNorm = Number($('sign-width-range').value) / 100;
    const pageAspect = rect.width / Math.max(1, rect.height);
    const hNorm = (wNorm * pageAspect) / signState.sigAspect;
    const clickX = (e.clientX - rect.left) / rect.width;
    const clickY = (e.clientY - rect.top) / rect.height;
    const xNorm = Math.max(0, Math.min(1 - wNorm, clickX - wNorm / 2));
    const yNorm = Math.max(0, Math.min(1 - hNorm, clickY - hNorm / 2));

    // Replace placement on current page for clean positioning
    signState.placements = signState.placements.filter((p) => p.pageIndex !== signState.pageIndex);
    signState.placements.push({
      pageIndex: signState.pageIndex,
      xNorm,
      yNorm,
      wNorm,
      hNorm,
      imageDataUrl: signState.sigDataUrl,
      caption: $('sign-caption').value.trim(),
    });
    renderSignOverlay();
  });

  async function loadSignPdfFile(file, presetPassword = '') {
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    signState.filePath = file;
    signState.pageIndex = 0;
    signState.placements = [];
    $('sign-file-name').textContent = `${fileBaseName(file)} (${info.pageCount ? `${info.pageCount} hal` : ''})`;
    $('sign-file-name').style.color = 'var(--text-primary)';
    $('sign-pw').value = presetPassword || '';
    $('sign-pw').classList.toggle('hidden', !info.needsUserPassword);
    $('sign-result').innerHTML = '';
    if (!info.needsUserPassword || presetPassword) await renderSignPage();
  }

  async function pickSignPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (file) await loadSignPdfFile(file);
  }

  window.pdfStudio.openInSign = async (filePath, password = '') => {
    window.pdfStudio.switchView('sign');
    await loadSignPdfFile(filePath, password);
  };

  $('btn-sign-pick').addEventListener('click', pickSignPdf);
  $('btn-sign-change').addEventListener('click', pickSignPdf);
  $('sign-pw').addEventListener('change', renderSignPage);
  $('btn-sign-prev').addEventListener('click', () => {
    if (signState.pageIndex > 0) {
      signState.pageIndex--;
      renderSignPage();
    }
  });
  $('btn-sign-next').addEventListener('click', () => {
    if (signState.pageIndex < signState.pageCount - 1) {
      signState.pageIndex++;
      renderSignPage();
    }
  });

  $('btn-sign-save').addEventListener('click', async () => {
    if (!signState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    if (signState.placements.length === 0) {
      showToast('Klik pada halaman PDF sebelah kanan untuk menempatkan tanda tangan terlebih dahulu.', 'warning');
      return;
    }
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(signState.filePath)}_signed.pdf`);
    if (!savePath) return;

    const btn = $('btn-sign-save');
    btn.disabled = true;
    btn.textContent = 'Menyimpan...';
    try {
      const res = await window.pdfApi.signPdf({
        filePath: signState.filePath,
        password: $('sign-pw').value || '',
        placements: signState.placements.map((p) => ({ ...p, caption: $('sign-caption').value.trim() || p.caption })),
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('sign-result', {
          title: `Tanda Tangan Berhasil Ditempelkan (${res.placementCount} Lokasi)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: 'Ditandatangani',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF bertanda tangan berhasil disimpan!', 'success');
      } else {
        showToast(res.error || 'Gagal menyimpan tanda tangan.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Simpan PDF';
    }
  });

  // =========================================================================
  // 10. EDIT & SANITIZE METADATA
  // =========================================================================
  const metaState = { filePath: null };

  async function populateMetaFields(file, password = '') {
    const info = password ? await window.pdfApi.verifyPdf(file, password) : await window.pdfApi.inspectPdf(file);
    const m = info.metadata || {};
    $('meta-title').value = m.title || '';
    $('meta-author').value = m.author || '';
    $('meta-subject').value = m.subject || '';
    $('meta-keywords').value = m.keywords || '';
    $('meta-creator').value = m.creator || '';
    $('meta-producer').value = m.producer || '';
    return info;
  }

  async function pickMetaPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    metaState.filePath = file;
    $('meta-pw').value = '';
    const info = await populateMetaFields(file);
    $('meta-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)})`;
    $('meta-file-name').style.color = 'var(--text-primary)';
    $('meta-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('meta-result').innerHTML = '';
  }

  $('meta-pw').addEventListener('change', async () => {
    if (metaState.filePath && $('meta-pw').value) {
      await populateMetaFields(metaState.filePath, $('meta-pw').value);
    }
  });

  $('btn-meta-pick').addEventListener('click', pickMetaPdf);
  $('btn-meta-change').addEventListener('click', pickMetaPdf);

  async function saveMetadata(mode) {
    if (!metaState.filePath) {
      showToast('Pilih file PDF terlebih dahulu.', 'warning');
      return;
    }
    const suffix = mode === 'sanitize' ? '_sanitized.pdf' : '_metadata.pdf';
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(metaState.filePath)}${suffix}`);
    if (!savePath) return;

    const res = await window.pdfApi.editMetadata({
      filePath: metaState.filePath,
      password: $('meta-pw').value || '',
      mode,
      metadata: {
        title: $('meta-title').value,
        author: $('meta-author').value,
        subject: $('meta-subject').value,
        keywords: $('meta-keywords').value,
        creator: $('meta-creator').value,
        producer: $('meta-producer').value,
      },
      outputPath: savePath,
    });

    if (res.ok) {
      if (mode === 'sanitize') {
        ['meta-title', 'meta-author', 'meta-subject', 'meta-keywords', 'meta-creator', 'meta-producer'].forEach(
          (id) => ($(id).value = '')
        );
      }
      renderResultBanner('meta-result', {
        title: mode === 'sanitize' ? 'Seluruh Metadata & XMP Berhasil Dibersihkan' : 'Metadata PDF Berhasil Diperbarui',
        subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({
        kind: 'pdf',
        badgeText: mode === 'sanitize' ? 'Sanitasi Info' : 'Edit Metadata',
        fileName: res.outputFileName,
        outputPath: res.outputPath,
        outputSize: res.outputSize,
      });
      showToast(mode === 'sanitize' ? 'Metadata sensitif telah disanitasi!' : 'Metadata berhasil disimpan!', 'success');
    } else {
      showToast(res.error || 'Gagal menyimpan metadata.', 'error');
    }
  }

  $('btn-meta-save').addEventListener('click', () => saveMetadata('update'));
  $('btn-meta-sanitize').addEventListener('click', () => saveMetadata('sanitize'));
})();
