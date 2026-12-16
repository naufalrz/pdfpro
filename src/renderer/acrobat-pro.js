(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { showToast, pushHistory, formatBytes, escapeHtml, runVerification } = window.pdfStudio;

  function fileBaseName(p) {
    return (p || '').split(/[\\/]/).pop();
  }
  function stripExt(p) {
    return fileBaseName(p).replace(/\.[^.]+$/, '');
  }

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
        <div style="display:flex; gap:6px; flex-shrink:0; flex-wrap:wrap;">
          ${isPdf ? `<button class="btn btn-sm" data-ap-reader="${escapeHtml(outputPath)}">Baca</button>` : ''}
          ${isPdf ? `<button class="btn btn-sm" data-ap-verify="${escapeHtml(outputPath)}">Verifikasi</button>` : ''}
          <button class="btn btn-sm btn-primary" data-ap-open="${escapeHtml(outputPath)}">Buka</button>
          <button class="btn btn-sm" data-ap-folder="${escapeHtml(outputPath)}">Explorer</button>
        </div>
      </div>`;
    el.querySelector('[data-ap-open]')?.addEventListener('click', (e) => window.pdfApi.openPath(e.currentTarget.dataset.apOpen));
    el.querySelector('[data-ap-folder]')?.addEventListener('click', (e) => window.pdfApi.showInFolder(e.currentTarget.dataset.apFolder));
    el.querySelector('[data-ap-verify]')?.addEventListener('click', (e) => runVerification(e.currentTarget.dataset.apVerify));
    el.querySelector('[data-ap-reader]')?.addEventListener('click', (e) => window.pdfStudio.openInReader?.(e.currentTarget.dataset.apReader));
  }

  function wireSubtabs(containerId, attr, panelPrefix) {
    document.querySelectorAll(`#${containerId} .subtab-btn`).forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset[attr];
        document.querySelectorAll(`#${containerId} .subtab-btn`).forEach((b) => {
          b.classList.toggle('active', b === btn);
          const k = b.dataset[attr];
          $(`${panelPrefix}-${k}`)?.classList.toggle('hidden', k !== target);
        });
      });
    });
  }

  wireSubtabs('pagetools-subtabs', 'pttab', 'pt-panel');
  wireSubtabs('review-subtabs', 'revtab', 'rev-panel');
  wireSubtabs('digisign-subtabs', 'dstab', 'ds-panel');
  wireSubtabs('prod-subtabs', 'prodtab', 'prod-panel');

  // =========================================================================
  // 1. OFFLINE OCR PDF SCAN (VIEW 14)
  // =========================================================================
  const ocrState = { filePath: null, lastOutputPath: null };

  async function pickOcrPdf() {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    ocrState.filePath = file;
    $('ocr-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('ocr-file-name').style.color = 'var(--text-primary)';
    $('ocr-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('ocr-result').innerHTML = '';
    $('ocr-text-card').classList.add('hidden');
  }
  $('btn-ocr-pick')?.addEventListener('click', pickOcrPdf);
  $('btn-ocr-change')?.addEventListener('click', pickOcrPdf);

  window.pdfApi.onOcrProgress?.((prog) => {
    const wrap = $('ocr-progress-wrap');
    if (!wrap) return;
    wrap.classList.remove('hidden');
    $('ocr-progress-label').textContent = `Membaca teks OCR halaman ${prog.pageNumber} (${prog.current}/${prog.total})...`;
    $('ocr-progress-pct').textContent = `${prog.percent}%`;
    $('ocr-progress-fill').style.width = `${prog.percent}%`;
  });

  $('btn-ocr-run')?.addEventListener('click', async () => {
    if (!ocrState.filePath) return showToast('Pilih file PDF scan terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(ocrState.filePath)}_ocr.pdf`);
    if (!savePath) return;

    const btn = $('btn-ocr-run');
    btn.disabled = true;
    btn.textContent = 'Menjalankan OCR Offline...';
    $('ocr-progress-wrap').classList.remove('hidden');
    $('ocr-progress-label').textContent = 'Memuat mesin OCR offline...';
    $('ocr-progress-pct').textContent = '5%';
    $('ocr-progress-fill').style.width = '5%';

    try {
      const res = await window.pdfApi.runOcrPdf({
        filePath: ocrState.filePath,
        password: $('ocr-pw').value || '',
        language: $('ocr-lang').value,
        dpi: Number($('ocr-dpi').value) || 220,
        pageRange: $('ocr-range').value.trim(),
        outputPath: savePath,
      });
      if (res.ok) {
        ocrState.lastOutputPath = res.outputPath;
        renderResultBanner('ocr-result', {
          title: `OCR Selesai! (${res.totalWords} kata dikenali • Akurasi ~${res.avgConfidence}%)`,
          subtitle: `${res.pagesProcessed} halaman diproses • Ukuran ${formatBytes(res.outputSize)} — sekarang bisa Ctrl+F & Edit Teks!`,
          outputPath: res.outputPath,
        });
        $('ocr-extracted-text').value = res.extractedText || '';
        $('ocr-text-card').classList.remove('hidden');
        pushHistory({
          kind: 'ocr',
          badgeText: 'OCR PDF Scan',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast(`OCR selesai: ${res.totalWords} kata berhasil ditanam ke PDF!`, 'success');
      } else {
        showToast(res.error || 'Gagal menjalankan OCR.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Jalankan OCR & Simpan PDF';
      $('ocr-progress-wrap').classList.add('hidden');
    }
  });

  $('btn-ocr-copy-text')?.addEventListener('click', async () => {
    const txt = $('ocr-extracted-text').value;
    if (!txt) return;
    await navigator.clipboard.writeText(txt);
    showToast('Teks hasil OCR disalin ke clipboard.', 'success');
  });
  $('btn-ocr-open-editor')?.addEventListener('click', () => {
    if (ocrState.lastOutputPath) window.pdfStudio.openInEditor?.(ocrState.lastOutputPath);
  });
  $('btn-ocr-open-reader')?.addEventListener('click', () => {
    if (ocrState.lastOutputPath) window.pdfStudio.openInReader?.(ocrState.lastOutputPath);
  });

  // =========================================================================
  // 2. INTERACTIVE PDF FORMS — ACROFORM (VIEW 15)
  // =========================================================================
  const formState = {
    filePath: null,
    password: '',
    pageIndex: 0,
    pageCount: 0,
    activeMode: 'fill', // 'fill' | 'create'
    existingFields: [],
    updatesMap: new Map(), // uid -> { pageIndex, widgetIndex, kind, value }
    newFields: [],
  };

  document.querySelectorAll('#form-mode-tabs .subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      formState.activeMode = btn.dataset.formtab;
      document.querySelectorAll('#form-mode-tabs .subtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('form-panel-fill').classList.toggle('hidden', formState.activeMode !== 'fill');
      $('form-panel-create').classList.toggle('hidden', formState.activeMode !== 'create');
    });
  });

  $('form-new-kind')?.addEventListener('change', () => {
    $('form-new-opts-wrap').classList.toggle('hidden', $('form-new-kind').value !== 'dropdown');
  });

  function renderFormFieldsList() {
    $('form-existing-count').textContent = String(formState.existingFields.length);
    const list = $('form-fields-list');
    if (!formState.filePath) {
      list.innerHTML = '<div style="font-size:12.5px; color:var(--text-muted);">Pilih file PDF untuk membaca kolom formulir.</div>';
      return;
    }
    if (formState.existingFields.length === 0) {
      list.innerHTML = '<div style="font-size:12.5px; color:var(--text-muted);">Dokumen ini belum memiliki kolom formulir interaktif. Klik tab <strong>Buat Kolom Baru</strong> untuk menambahkan kolom teks/checkbox/dropdown!</div>';
      return;
    }
    list.innerHTML = '';
    formState.existingFields.forEach((f) => {
      const wrap = document.createElement('div');
      wrap.className = 'field';
      const cur = formState.updatesMap.has(f.uid) ? formState.updatesMap.get(f.uid).value : f.value;
      const lbl = `<label>${escapeHtml(f.label || f.name)} <span class="badge badge-neutral" style="font-size:10px;">Hal ${f.pageIndex + 1} • ${escapeHtml(f.kind)}</span></label>`;
      if (f.kind === 'checkbox' || f.kind === 'radio') {
        wrap.innerHTML = `${lbl}<label class="check-toggle"><input type="checkbox" ${cur ? 'checked' : ''} /> Centang / Aktifkan</label>`;
        wrap.querySelector('input').addEventListener('change', (e) => {
          formState.updatesMap.set(f.uid, { pageIndex: f.pageIndex, widgetIndex: f.widgetIndex, kind: f.kind, value: e.target.checked });
        });
      } else if (f.kind === 'dropdown' || f.kind === 'listbox') {
        const optsHtml = (f.options || []).map((o) => `<option value="${escapeHtml(o)}" ${String(o) === String(cur) ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
        wrap.innerHTML = `${lbl}<select class="select">${optsHtml}</select>`;
        wrap.querySelector('select').addEventListener('change', (e) => {
          formState.updatesMap.set(f.uid, { pageIndex: f.pageIndex, widgetIndex: f.widgetIndex, kind: f.kind, value: e.target.value });
        });
      } else {
        wrap.innerHTML = `${lbl}<input type="text" class="input" value="${escapeHtml(cur)}" placeholder="Ketik isi kolom..." />`;
        wrap.querySelector('input').addEventListener('input', (e) => {
          formState.updatesMap.set(f.uid, { pageIndex: f.pageIndex, widgetIndex: f.widgetIndex, kind: f.kind, value: e.target.value });
        });
      }
      list.appendChild(wrap);
    });
  }

  function renderNewFieldsList() {
    $('form-new-count').textContent = String(formState.newFields.length);
    const box = $('form-new-list');
    if (formState.newFields.length === 0) {
      box.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Belum ada kolom baru diletakkan.</div>';
      return;
    }
    box.innerHTML = formState.newFields
      .map(
        (nf, idx) => `
      <div class="item-mini-row">
        <div><strong>${escapeHtml(nf.name)}</strong> <span class="badge badge-success">${escapeHtml(nf.kind)}</span> <span style="color:var(--text-muted);">Hal ${nf.pageIndex + 1}</span></div>
        <button class="btn btn-sm btn-danger-ghost" data-del-nf="${idx}" type="button">&times;</button>
      </div>`
      )
      .join('');
    box.querySelectorAll('[data-del-nf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        formState.newFields.splice(Number(btn.dataset.delNf), 1);
        renderNewFieldsList();
        renderFormStageOverlays();
      });
    });
  }

  function renderFormStageOverlays() {
    const stage = $('form-page-stage');
    stage.querySelectorAll('.field-pin-box').forEach((n) => n.remove());
    formState.existingFields
      .filter((f) => f.pageIndex === formState.pageIndex)
      .forEach((f) => {
        const div = document.createElement('div');
        div.className = 'field-pin-box';
        div.style.left = `${(f.xNorm * 100).toFixed(2)}%`;
        div.style.top = `${(f.yNorm * 100).toFixed(2)}%`;
        div.style.width = `${(f.wNorm * 100).toFixed(2)}%`;
        div.style.height = `${(f.hNorm * 100).toFixed(2)}%`;
        div.textContent = f.name;
        stage.appendChild(div);
      });
    formState.newFields
      .filter((f) => f.pageIndex === formState.pageIndex)
      .forEach((f) => {
        const div = document.createElement('div');
        div.className = 'field-pin-box new-field';
        div.style.left = `${(f.xNorm * 100).toFixed(2)}%`;
        div.style.top = `${(f.yNorm * 100).toFixed(2)}%`;
        div.style.width = `${(f.wNorm * 100).toFixed(2)}%`;
        div.style.height = `${(f.hNorm * 100).toFixed(2)}%`;
        div.textContent = `+ ${f.name}`;
        stage.appendChild(div);
      });
  }

  async function renderFormPage() {
    if (!formState.filePath) return;
    const stage = $('form-page-stage');
    const res = await window.pdfApi.renderPagePreview({
      filePath: formState.filePath,
      password: $('form-pw').value || '',
      pageIndex: formState.pageIndex,
      scale: 1.4,
    });
    if (!res.ok) {
      stage.innerHTML = `<div style="padding:40px; color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }
    formState.pageCount = res.pageCount;
    $('form-page-label').textContent = `Hal ${formState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-form-prev').disabled = formState.pageIndex <= 0;
    $('btn-form-next').disabled = formState.pageIndex >= res.pageCount - 1;
    stage.innerHTML = `<img class="stage-img" src="${res.dataUrl}" alt="Halaman Formulir" />`;
    renderFormStageOverlays();
  }

  async function loadFormPdf(file) {
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    formState.filePath = file;
    formState.pageIndex = 0;
    formState.updatesMap.clear();
    formState.newFields = [];
    $('form-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('form-file-name').style.color = 'var(--text-primary)';
    $('form-pw').classList.toggle('hidden', !info.needsUserPassword);
    $('form-result').innerHTML = '';

    const insp = await window.pdfApi.inspectFormFields({ filePath: file, password: $('form-pw').value || '' });
    formState.existingFields = insp.ok ? insp.fields || [] : [];
    renderFormFieldsList();
    renderNewFieldsList();
    await renderFormPage();
  }

  $('btn-form-pick')?.addEventListener('click', async () => loadFormPdf(await window.pdfApi.pickSinglePdf()));
  $('btn-form-change')?.addEventListener('click', async () => loadFormPdf(await window.pdfApi.pickSinglePdf()));
  $('btn-form-prev')?.addEventListener('click', () => { if (formState.pageIndex > 0) { formState.pageIndex--; renderFormPage(); } });
  $('btn-form-next')?.addEventListener('click', () => { if (formState.pageIndex < formState.pageCount - 1) { formState.pageIndex++; renderFormPage(); } });

  $('form-page-stage')?.addEventListener('click', (e) => {
    if (!formState.filePath || formState.activeMode !== 'create') return;
    const img = $('form-page-stage').querySelector('img.stage-img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const xNorm = Math.max(0, Math.min(0.9, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0, Math.min(0.92, (e.clientY - rect.top) / rect.height));
    const kind = $('form-new-kind').value;
    const rawName = $('form-new-name').value.trim();
    const name = rawName || `Kolom_${formState.newFields.length + 1}`;
    const defVal = $('form-new-default').value;
    const opts = $('form-new-opts').value.split(',').map((s) => s.trim()).filter(Boolean);

    formState.newFields.push({
      pageIndex: formState.pageIndex,
      kind,
      name,
      value: kind === 'checkbox' ? Boolean(defVal) : defVal,
      options: kind === 'dropdown' ? (opts.length ? opts : ['Pilihan 1', 'Pilihan 2']) : [],
      xNorm,
      yNorm,
      wNorm: kind === 'checkbox' ? 0.036 : 0.3,
      hNorm: kind === 'checkbox' ? 0.026 : 0.038,
    });
    $('form-new-name').value = '';
    renderNewFieldsList();
    renderFormStageOverlays();
    showToast(`Kolom "${name}" (${kind}) ditambahkan pada Hal ${formState.pageIndex + 1}.`, 'info');
  });

  $('btn-form-save')?.addEventListener('click', async () => {
    if (!formState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(formState.filePath)}_form.pdf`);
    if (!savePath) return;

    const btn = $('btn-form-save');
    btn.disabled = true;
    btn.textContent = 'Menyimpan Formulir...';
    try {
      const res = await window.pdfApi.fillAndCreateFormFields({
        filePath: formState.filePath,
        password: $('form-pw').value || '',
        updates: Array.from(formState.updatesMap.values()),
        newFields: formState.newFields,
        flatten: $('form-flatten-chk').checked,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('form-result', {
          title: `Formulir PDF Berhasil Disimpan${res.flattened ? ' (Flattened)' : ''}`,
          subtitle: `${res.updatedCount} diisi • ${res.createdCount} kolom baru dibuat • ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'form',
          badgeText: 'Formulir PDF',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Formulir PDF berhasil disimpan!', 'success');
      } else {
        showToast(res.error || 'Gagal menyimpan formulir.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Simpan Formulir PDF';
    }
  });

  // =========================================================================
  // 3. COMPARE 2 PDFs (VIEW 16)
  // =========================================================================
  const cmpState = { filePathA: null, filePathB: null, data: null, pageIdx: 0 };

  $('btn-cmp-pick-a')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    cmpState.filePathA = f;
    $('cmp-file-a').textContent = fileBaseName(f);
    $('cmp-file-a').style.color = 'var(--text-primary)';
  });
  $('btn-cmp-pick-b')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    cmpState.filePathB = f;
    $('cmp-file-b').textContent = fileBaseName(f);
    $('cmp-file-b').style.color = 'var(--text-primary)';
  });

  function renderComparePage() {
    if (!cmpState.data || !cmpState.data.pages?.length) return;
    const pages = cmpState.data.pages;
    const pg = pages[cmpState.pageIdx];
    $('cmp-page-indicator').textContent = `Hal ${pg.pageNumber} / ${pages.length}`;
    $('btn-cmp-prev').disabled = cmpState.pageIdx <= 0;
    $('btn-cmp-next').disabled = cmpState.pageIdx >= pages.length - 1;
    $('cmp-page-status').innerHTML = pg.hasChanges
      ? `Halaman ${pg.pageNumber} — <span style="color:var(--danger);">+${pg.addedCount} ditambah / -${pg.removedCount} dihapus</span>`
      : `Halaman ${pg.pageNumber} — <span style="color:var(--success);">Identik</span>`;
    $('cmp-visual-pct').textContent = `${pg.visualDiffPercent}% berbeda`;
    $('cmp-img-a').innerHTML = pg.imgADataUrl ? `<img src="${pg.imgADataUrl}" alt="Dokumen Lama" />` : '<span style="color:var(--text-muted); font-size:12px;">Halaman tidak ada</span>';
    $('cmp-img-b').innerHTML = pg.imgBDataUrl ? `<img src="${pg.imgBDataUrl}" alt="Dokumen Baru" />` : '<span style="color:var(--text-muted); font-size:12px;">Halaman tidak ada</span>';
    $('cmp-img-diff').innerHTML = pg.diffDataUrl ? `<img src="${pg.diffDataUrl}" alt="Sorotan Perbedaan" />` : '<span style="color:var(--text-muted); font-size:12px;">Jumlah halaman berbeda</span>';

    const diffBox = $('cmp-text-diffs');
    if (!pg.textDiff || pg.textDiff.length === 0) {
      diffBox.innerHTML = '<div style="font-size:12px; color:var(--success); padding:6px;">Tidak ada perbedaan teks pada halaman ini.</div>';
    } else {
      diffBox.innerHTML = pg.textDiff
        .map((d) => `<div class="diff-line ${d.type}">${d.type === 'added' ? '+ ' : '- '}${escapeHtml(d.text)}</div>`)
        .join('');
    }
  }

  $('btn-cmp-prev')?.addEventListener('click', () => { if (cmpState.pageIdx > 0) { cmpState.pageIdx--; renderComparePage(); } });
  $('btn-cmp-next')?.addEventListener('click', () => { if (cmpState.data && cmpState.pageIdx < cmpState.data.pages.length - 1) { cmpState.pageIdx++; renderComparePage(); } });

  $('btn-cmp-run')?.addEventListener('click', async () => {
    if (!cmpState.filePathA || !cmpState.filePathB) {
      return showToast('Pilih kedua file PDF (Dokumen Lama A & Baru B) terlebih dahulu.', 'warning');
    }
    const btn = $('btn-cmp-run');
    btn.disabled = true;
    btn.textContent = 'Membandingkan...';
    try {
      const res = await window.pdfApi.comparePdfs({ filePathA: cmpState.filePathA, filePathB: cmpState.filePathB });
      if (!res.ok) return showToast(res.error || 'Gagal membandingkan PDF.', 'error');
      cmpState.data = res;
      cmpState.pageIdx = 0;
      $('btn-cmp-export').disabled = false;
      $('cmp-stage-card').classList.remove('hidden');
      const sum = $('cmp-summary-bar');
      sum.classList.remove('hidden');
      sum.innerHTML = res.identical
        ? `<div class="result-card"><div><strong style="color:var(--success);">Kedua Dokumen 100% Identik!</strong><div style="font-size:12.5px; color:var(--text-secondary);">Tidak ditemukan perbedaan teks maupun piksel visual di seluruh ${res.pagesA} halaman.</div></div></div>`
        : `<div class="cert-summary-card invalid"><strong>Ditemukan Perubahan Antar Versi!</strong><div>Teks: <strong>+${res.totalAdded}</strong> baris ditambah, <strong>-${res.totalRemoved}</strong> baris dihapus &bull; Visual: <strong>${res.visualChangedPages}</strong> dari ${Math.max(res.pagesA, res.pagesB)} halaman berubah.</div></div>`;
      renderComparePage();
      showToast('Perbandingan 2 PDF selesai!', 'success');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Bandingkan Sekarang';
    }
  });

  $('btn-cmp-export')?.addEventListener('click', async () => {
    if (!cmpState.filePathA || !cmpState.filePathB) return;
    const outHtml = await window.pdfApi.pickSaveHtmlPath(`perbandingan_${stripExt(cmpState.filePathA)}_vs_${stripExt(cmpState.filePathB)}.html`);
    if (!outHtml) return;
    const res = await window.pdfApi.comparePdfs({
      filePathA: cmpState.filePathA,
      filePathB: cmpState.filePathB,
      exportReportPath: outHtml,
    });
    if (res.ok && res.reportPath) {
      renderResultBanner('cmp-export-result', {
        title: 'Laporan Perbandingan HTML Berhasil Diekspor',
        subtitle: `${res.fileNameA} vs ${res.fileNameB}`,
        outputPath: res.reportPath,
        isPdf: false,
      });
      showToast('Laporan perbandingan HTML tersimpan!', 'success');
    }
  });

  // =========================================================================
  // 4. CROP PAGES, HEADER/FOOTER 6-ZONE, & FLATTEN PDF (VIEW 17)
  // =========================================================================
  // 4A. Crop
  const cropState = { filePath: null, pageIndex: 0, pageCount: 0, dragStart: null };

  function updateCropOverlay() {
    const l = Number($('crop-left').value) || 0;
    const r = Number($('crop-right').value) || 0;
    const t = Number($('crop-top').value) || 0;
    const b = Number($('crop-bottom').value) || 0;
    $('crop-left-v').textContent = l;
    $('crop-right-v').textContent = r;
    $('crop-top-v').textContent = t;
    $('crop-bottom-v').textContent = b;
    const rectEl = $('crop-stage').querySelector('.crop-overlay-rect');
    if (rectEl) {
      rectEl.style.left = `${l}%`;
      rectEl.style.top = `${t}%`;
      rectEl.style.width = `${Math.max(5, 100 - l - r)}%`;
      rectEl.style.height = `${Math.max(5, 100 - t - b)}%`;
    }
  }

  ['crop-left', 'crop-right', 'crop-top', 'crop-bottom'].forEach((id) => {
    $(id)?.addEventListener('input', updateCropOverlay);
  });
  $('crop-scope')?.addEventListener('change', () => {
    $('crop-range-wrap').classList.toggle('hidden', $('crop-scope').value !== 'custom');
  });

  async function renderCropPage() {
    if (!cropState.filePath) return;
    const stage = $('crop-stage');
    const res = await window.pdfApi.renderPagePreview({
      filePath: cropState.filePath,
      password: $('crop-pw').value || '',
      pageIndex: cropState.pageIndex,
      scale: 1.4,
    });
    if (!res.ok) return;
    cropState.pageCount = res.pageCount;
    $('crop-page-label').textContent = `Hal ${cropState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-crop-prev').disabled = cropState.pageIndex <= 0;
    $('btn-crop-next').disabled = cropState.pageIndex >= res.pageCount - 1;
    stage.innerHTML = `<img class="stage-img" src="${res.dataUrl}" alt="Pratinjau Crop" /><div class="crop-overlay-rect"></div>`;
    updateCropOverlay();
  }

  $('btn-crop-pick')?.addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    cropState.filePath = file;
    cropState.pageIndex = 0;
    $('crop-file-name').textContent = `${fileBaseName(file)} (${info.pageCount || '?'} hal)`;
    $('crop-file-name').style.color = 'var(--text-primary)';
    $('crop-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('crop-result').innerHTML = '';
    await renderCropPage();
  });
  $('btn-crop-prev')?.addEventListener('click', () => { if (cropState.pageIndex > 0) { cropState.pageIndex--; renderCropPage(); } });
  $('btn-crop-next')?.addEventListener('click', () => { if (cropState.pageIndex < cropState.pageCount - 1) { cropState.pageIndex++; renderCropPage(); } });

  // Drag-to-draw crop box on stage
  $('crop-stage')?.addEventListener('mousedown', (e) => {
    const img = $('crop-stage').querySelector('img.stage-img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    cropState.dragStart = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
      rect,
    };
  });
  window.addEventListener('mousemove', (e) => {
    if (!cropState.dragStart) return;
    const { x: x0, y: y0, rect } = cropState.dragStart;
    const x1 = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y1 = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const l = Math.round(Math.min(x0, x1) * 100);
    const r = Math.round((1 - Math.max(x0, x1)) * 100);
    const t = Math.round(Math.min(y0, y1) * 100);
    const b = Math.round((1 - Math.max(y0, y1)) * 100);
    if (100 - l - r >= 10 && 100 - t - b >= 10) {
      $('crop-left').value = Math.min(45, l);
      $('crop-right').value = Math.min(45, r);
      $('crop-top').value = Math.min(45, t);
      $('crop-bottom').value = Math.min(45, b);
      updateCropOverlay();
    }
  });
  window.addEventListener('mouseup', () => { cropState.dragStart = null; });

  $('btn-crop-save')?.addEventListener('click', async () => {
    if (!cropState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(cropState.filePath)}_cropped.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.cropPdfPages({
      filePath: cropState.filePath,
      password: $('crop-pw').value || '',
      cropNorm: {
        left: (Number($('crop-left').value) || 0) / 100,
        top: (Number($('crop-top').value) || 0) / 100,
        right: 1 - (Number($('crop-right').value) || 0) / 100,
        bottom: 1 - (Number($('crop-bottom').value) || 0) / 100,
      },
      pageScope: $('crop-scope').value,
      currentPageIndex: cropState.pageIndex,
      pageRange: $('crop-range').value.trim(),
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('crop-result', {
        title: `Berhasil Memotong ${res.croppedPages} Halaman`,
        subtitle: `Ukuran ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'crop', badgeText: 'Potong Halaman', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('Halaman PDF berhasil dipotong!', 'success');
    } else {
      showToast(res.error || 'Gagal memotong halaman.', 'error');
    }
  });

  // 4B. Header & Footer 6-Zone
  const hfState = { filePath: null, lastFocusedInput: null };
  ['hf-hl', 'hf-hc', 'hf-hr', 'hf-fl', 'hf-fc', 'hf-fr'].forEach((id) => {
    $(id)?.addEventListener('focus', (e) => { hfState.lastFocusedInput = e.target; });
  });
  document.querySelectorAll('.hf-token-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const target = hfState.lastFocusedInput || $('hf-fr');
      target.value = `${target.value}${target.value ? ' ' : ''}${chip.dataset.token}`;
      target.focus();
    });
  });

  // Populate Windows fonts into Header/Footer font dropdown
  window.pdfApi.getAvailableFonts?.().then((res) => {
    const sel = $('hf-font');
    if (!sel || !res?.ok || !Array.isArray(res.fonts)) return;
    const popular = ['Arial', 'Calibri', 'Times New Roman', 'Segoe UI', 'Georgia', 'Tahoma', 'Verdana', 'Courier New', 'Cambria'];
    const names = res.fonts.map((f) => f.family || f.name).filter(Boolean);
    const ordered = [...new Set([...popular.filter((p) => names.includes(p)), ...names])];
    sel.innerHTML = ordered.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
  }).catch(() => {});

  $('btn-hf-pick')?.addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    hfState.filePath = file;
    $('hf-file-name').textContent = `${fileBaseName(file)} (${info.pageCount || '?'} hal)`;
    $('hf-file-name').style.color = 'var(--text-primary)';
    $('hf-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('hf-result').innerHTML = '';
    $('btn-hf-preview').click();
  });

  function collectHfPayload(previewOnly, outputPath = null) {
    return {
      filePath: hfState.filePath,
      password: $('hf-pw').value || '',
      header: { left: $('hf-hl').value, center: $('hf-hc').value, right: $('hf-hr').value },
      footer: { left: $('hf-fl').value, center: $('hf-fc').value, right: $('hf-fr').value },
      fontFamily: $('hf-font').value || 'Arial',
      fontSize: Number($('hf-size').value) || 10,
      color: $('hf-color').value || '#334155',
      startPage: Number($('hf-start').value) || 1,
      pageRange: $('hf-range').value.trim(),
      previewOnly,
      outputPath,
    };
  }

  $('btn-hf-preview')?.addEventListener('click', async () => {
    if (!hfState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const res = await window.pdfApi.applyHeaderFooter(collectHfPayload(true));
    if (res.ok && res.previewDataUrl) {
      $('hf-preview-box').innerHTML = `<img src="${res.previewDataUrl}" alt="Pratinjau Header Footer" style="max-width:100%; max-height:460px; background:#fff; border-radius:4px; box-shadow:var(--shadow-md);" />`;
    } else {
      showToast(res.error || 'Gagal membuat pratinjau Header & Footer.', 'error');
    }
  });

  $('btn-hf-save')?.addEventListener('click', async () => {
    if (!hfState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(hfState.filePath)}_headerfooter.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.applyHeaderFooter(collectHfPayload(false, savePath));
    if (res.ok) {
      if (res.previewDataUrl) {
        $('hf-preview-box').innerHTML = `<img src="${res.previewDataUrl}" alt="Pratinjau Header Footer" style="max-width:100%; max-height:460px; background:#fff; border-radius:4px; box-shadow:var(--shadow-md);" />`;
      }
      renderResultBanner('hf-result', {
        title: `Header & Footer Diterapkan (${res.pagesModified} Halaman)`,
        subtitle: `Ukuran ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'hf', badgeText: 'Header & Footer', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('Header & Footer berhasil diterapkan!', 'success');
    } else {
      showToast(res.error || 'Gagal menerapkan Header & Footer.', 'error');
    }
  });

  // 4C. Flatten PDF
  const flatState = { filePath: null };
  $('btn-flat-pick')?.addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    flatState.filePath = file;
    $('flat-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)})`;
    $('flat-file-name').style.color = 'var(--text-primary)';
    $('flat-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('flat-result').innerHTML = '';
  });

  $('btn-flat-run')?.addEventListener('click', async () => {
    if (!flatState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(flatState.filePath)}_flattened.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.flattenPdf({
      filePath: flatState.filePath,
      password: $('flat-pw').value || '',
      flattenAnnots: $('flat-annots').checked,
      flattenForms: $('flat-forms').checked,
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('flat-result', {
        title: 'PDF Berhasil Di-Flatten Permanen!',
        subtitle: `Anotasi: ${res.beforeAnnots} → ${res.afterAnnots} • Formulir: ${res.beforeWidgets} → ${res.afterWidgets} • ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'flatten', badgeText: 'Flatten PDF', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('PDF berhasil diratakan (Flatten)!', 'success');
    } else {
      showToast(res.error || 'Gagal meratakan PDF.', 'error');
    }
  });

  // =========================================================================
  // 5. REVIEW: COMMENTS / STICKY NOTES, BOOKMARKS & LINKS, MEASURE (VIEW 18)
  // =========================================================================
  // 5A. Comments
  const cmtState = { filePath: null, pageIndex: 0, pageCount: 0, existing: [], additions: [], deletions: [] };

  function renderCommentsUi() {
    const list = $('cmt-list');
    const activeExisting = cmtState.existing.filter(
      (c) => !cmtState.deletions.some((d) => d.pageIndex === c.pageIndex && d.annotIndex === c.annotIndex)
    );
    const all = [
      ...activeExisting.map((c) => ({ ...c, isNew: false })),
      ...cmtState.additions.map((c, idx) => ({ ...c, isNew: true, addIdx: idx })),
    ];
    if (all.length === 0) {
      list.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Belum ada komentar. Ketik komentar lalu klik halaman kanan.</div>';
    } else {
      list.innerHTML = all
        .map(
          (c, i) => `
        <div class="item-mini-row" style="align-items:flex-start;">
          <div style="min-width:0;">
            <div><strong>${escapeHtml(c.author || 'Pengguna')}</strong> <span class="badge badge-neutral">Hal ${c.pageIndex + 1}</span> ${c.isNew ? '<span class="badge badge-success">Baru</span>' : ''}</div>
            <div style="font-weight:600; font-size:12px;">${escapeHtml(c.subject || '')}</div>
            <div style="font-size:12px; color:var(--text-secondary); word-break:break-word;">${escapeHtml(c.contents || '')}</div>
          </div>
          <button class="btn btn-sm btn-danger-ghost" data-cmt-del="${i}" type="button">&times;</button>
        </div>`
        )
        .join('');
      list.querySelectorAll('[data-cmt-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = all[Number(btn.dataset.cmtDel)];
          if (item.isNew) cmtState.additions.splice(item.addIdx, 1);
          else cmtState.deletions.push({ pageIndex: item.pageIndex, annotIndex: item.annotIndex });
          renderCommentsUi();
        });
      });
    }

    // Pins on stage
    const stage = $('cmt-stage');
    stage.querySelectorAll('.sticky-pin').forEach((n) => n.remove());
    all
      .filter((c) => c.pageIndex === cmtState.pageIndex)
      .forEach((c, idx) => {
        const pin = document.createElement('div');
        pin.className = 'sticky-pin';
        pin.style.left = `${(c.xNorm * 100).toFixed(2)}%`;
        pin.style.top = `${(c.yNorm * 100).toFixed(2)}%`;
        pin.style.background = c.color || '#f59e0b';
        pin.title = `${c.author}: ${c.contents}`;
        pin.textContent = String(idx + 1);
        stage.appendChild(pin);
      });
  }

  async function renderCmtPage() {
    if (!cmtState.filePath) return;
    const res = await window.pdfApi.renderPagePreview({ filePath: cmtState.filePath, pageIndex: cmtState.pageIndex, scale: 1.4 });
    if (!res.ok) return;
    cmtState.pageCount = res.pageCount;
    $('cmt-page-label').textContent = `Hal ${cmtState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-cmt-prev').disabled = cmtState.pageIndex <= 0;
    $('btn-cmt-next').disabled = cmtState.pageIndex >= res.pageCount - 1;
    $('cmt-stage').innerHTML = `<img class="stage-img" src="${res.dataUrl}" alt="Halaman Komentar" />`;
    renderCommentsUi();
  }

  $('btn-cmt-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    cmtState.filePath = f;
    cmtState.pageIndex = 0;
    cmtState.additions = [];
    cmtState.deletions = [];
    $('cmt-file-name').textContent = fileBaseName(f);
    $('cmt-file-name').style.color = 'var(--text-primary)';
    $('btn-cmt-export').disabled = false;
    $('cmt-result').innerHTML = '';
    const listed = await window.pdfApi.listComments({ filePath: f });
    cmtState.existing = listed.ok ? listed.comments || [] : [];
    await renderCmtPage();
  });
  $('btn-cmt-prev')?.addEventListener('click', () => { if (cmtState.pageIndex > 0) { cmtState.pageIndex--; renderCmtPage(); } });
  $('btn-cmt-next')?.addEventListener('click', () => { if (cmtState.pageIndex < cmtState.pageCount - 1) { cmtState.pageIndex++; renderCmtPage(); } });

  $('cmt-stage')?.addEventListener('click', (e) => {
    if (!cmtState.filePath) return;
    const img = $('cmt-stage').querySelector('img.stage-img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const xNorm = Math.max(0.02, Math.min(0.95, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0.02, Math.min(0.95, (e.clientY - rect.top) / rect.height));
    const contents = $('cmt-body').value.trim() || 'Catatan tempel baru';
    cmtState.additions.push({
      pageIndex: cmtState.pageIndex,
      xNorm,
      yNorm,
      author: $('cmt-author').value.trim() || 'Pengguna',
      subject: $('cmt-subject').value.trim() || 'Catatan Tempel',
      contents,
      color: $('cmt-color').value || '#f59e0b',
    });
    $('cmt-body').value = '';
    renderCommentsUi();
    showToast('Sticky Note ditempelkan! Klik "Simpan Komentar ke PDF" untuk menyimpan.', 'info');
  });

  $('btn-cmt-save')?.addEventListener('click', async () => {
    if (!cmtState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(cmtState.filePath)}_commented.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.saveComments({
      filePath: cmtState.filePath,
      additions: cmtState.additions,
      deletions: cmtState.deletions,
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('cmt-result', {
        title: 'Komentar & Sticky Notes Disimpan',
        subtitle: `${res.addedCount} ditambah • ${res.deletedCount} dihapus • ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'comment', badgeText: 'Komentar PDF', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('Komentar berhasil disimpan ke PDF!', 'success');
    } else {
      showToast(res.error || 'Gagal menyimpan komentar.', 'error');
    }
  });

  $('btn-cmt-export')?.addEventListener('click', async () => {
    if (!cmtState.filePath) return;
    const outPath = await window.pdfApi.pickSaveReportPath(`${stripExt(cmtState.filePath)}_komentar.html`);
    if (!outPath) return;
    const res = await window.pdfApi.exportCommentsSummary({ filePath: cmtState.filePath, outputPath: outPath });
    if (res.ok) {
      renderResultBanner('cmt-result', {
        title: `Ringkasan Komentar Diekspor (${res.count} catatan)`,
        subtitle: res.outputFileName,
        outputPath: res.outputPath,
        isPdf: false,
      });
      showToast('Ringkasan komentar berhasil diekspor!', 'success');
    }
  });

  // 5B. Bookmarks & Hyperlinks
  const bmState = { filePath: null, pageIndex: 0, pageCount: 0, bookmarks: [], existingLinks: [], newLinks: [] };

  $('lnk-kind')?.addEventListener('change', () => {
    const isUrl = $('lnk-kind').value === 'url';
    $('lnk-url-wrap').classList.toggle('hidden', !isUrl);
    $('lnk-page-wrap').classList.toggle('hidden', isUrl);
  });

  function renderBookmarksAndLinksUi() {
    const bmBox = $('bm-list');
    bmBox.innerHTML =
      bmState.bookmarks.length === 0
        ? '<div style="font-size:12px; color:var(--text-muted);">Belum ada Bookmark.</div>'
        : bmState.bookmarks
            .map(
              (b, idx) => `
            <div class="item-mini-row">
              <div><strong>${escapeHtml(b.title)}</strong> <span class="badge badge-info">Hal ${b.pageNumber}</span></div>
              <button class="btn btn-sm btn-danger-ghost" data-bm-del="${idx}" type="button">&times;</button>
            </div>`
            )
            .join('');
    bmBox.querySelectorAll('[data-bm-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        bmState.bookmarks.splice(Number(btn.dataset.bmDel), 1);
        renderBookmarksAndLinksUi();
      });
    });

    const lnkBox = $('lnk-list');
    lnkBox.innerHTML =
      bmState.newLinks.length === 0
        ? '<div style="font-size:12px; color:var(--text-muted);">Belum ada Hyperlink baru ditambahkan.</div>'
        : bmState.newLinks
            .map(
              (l, idx) => `
            <div class="item-mini-row">
              <div style="min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                <strong>${escapeHtml(l.label || (l.kind === 'url' ? l.url : `Hal ${l.targetPage}`))}</strong>
                <span class="badge badge-neutral">Hal ${l.pageIndex + 1}</span>
              </div>
              <button class="btn btn-sm btn-danger-ghost" data-lnk-del="${idx}" type="button">&times;</button>
            </div>`
            )
            .join('');
    lnkBox.querySelectorAll('[data-lnk-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        bmState.newLinks.splice(Number(btn.dataset.lnkDel), 1);
        renderBookmarksAndLinksUi();
      });
    });

    const stage = $('bm-stage');
    stage.querySelectorAll('.link-overlay-box').forEach((n) => n.remove());
    [...bmState.existingLinks, ...bmState.newLinks]
      .filter((l) => l.pageIndex === bmState.pageIndex)
      .forEach((l) => {
        const div = document.createElement('div');
        div.className = 'link-overlay-box';
        div.style.left = `${(l.xNorm * 100).toFixed(2)}%`;
        div.style.top = `${(l.yNorm * 100).toFixed(2)}%`;
        div.style.width = `${((l.wNorm || 0.25) * 100).toFixed(2)}%`;
        div.style.height = `${((l.hNorm || 0.036) * 100).toFixed(2)}%`;
        div.textContent = l.label || l.url || l.uri || `→ Hal ${l.targetPage}`;
        stage.appendChild(div);
      });
  }

  async function renderBmPage() {
    if (!bmState.filePath) return;
    const res = await window.pdfApi.renderPagePreview({ filePath: bmState.filePath, pageIndex: bmState.pageIndex, scale: 1.4 });
    if (!res.ok) return;
    bmState.pageCount = res.pageCount;
    $('bm-page-label').textContent = `Hal ${bmState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-bm-prev').disabled = bmState.pageIndex <= 0;
    $('btn-bm-next').disabled = bmState.pageIndex >= res.pageCount - 1;
    $('bm-stage').innerHTML = `<img class="stage-img" src="${res.dataUrl}" alt="Halaman Link" />`;
    renderBookmarksAndLinksUi();
  }

  $('btn-bm-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    bmState.filePath = f;
    bmState.pageIndex = 0;
    bmState.newLinks = [];
    $('bm-file-name').textContent = fileBaseName(f);
    $('bm-file-name').style.color = 'var(--text-primary)';
    $('bm-result').innerHTML = '';
    const loaded = await window.pdfApi.getBookmarksAndLinks({ filePath: f });
    bmState.bookmarks = loaded.ok ? loaded.bookmarks || [] : [];
    bmState.existingLinks = loaded.ok ? loaded.links || [] : [];
    await renderBmPage();
  });
  $('btn-bm-prev')?.addEventListener('click', () => { if (bmState.pageIndex > 0) { bmState.pageIndex--; renderBmPage(); } });
  $('btn-bm-next')?.addEventListener('click', () => { if (bmState.pageIndex < bmState.pageCount - 1) { bmState.pageIndex++; renderBmPage(); } });

  $('btn-bm-add')?.addEventListener('click', () => {
    const title = $('bm-title-input').value.trim();
    if (!title) return showToast('Masukkan judul Bookmark terlebih dahulu.', 'warning');
    const pageNumber = Math.max(1, parseInt($('bm-page-input').value, 10) || 1);
    bmState.bookmarks.push({ title, pageNumber });
    $('bm-title-input').value = '';
    renderBookmarksAndLinksUi();
  });

  $('bm-stage')?.addEventListener('click', (e) => {
    if (!bmState.filePath) return;
    const img = $('bm-stage').querySelector('img.stage-img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const xNorm = Math.max(0.01, Math.min(0.75, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0.01, Math.min(0.92, (e.clientY - rect.top) / rect.height));
    const kind = $('lnk-kind').value;
    bmState.newLinks.push({
      pageIndex: bmState.pageIndex,
      kind,
      url: $('lnk-url').value.trim() || 'https://example.com',
      targetPage: Math.max(1, parseInt($('lnk-target-page').value, 10) || 1),
      label: $('lnk-label').value.trim(),
      xNorm,
      yNorm,
      wNorm: 0.28,
      hNorm: 0.036,
    });
    renderBookmarksAndLinksUi();
    showToast('Hyperlink ditempatkan pada halaman!', 'info');
  });

  $('btn-bm-save')?.addEventListener('click', async () => {
    if (!bmState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(bmState.filePath)}_bookmarks_links.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.saveBookmarksAndLinks({
      filePath: bmState.filePath,
      bookmarks: bmState.bookmarks,
      newLinks: bmState.newLinks,
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('bm-result', {
        title: 'Daftar Isi & Hyperlink Berhasil Disimpan',
        subtitle: `${res.bookmarkCount} bookmark • ${res.linksAdded} hyperlink baru • ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'bookmarks', badgeText: 'Bookmarks & Link', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('Daftar Isi & Hyperlink berhasil disimpan!', 'success');
    } else {
      showToast(res.error || 'Gagal menyimpan Daftar Isi & Hyperlink.', 'error');
    }
  });

  // 5C. Measure Tool
  const msrState = {
    filePath: null,
    pageIndex: 0,
    pageCount: 0,
    pagePtW: 595,
    pagePtH: 842,
    draftPoints: [],
    items: [], // [{ pageIndex, mode, color, points, label }]
  };

  function calcMeasurementLabel(mode, pts) {
    const scale = Number($('msr-scale').value) || 1;
    const unit = $('msr-unit').value || 'cm';
    const ptToUnit = unit === 'mm' ? 25.4 / 72 : unit === 'cm' ? 2.54 / 72 : unit === 'm' ? 0.0254 / 72 : 1 / 72;
    const scaled = pts.map((p) => ({
      x: p.xNorm * msrState.pagePtW * ptToUnit * scale,
      y: p.yNorm * msrState.pagePtH * ptToUnit * scale,
    }));
    if (mode === 'area' && scaled.length >= 3) {
      let sum = 0;
      for (let i = 0; i < scaled.length; i++) {
        const a = scaled[i];
        const b = scaled[(i + 1) % scaled.length];
        sum += a.x * b.y - b.x * a.y;
      }
      const area = Math.abs(sum) / 2;
      return `${area.toFixed(2)} ${unit}2`;
    }
    let dist = 0;
    for (let i = 1; i < scaled.length; i++) {
      dist += Math.hypot(scaled[i].x - scaled[i - 1].x, scaled[i].y - scaled[i - 1].y);
    }
    return `${dist.toFixed(2)} ${unit}`;
  }

  function renderMeasureOverlay() {
    const svg = $('msr-stage').querySelector('svg.measure-svg-layer');
    if (svg) {
      const elems = [];
      const pageItems = msrState.items.filter((m) => m.pageIndex === msrState.pageIndex);
      for (const m of pageItems) {
        const ptsAttr = m.points.map((p) => `${(p.xNorm * 100).toFixed(2)},${(p.yNorm * 100).toFixed(2)}`).join(' ');
        if (m.mode === 'area') {
          elems.push(`<polygon points="${ptsAttr}" fill="${m.color}22" stroke="${m.color}" stroke-width="0.6" />`);
        } else {
          elems.push(`<polyline points="${ptsAttr}" fill="none" stroke="${m.color}" stroke-width="0.6" />`);
        }
        m.points.forEach((p) => elems.push(`<circle cx="${(p.xNorm * 100).toFixed(2)}" cy="${(p.yNorm * 100).toFixed(2)}" r="0.9" fill="${m.color}" />`));
      }
      if (msrState.draftPoints.length > 0) {
        const col = $('msr-color').value || '#dc2626';
        const ptsAttr = msrState.draftPoints.map((p) => `${(p.xNorm * 100).toFixed(2)},${(p.yNorm * 100).toFixed(2)}`).join(' ');
        elems.push(`<polyline points="${ptsAttr}" fill="none" stroke="${col}" stroke-width="0.6" stroke-dasharray="1.5,1" />`);
        msrState.draftPoints.forEach((p) => elems.push(`<circle cx="${(p.xNorm * 100).toFixed(2)}" cy="${(p.yNorm * 100).toFixed(2)}" r="1" fill="${col}" />`));
      }
      svg.innerHTML = elems.join('');
    }

    const list = $('msr-list');
    list.innerHTML =
      msrState.items.length === 0
        ? '<div style="font-size:12px; color:var(--text-muted);">Belum ada hasil pengukuran.</div>'
        : msrState.items
            .map(
              (m, idx) => `
            <div class="item-mini-row">
              <div><strong>${escapeHtml(m.label)}</strong> <span class="badge badge-neutral">${escapeHtml(m.mode)} • Hal ${m.pageIndex + 1}</span></div>
              <button class="btn btn-sm btn-danger-ghost" data-msr-del="${idx}" type="button">&times;</button>
            </div>`
            )
            .join('');
    list.querySelectorAll('[data-msr-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        msrState.items.splice(Number(btn.dataset.msrDel), 1);
        renderMeasureOverlay();
      });
    });
  }

  async function renderMsrPage() {
    if (!msrState.filePath) return;
    const scaleRender = 1.4;
    const res = await window.pdfApi.renderPagePreview({ filePath: msrState.filePath, pageIndex: msrState.pageIndex, scale: scaleRender });
    if (!res.ok) return;
    msrState.pageCount = res.pageCount;
    msrState.pagePtW = res.widthPt || 595;
    msrState.pagePtH = res.heightPt || 842;
    msrState.draftPoints = [];
    $('msr-page-label').textContent = `Hal ${msrState.pageIndex + 1} / ${res.pageCount}`;
    $('btn-msr-prev').disabled = msrState.pageIndex <= 0;
    $('btn-msr-next').disabled = msrState.pageIndex >= res.pageCount - 1;
    $('msr-stage').innerHTML = `<img class="stage-img" src="${res.dataUrl}" alt="Halaman Ukur" /><svg class="measure-svg-layer" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>`;
    renderMeasureOverlay();
  }

  $('btn-msr-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    msrState.filePath = f;
    msrState.pageIndex = 0;
    msrState.items = [];
    msrState.draftPoints = [];
    $('msr-file-name').textContent = fileBaseName(f);
    $('msr-file-name').style.color = 'var(--text-primary)';
    $('msr-result').innerHTML = '';
    await renderMsrPage();
  });
  $('btn-msr-prev')?.addEventListener('click', () => { if (msrState.pageIndex > 0) { msrState.pageIndex--; renderMsrPage(); } });
  $('btn-msr-next')?.addEventListener('click', () => { if (msrState.pageIndex < msrState.pageCount - 1) { msrState.pageIndex++; renderMsrPage(); } });

  function finalizeDraftMeasurement() {
    const mode = $('msr-mode').value;
    const minPts = mode === 'area' ? 3 : 2;
    if (msrState.draftPoints.length < minPts) return;
    const label = calcMeasurementLabel(mode, msrState.draftPoints);
    msrState.items.push({
      pageIndex: msrState.pageIndex,
      mode,
      color: $('msr-color').value || '#dc2626',
      points: [...msrState.draftPoints],
      label,
    });
    msrState.draftPoints = [];
    $('msr-live-readout').textContent = `Hasil terakhir: ${label}`;
    renderMeasureOverlay();
  }

  $('msr-stage')?.addEventListener('click', (e) => {
    if (!msrState.filePath) return;
    const img = $('msr-stage').querySelector('img.stage-img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const xNorm = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    msrState.draftPoints.push({ xNorm, yNorm });

    const mode = $('msr-mode').value;
    if (mode === 'distance' && msrState.draftPoints.length >= 2) {
      finalizeDraftMeasurement();
    } else {
      $('msr-live-readout').textContent =
        msrState.draftPoints.length >= 2
          ? `Sementara: ${calcMeasurementLabel(mode, msrState.draftPoints)} (${msrState.draftPoints.length} titik)`
          : 'Pilih titik berikutnya...';
      renderMeasureOverlay();
    }
  });

  $('btn-msr-finish')?.addEventListener('click', finalizeDraftMeasurement);
  $('btn-msr-clear')?.addEventListener('click', () => {
    msrState.items = [];
    msrState.draftPoints = [];
    $('msr-live-readout').textContent = 'Klik titik pada halaman untuk mengukur';
    renderMeasureOverlay();
  });

  $('btn-msr-save')?.addEventListener('click', async () => {
    if (!msrState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    if (msrState.items.length === 0) return showToast('Buat minimal satu pengukuran terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(msrState.filePath)}_measured.pdf`);
    if (!savePath) return;
    const res = await window.pdfApi.stampMeasurements({
      filePath: msrState.filePath,
      measurements: msrState.items,
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('msr-result', {
        title: `${res.count} Pengukuran Ditanamkan ke PDF`,
        subtitle: `Ukuran ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'measure', badgeText: 'Alat Ukur PDF', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast('Hasil pengukuran berhasil ditanamkan ke PDF!', 'success');
    } else {
      showToast(res.error || 'Gagal menanamkan pengukuran.', 'error');
    }
  });

  // =========================================================================
  // 6. DIGITAL CERTIFICATE SIGNING (.PFX / .P12) & VERIFY (VIEW 19)
  // =========================================================================
  const dsState = { pdfPath: null, certPath: null };

  $('btn-ds-pick-pdf')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    const info = await window.pdfApi.inspectPdf(f);
    dsState.pdfPath = f;
    $('ds-pdf-name').textContent = `${fileBaseName(f)} (${info.pageCount || '?'} hal)`;
    $('ds-pdf-name').style.color = 'var(--text-primary)';
    $('ds-pdf-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('ds-sign-result').innerHTML = '';
  });

  $('btn-ds-pick-cert')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickCertFile();
    if (!f) return;
    dsState.certPath = f;
    $('ds-cert-name').textContent = fileBaseName(f);
    $('ds-cert-name').style.color = 'var(--text-primary)';
    $('ds-cert-card').classList.add('hidden');
  });

  $('btn-ds-inspect-cert')?.addEventListener('click', async () => {
    if (!dsState.certPath) return showToast('Pilih file sertifikat .pfx / .p12 terlebih dahulu.', 'warning');
    const res = await window.pdfApi.inspectCertificate({ certPath: dsState.certPath, password: $('ds-cert-pw').value || '' });
    const card = $('ds-cert-card');
    card.classList.remove('hidden');
    if (res.ok) {
      const c = res.certInfo;
      card.innerHTML = `<div class="cert-summary-card">
        <strong>Sertifikat Valid: ${escapeHtml(c.subjectCN)} ${c.organization ? `(${escapeHtml(c.organization)})` : ''}</strong>
        <div>Penerbit: ${escapeHtml(c.issuerCN)} &bull; Berlaku s/d: ${escapeHtml(c.validTo.slice(0, 10))}</div>
        <div class="meta-mono" style="font-size:11px; color:var(--text-muted); word-break:break-all;">SHA-256: ${escapeHtml(c.fingerprintSha256)}</div>
      </div>`;
      showToast('Sertifikat digital valid & siap digunakan.', 'success');
    } else {
      card.innerHTML = `<div class="cert-summary-card invalid"><strong>Sertifikat Gagal Dibaca</strong><div>${escapeHtml(res.error)}</div></div>`;
      showToast(res.error || 'Password sertifikat salah.', 'error');
    }
  });

  $('btn-ds-sign-run')?.addEventListener('click', async () => {
    if (!dsState.pdfPath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    if (!dsState.certPath) return showToast('Pilih file sertifikat .pfx / .p12 terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(dsState.pdfPath)}_digitally_signed.pdf`);
    if (!savePath) return;

    const btn = $('btn-ds-sign-run');
    btn.disabled = true;
    btn.textContent = 'Menandatangani PKCS#7...';
    try {
      const res = await window.pdfApi.signPdfWithCertificate({
        filePath: dsState.pdfPath,
        pdfPassword: $('ds-pdf-pw').value || '',
        certPath: dsState.certPath,
        certPassword: $('ds-cert-pw').value || '',
        reason: $('ds-reason').value.trim(),
        location: $('ds-location').value.trim(),
        visibleSeal: {
          enabled: $('ds-visible-seal').checked,
          pageIndex: Math.max(0, (parseInt($('ds-seal-page').value, 10) || 1) - 1),
          xNorm: 0.56,
          yNorm: 0.78,
          wNorm: 0.36,
          hNorm: 0.1,
        },
        outputPath: savePath,
      });
      if (res.ok) {
        const intactBadge = res.verification?.allIntact ? 'Terverifikasi Kriptografi PKCS#7 (UTUH)' : 'Tersimpan';
        renderResultBanner('ds-sign-result', {
          title: `PDF Ditandatangani Digital — ${intactBadge}`,
          subtitle: `Penandatangan: ${res.certInfo.subjectCN} • Ukuran ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({ kind: 'digisign', badgeText: 'Tanda Tangan Digital', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
        showToast('PDF berhasil ditandatangani dengan sertifikat digital!', 'success');
      } else {
        showToast(res.error || 'Gagal menandatangani PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Tandatangani & Simpan PDF';
    }
  });

  // Generate Self-Signed .p12
  $('btn-dsc-generate')?.addEventListener('click', async () => {
    const cn = $('dsc-cn').value.trim();
    const pw = $('dsc-pw').value;
    if (!cn) return showToast('Masukkan Nama Lengkap Penandatangan.', 'warning');
    if (pw.length < 4) return showToast('Password sertifikat minimal 4 karakter.', 'warning');
    const savePath = await window.pdfApi.pickSaveP12Path(`${cn.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_digital_id.p12`);
    if (!savePath) return;

    const btn = $('btn-dsc-generate');
    btn.disabled = true;
    btn.textContent = 'Membuat Kunci RSA 2048-bit...';
    try {
      const res = await window.pdfApi.generateSelfSignedP12({
        commonName: cn,
        organization: $('dsc-org').value.trim(),
        organizationalUnit: $('dsc-ou').value.trim(),
        email: $('dsc-email').value.trim(),
        validityDays: Number($('dsc-days').value) || 1095,
        password: pw,
        outputPath: savePath,
      });
      if (res.ok) {
        $('dsc-result').innerHTML = `<div class="cert-summary-card">
          <strong>Sertifikat Digital (.p12) Berhasil Dibuat!</strong>
          <div>Nama: <strong>${escapeHtml(res.certInfo.subjectCN)}</strong> ${res.certInfo.organization ? `(${escapeHtml(res.certInfo.organization)})` : ''}</div>
          <div class="meta-mono" style="font-size:11px; color:var(--text-muted);">${escapeHtml(res.outputPath)}</div>
          <div style="display:flex; gap:8px; margin-top:6px;">
            <button class="btn btn-sm btn-primary" id="btn-dsc-use-now" type="button">Pakai untuk Menandatangani PDF</button>
            <button class="btn btn-sm" id="btn-dsc-folder" type="button">Buka di Explorer</button>
          </div>
        </div>`;
        $('btn-dsc-folder')?.addEventListener('click', () => window.pdfApi.showInFolder(res.outputPath));
        $('btn-dsc-use-now')?.addEventListener('click', () => {
          dsState.certPath = res.outputPath;
          $('ds-cert-name').textContent = fileBaseName(res.outputPath);
          $('ds-cert-name').style.color = 'var(--text-primary)';
          $('ds-cert-pw').value = pw;
          document.querySelector('#digisign-subtabs [data-dstab="sign"]')?.click();
          $('btn-ds-inspect-cert')?.click();
        });
        showToast('Sertifikat digital .p12 berhasil dibuat!', 'success');
      } else {
        showToast(res.error || 'Gagal membuat sertifikat .p12.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Buat & Simpan Sertifikat (.p12)';
    }
  });

  // Verify Digital Signatures
  $('btn-dsv-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    $('dsv-file-name').textContent = fileBaseName(f);
    $('dsv-file-name').style.color = 'var(--text-primary)';
    const res = await window.pdfApi.verifyDigitalSignatures({ filePath: f });
    const box = $('dsv-result');
    if (!res.ok) {
      box.innerHTML = `<div class="cert-summary-card invalid"><strong>Gagal Memeriksa</strong><div>${escapeHtml(res.error)}</div></div>`;
      return;
    }
    if (!res.hasSignatures) {
      box.innerHTML = `<div class="card"><strong>Tidak Ditemukan Tanda Tangan Digital PKCS#7</strong><div style="font-size:12.5px; color:var(--text-muted); margin-top:4px;">File PDF ini belum ditandatangani dengan sertifikat digital kriptografi (.pfx/.p12).</div></div>`;
      return;
    }
    box.innerHTML = res.signatures
      .map(
        (s) => `
      <div class="cert-summary-card ${s.intact ? '' : 'invalid'}">
        <strong>Tanda Tangan #${s.index}: ${s.intact ? 'VALID & DOKUMEN UTUH (TIDAK PERNAH DIUBAH)' : 'TIDAK VALID — DOKUMEN TELAH DIUBAH!'}</strong>
        <div>Penandatangan: <strong>${escapeHtml(s.certSubjectCN || s.name || '-')}</strong> ${s.certOrganization ? `(${escapeHtml(s.certOrganization)})` : ''}</div>
        <div>Penerbit: ${escapeHtml(s.certIssuerCN || '-')} &bull; Alasan: ${escapeHtml(s.reason || '-')} &bull; Lokasi: ${escapeHtml(s.location || '-')}</div>
        <div>Cakupan: ${s.coversWholeDocument ? 'Seluruh dokumen tercakup' : 'Sebagian dokumen'} ${s.error ? `• <span style="color:var(--danger);">${escapeHtml(s.error)}</span>` : ''}</div>
      </div>`
      )
      .join('');
  });

  // =========================================================================
  // 7. PRODUCTION: BATES NUMBERING, PREFLIGHT & CMYK/GRAY, PDF/A (VIEW 20)
  // =========================================================================
  // 7A. Bates Numbering
  const batesState = { files: [] };

  function updateBatesPreview() {
    const pfx = $('bates-prefix').value || '';
    const sfx = $('bates-suffix').value || '';
    const st = Math.max(0, parseInt($('bates-start').value, 10) || 1);
    const dg = Math.max(3, Math.min(10, parseInt($('bates-digits').value, 10) || 6));
    $('bates-sample-preview').textContent = `Contoh: ${pfx}${String(st).padStart(dg, '0')}${sfx}`;
  }
  ['bates-prefix', 'bates-suffix', 'bates-start', 'bates-digits'].forEach((id) => $(id)?.addEventListener('input', updateBatesPreview));

  function renderBatesFiles() {
    $('bates-count-label').textContent =
      batesState.files.length === 0 ? 'Belum ada file PDF dipilih...' : `${batesState.files.length} file PDF dalam antrean Bates`;
    $('bates-count-label').style.color = batesState.files.length ? 'var(--text-primary)' : 'var(--text-muted)';
    $('bates-file-list').innerHTML = batesState.files
      .map(
        (fp, idx) => `
      <div class="item-mini-row">
        <div><strong>#${idx + 1}</strong> ${escapeHtml(fileBaseName(fp))}</div>
        <button class="btn btn-sm btn-danger-ghost" data-bates-del="${idx}" type="button">&times;</button>
      </div>`
      )
      .join('');
    $('bates-file-list').querySelectorAll('[data-bates-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        batesState.files.splice(Number(btn.dataset.batesDel), 1);
        renderBatesFiles();
      });
    });
  }

  $('btn-bates-add')?.addEventListener('click', async () => {
    const picked = await window.pdfApi.pickPdfFiles();
    if (!picked || picked.length === 0) return;
    for (const p of picked) {
      if (!batesState.files.includes(p)) batesState.files.push(p);
    }
    renderBatesFiles();
  });
  $('btn-bates-clear')?.addEventListener('click', () => { batesState.files = []; renderBatesFiles(); });

  $('btn-bates-run')?.addEventListener('click', async () => {
    if (batesState.files.length === 0) return showToast('Tambahkan minimal 1 file PDF untuk penomoran Bates.', 'warning');
    const mode = $('bates-outmode').value;
    let outputDir = null;
    let zipPath = null;
    if (mode === 'zip') {
      zipPath = await window.pdfApi.pickSaveZipPath('bates_numbered.zip');
      if (!zipPath) return;
    } else {
      outputDir = await window.pdfApi.pickOutputFolder();
      if (!outputDir) return;
    }
    const res = await window.pdfApi.applyBatesNumbering({
      filePaths: batesState.files,
      prefix: $('bates-prefix').value,
      suffix: $('bates-suffix').value,
      startNumber: parseInt($('bates-start').value, 10) || 1,
      digits: parseInt($('bates-digits').value, 10) || 6,
      position: $('bates-pos').value,
      outputMode: mode,
      outputDir,
      zipPath,
    });
    if (res.ok) {
      renderResultBanner('bates-result', {
        title: `Penomoran Bates Selesai (${res.firstBates} s/d ${res.lastBates})`,
        subtitle: `${res.fileCount} file • ${res.totalPagesNumbered} halaman + log bates_index.csv • ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
        isPdf: mode !== 'zip',
      });
      pushHistory({ kind: 'bates', badgeText: 'Bates Numbering', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast(`Penomoran Bates selesai (${res.totalPagesNumbered} halaman)!`, 'success');
    } else {
      showToast(res.error || 'Gagal menjalankan Bates Numbering.', 'error');
    }
  });

  // 7B. Preflight Audit & Color Space (Grayscale / CMYK)
  const preState = { filePath: null };
  $('btn-pre-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    preState.filePath = f;
    $('pre-file-name').textContent = fileBaseName(f);
    $('pre-file-name').style.color = 'var(--text-primary)';
    $('cs-result').innerHTML = '';

    const res = await window.pdfApi.runPreflightAudit({ filePath: f });
    const box = $('pre-report');
    box.classList.remove('hidden');
    if (!res.ok) {
      box.innerHTML = `<div style="color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }
    box.innerHTML = `
      <div class="card-label"><span>Hasil Audit Preflight (${res.pageCount} hal • ${formatBytes(res.fileSize)})</span></div>
      <div class="checklist">
        ${res.checks
          .map(
            (c) => `
          <div class="check-row">
            <div class="check-dot ${c.status === 'pass' ? 'pass' : 'fail'}">${c.status === 'pass' ? '✓' : '!'}</div>
            <div>
              <strong>${escapeHtml(c.label)}</strong>
              <div style="font-size:12px; color:var(--text-muted);">${escapeHtml(c.detail)}</div>
            </div>
          </div>`
          )
          .join('')}
      </div>`;
  });

  $('btn-cs-run')?.addEventListener('click', async () => {
    if (!preState.filePath) return showToast('Pilih file PDF terlebih dahulu di bagian Preflight.', 'warning');
    const mode = $('cs-mode').value;
    const suffix = mode === 'cmyk' ? '_cmyk.pdf' : '_grayscale.pdf';
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(preState.filePath)}${suffix}`);
    if (!savePath) return;

    const btn = $('btn-cs-run');
    btn.disabled = true;
    btn.textContent = mode === 'cmyk' ? 'Mengonversi ke CMYK...' : 'Mengonversi ke Grayscale...';
    try {
      const res = await window.pdfApi.convertColorSpace({
        filePath: preState.filePath,
        mode,
        dpi: Number($('cs-dpi').value) || 200,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('cs-result', {
          title: `Berhasil Dikonversi ke ${mode === 'cmyk' ? 'CMYK Print-Ready' : 'Grayscale (Hitam Putih)'}`,
          subtitle: `${res.pageCount} halaman • ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({ kind: 'colorspace', badgeText: mode === 'cmyk' ? 'CMYK Print' : 'Grayscale PDF', fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
        showToast('Konversi ruang warna berhasil!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi ruang warna.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi Warna & Simpan PDF';
    }
  });

  // 7C. PDF/A Archive
  const pdfaState = { filePath: null };
  $('btn-pdfa-pick')?.addEventListener('click', async () => {
    const f = await window.pdfApi.pickSinglePdf();
    if (!f) return;
    const info = await window.pdfApi.inspectPdf(f);
    pdfaState.filePath = f;
    $('pdfa-file-name').textContent = `${fileBaseName(f)} (${info.pageCount || '?'} hal)`;
    $('pdfa-file-name').style.color = 'var(--text-primary)';
    $('pdfa-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('pdfa-result').innerHTML = '';
  });

  $('btn-pdfa-run')?.addEventListener('click', async () => {
    if (!pdfaState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const conf = $('pdfa-conf').value || '2b';
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(pdfaState.filePath)}_PDFA-${conf}.pdf`);
    if (!savePath) return;

    const res = await window.pdfApi.convertToPdfA({
      filePath: pdfaState.filePath,
      password: $('pdfa-pw').value || '',
      conformance: conf,
      outputPath: savePath,
    });
    if (res.ok) {
      renderResultBanner('pdfa-result', {
        title: `Berhasil Dikonversi ke Standar Arsip ${res.standard}`,
        subtitle: `${res.pageCount} halaman • OutputIntent sRGB + XMP PDF/A + Flattened • ${formatBytes(res.outputSize)}`,
        outputPath: res.outputPath,
      });
      pushHistory({ kind: 'pdfa', badgeText: res.standard, fileName: res.outputFileName, outputPath: res.outputPath, outputSize: res.outputSize });
      showToast(`Arsip ${res.standard} berhasil dibuat!`, 'success');
    } else {
      showToast(res.error || 'Gagal mengonversi ke PDF/A.', 'error');
    }
  });
})();
