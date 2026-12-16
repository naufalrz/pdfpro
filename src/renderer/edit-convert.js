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

  function renderResultBanner(containerId, { title, subtitle, outputPath, isPdf = false }) {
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
          ${isPdf ? `<button class="btn btn-sm" data-ec-verify="${escapeHtml(outputPath)}">Verifikasi</button>` : ''}
          <button class="btn btn-sm btn-primary" data-ec-open="${escapeHtml(outputPath)}">Buka</button>
          <button class="btn btn-sm" data-ec-folder="${escapeHtml(outputPath)}">Explorer</button>
        </div>
      </div>`;
    el.querySelector('[data-ec-open]')?.addEventListener('click', (e) => window.pdfApi.openPath(e.currentTarget.dataset.ecOpen));
    el.querySelector('[data-ec-folder]')?.addEventListener('click', (e) => window.pdfApi.showInFolder(e.currentTarget.dataset.ecFolder));
    el.querySelector('[data-ec-verify]')?.addEventListener('click', (e) => runVerification(e.currentTarget.dataset.ecVerify));
  }

  // =========================================================================
  // PART 1: FULL OFFICE & WEB CONVERTER (WORD, EXCEL, HTML, OFFICE -> PDF)
  // =========================================================================

  // 1A: PDF -> Word (.docx)
  const p2wState = { filePath: null };
  $('btn-p2w-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    p2wState.filePath = file;
    $('p2w-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('p2w-file-name').style.color = 'var(--text-primary)';
    $('p2w-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('p2w-result').innerHTML = '';
  });

  $('btn-p2w-run').addEventListener('click', async () => {
    if (!p2wState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSaveDocxPath(`${stripExt(p2wState.filePath)}.docx`);
    if (!savePath) return;

    const btn = $('btn-p2w-run');
    btn.disabled = true;
    btn.textContent = 'Mengonversi ke Word...';
    try {
      const res = await window.pdfApi.pdfToWord({
        filePath: p2wState.filePath,
        password: $('p2w-pw').value || '',
        mode: $('p2w-mode').value,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('p2w-result', {
          title: `Berhasil Dikonversi ke Microsoft Word (.docx)`,
          subtitle: `${res.pageCount} halaman • Ukuran ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'docx',
          badgeText: 'PDF → Word (.docx)',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF berhasil dikonversi ke Word (.docx)!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi PDF ke Word.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke Word (.docx)';
    }
  });

  // 1B: PDF -> Excel (.xlsx)
  const p2xState = { filePath: null };
  $('btn-p2x-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    p2xState.filePath = file;
    $('p2x-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('p2x-file-name').style.color = 'var(--text-primary)';
    $('p2x-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('p2x-result').innerHTML = '';
  });

  $('btn-p2x-run').addEventListener('click', async () => {
    if (!p2xState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSaveXlsxPath(`${stripExt(p2xState.filePath)}.xlsx`);
    if (!savePath) return;

    const btn = $('btn-p2x-run');
    btn.disabled = true;
    btn.textContent = 'Mengonversi ke Excel...';
    try {
      const res = await window.pdfApi.pdfToExcel({
        filePath: p2xState.filePath,
        password: $('p2x-pw').value || '',
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('p2x-result', {
          title: `Berhasil Dikonversi ke Excel (.xlsx)`,
          subtitle: `${res.pageCount} sheet • ${res.totalRows} baris data • ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'xlsx',
          badgeText: 'PDF → Excel (.xlsx)',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF berhasil dikonversi ke Excel (.xlsx)!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi PDF ke Excel.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke Excel (.xlsx)';
    }
  });

  // 1B2: PDF -> PowerPoint (.pptx)
  const p2pState = { filePath: null };
  $('btn-p2p-pick')?.addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    p2pState.filePath = file;
    $('p2p-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('p2p-file-name').style.color = 'var(--text-primary)';
    $('p2p-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('p2p-result').innerHTML = '';
  });

  $('btn-p2p-run')?.addEventListener('click', async () => {
    if (!p2pState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePptxPath(`${stripExt(p2pState.filePath)}.pptx`);
    if (!savePath) return;

    const btn = $('btn-p2p-run');
    btn.disabled = true;
    btn.textContent = 'Mengonversi ke PowerPoint...';
    try {
      const res = await window.pdfApi.pdfToPptx({
        filePath: p2pState.filePath,
        password: $('p2p-pw').value || '',
        mode: $('p2p-mode').value,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('p2p-result', {
          title: `Berhasil Dikonversi ke PowerPoint (.pptx)`,
          subtitle: `${res.slideCount} slide • Mode ${res.mode === 'layout' ? 'Tata Letak Presisi' : 'Teks Dapat Diedit'} • ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'pptx',
          badgeText: 'PDF → PowerPoint (.pptx)',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF berhasil dikonversi ke PowerPoint (.pptx)!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi PDF ke PowerPoint.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke PowerPoint (.pptx)';
    }
  });

  // 1C: PDF -> HTML
  const p2hState = { filePath: null };
  $('btn-p2h-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    p2hState.filePath = file;
    $('p2h-file-name').textContent = `${fileBaseName(file)} (${formatBytes(info.fileSize || 0)}${info.pageCount ? ` • ${info.pageCount} hal` : ''})`;
    $('p2h-file-name').style.color = 'var(--text-primary)';
    $('p2h-pw-wrap').classList.toggle('hidden', !info.needsUserPassword);
    $('p2h-result').innerHTML = '';
  });

  $('btn-p2h-run').addEventListener('click', async () => {
    if (!p2hState.filePath) return showToast('Pilih file PDF terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSaveHtmlPath(`${stripExt(p2hState.filePath)}.html`);
    if (!savePath) return;

    const btn = $('btn-p2h-run');
    btn.disabled = true;
    btn.textContent = 'Mengonversi ke HTML...';
    try {
      const res = await window.pdfApi.pdfToHtml({
        filePath: p2hState.filePath,
        password: $('p2h-pw').value || '',
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('p2h-result', {
          title: `Berhasil Dikonversi ke HTML (.html)`,
          subtitle: `${res.pageCount} halaman • ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
        });
        pushHistory({
          kind: 'html',
          badgeText: 'PDF → HTML',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('PDF berhasil dikonversi ke HTML!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi ke HTML.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke HTML (.html)';
    }
  });

  // 1D: Word / Excel / HTML / TXT -> PDF
  const o2pState = { filePath: null };
  $('btn-o2p-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickOfficeFile();
    if (!file) return;
    o2pState.filePath = file;
    $('o2p-file-name').textContent = fileBaseName(file);
    $('o2p-file-name').style.color = 'var(--text-primary)';
    $('o2p-result').innerHTML = '';
  });

  $('btn-o2p-run').addEventListener('click', async () => {
    if (!o2pState.filePath) return showToast('Pilih dokumen Word, Excel, HTML, atau TXT terlebih dahulu.', 'warning');
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(o2pState.filePath)}.pdf`);
    if (!savePath) return;

    const btn = $('btn-o2p-run');
    btn.disabled = true;
    btn.textContent = 'Membuat PDF...';
    try {
      const res = await window.pdfApi.officeToPdf({
        filePath: o2pState.filePath,
        pageSize: $('o2p-pagesize').value,
        orientation: $('o2p-orientation').value,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('o2p-result', {
          title: `Dokumen Berhasil Dikonversi ke PDF (${res.pageCount} Halaman)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
          isPdf: true,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: 'Office/Web → PDF',
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Dokumen berhasil dikonversi menjadi PDF!', 'success');
      } else {
        showToast(res.error || 'Gagal mengonversi dokumen ke PDF.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Konversi ke PDF';
    }
  });

  // =========================================================================
  // PART 2: INTERACTIVE VISUAL PDF EDITOR (EDIT PDF ALA ACROBAT PRO)
  // =========================================================================
  const ed = {
    filePath: null,
    pageIndex: 0,
    pageCount: 0,
    zoom: 1.0,
    tool: 'edit-text', // edit-text | select | text | whiteout | highlight | rect | ellipse | arrow | line | pen | stamp
    edits: [], // all edits across all pages
    undoStack: [],
    redoStack: [],
    selectedId: null,
    imgCache: new Map(), // dataUrl -> HTMLImageElement
    pointerDown: false,
    dragMode: null, // 'draw' | 'move' | 'resize'
    startPt: null,
    draftEdit: null,
    moveStartSnapshot: null,
    baseImgNaturalW: 595,
    baseImgNaturalH: 842,
    pageWidthPt: 595,
    pageHeightPt: 842,
    pageTextLines: [],
    pageIsScanned: false,
    textLinesCache: new Map(),
    hoveredLineId: null,
    activeInlineTargetId: null,
    bgSampleCanvas: null,
    fontCategoryMap: new Map(),
    fontCatalogLoaded: false,
    activeFontBadge: '',
  };

  function toCssFontStack(fontFamily = 'Arial') {
    const raw = String(fontFamily || 'Arial').trim();
    const low = raw.toLowerCase();
    if (low === 'helvetica') return '"Helvetica Neue", Helvetica, Arial, sans-serif';
    if (low === 'times' || low === 'times roman') return '"Times New Roman", Times, Georgia, serif';
    if (low === 'courier') return '"Courier New", Courier, Consolas, monospace';
    const cat = ed.fontCategoryMap.get(low) || (/mono|courier|consolas|console/i.test(raw) ? 'monospace' : /times|serif|cambria|georgia|garamond|palatino|antiqua|bookman|century(?!\s*gothic)|constantia/i.test(raw) ? 'serif' : 'sans-serif');
    const safeName = raw.replace(/"/g, '');
    return `"${safeName}", ${cat === 'monospace' ? '"Courier New", monospace' : cat === 'serif' ? 'Georgia, serif' : 'Arial, sans-serif'}`;
  }

  function ensureFontOptionSelected(fontFamily) {
    const sel = $('ed-font');
    if (!sel || !fontFamily) return;
    const raw = String(fontFamily).trim();
    const legacyMap = { helvetica: 'Helvetica', times: 'Times Roman', courier: 'Courier' };
    const target = legacyMap[raw.toLowerCase()] || raw;
    const existing = Array.from(sel.options).find((o) => o.value.toLowerCase() === target.toLowerCase());
    if (existing) {
      sel.value = existing.value;
    } else {
      const opt = document.createElement('option');
      opt.value = target;
      opt.textContent = target;
      sel.insertBefore(opt, sel.firstChild);
      sel.value = target;
    }
  }

  async function loadEditorFontCatalog() {
    if (ed.fontCatalogLoaded) return;
    try {
      const res = await window.pdfApi.getAvailableFonts();
      if (!res?.ok) return;
      const sel = $('ed-font');
      if (!sel) return;
      const prevVal = sel.value;
      sel.innerHTML = '';
      ed.fontCategoryMap.clear();

      const addGroup = (label, list) => {
        if (!list || list.length === 0) return;
        const grp = document.createElement('optgroup');
        grp.label = `${label} (${list.length})`;
        for (const f of list) {
          ed.fontCategoryMap.set(f.name.toLowerCase(), f.category || 'sans-serif');
          const opt = document.createElement('option');
          opt.value = f.name;
          opt.textContent = f.name;
          grp.appendChild(opt);
        }
        sel.appendChild(grp);
      };

      addGroup('Font Dokumen Populer', res.popular);
      addGroup('Semua Font Windows Terpasang', res.system);
      addGroup('Font Standar PDF', res.standard);

      ed.fontCatalogLoaded = true;
      if (prevVal && Array.from(sel.options).some((o) => o.value === prevVal)) {
        sel.value = prevVal;
      } else if (sel.options.length > 0) {
        sel.selectedIndex = 0;
      }
    } catch {
      // keep fallback options
    }
  }
  loadEditorFontCatalog();

  function cloneEdits(list) {
    return JSON.parse(JSON.stringify(list));
  }

  function pushUndo() {
    ed.undoStack.push(cloneEdits(ed.edits));
    if (ed.undoStack.length > 50) ed.undoStack.shift();
    ed.redoStack = [];
    syncEditorControls();
  }

  function syncPropsBarFromItem(item) {
    if (!item) return;
    if (item.color) $('ed-color').value = item.color;
    if (item.fontFamily) ensureFontOptionSelected(item.fontFamily);
    if (item.fontSize) $('ed-fontsize').value = +(Number(item.fontSize) || 12).toFixed(1);
    $('ed-bold').checked = Boolean(item.bold);
    $('ed-italic').checked = Boolean(item.italic);
    const weightLbl = item.bold && item.italic ? 'Bold Italic' : item.bold ? 'Bold' : item.italic ? 'Italic' : 'Regular';
    const sizeLbl = `${+(Number(item.fontSize) || 12).toFixed(1)}pt`;
    if (item.originalPdfFont) {
      ed.activeFontBadge = item.fontMatchedExact
        ? `Font Cocok 100%: ${item.fontFamily} (${weightLbl} • ${sizeLbl})`
        : `Font PDF "${item.originalPdfFont}" → ${item.fontFamily} (${weightLbl} • ${sizeLbl})`;
    } else if (item.fontFamily) {
      ed.activeFontBadge = `Font: ${item.fontFamily} (${weightLbl} • ${sizeLbl})`;
    }
    updateEditorModeBanner();
  }

  function sampleBgColorForBox(xNorm, yNorm, wNorm, hNorm) {
    const sc = ed.bgSampleCanvas;
    if (!sc || !sc.width || !sc.height) return '#ffffff';
    try {
      const ctx = sc.getContext('2d', { willReadFrequently: true });
      const sw = sc.width;
      const sh = sc.height;
      const x = Math.round(xNorm * sw);
      const y = Math.round(yNorm * sh);
      const w = Math.max(2, Math.round(wNorm * sw));
      const h = Math.max(2, Math.round(hNorm * sh));
      const pts = [
        [x - 3, y + Math.floor(h / 2)],
        [x + w + 3, y + Math.floor(h / 2)],
        [x + Math.floor(w / 2), y - 3],
        [x + Math.floor(w / 2), y + h + 3],
        [x - 3, y - 3],
        [x + w + 3, y - 3],
        [x - 3, y + h + 3],
        [x + w + 3, y + h + 3],
      ];
      const rs = [];
      const gs = [];
      const bs = [];
      for (const [px, py] of pts) {
        const cx = Math.max(0, Math.min(sw - 1, px));
        const cy = Math.max(0, Math.min(sh - 1, py));
        const data = ctx.getImageData(cx, cy, 1, 1).data;
        rs.push(data[0]);
        gs.push(data[1]);
        bs.push(data[2]);
      }
      const med = (arr) => {
        arr.sort((a, b) => a - b);
        return arr[Math.floor(arr.length / 2)];
      };
      const toHex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
      return `#${toHex(med(rs))}${toHex(med(gs))}${toHex(med(bs))}`;
    } catch {
      return '#ffffff';
    }
  }

  function updateEditorModeBanner() {
    const banner = $('ed-mode-banner');
    if (!banner) return;
    if (!ed.filePath) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    if (ed.pageIsScanned) {
      banner.classList.add('warning');
      banner.innerHTML = `<span>Halaman ${ed.pageIndex + 1} berupa gambar/hasil scan (tidak ada lapisan teks digital). Gunakan <strong>Whiteout</strong> lalu <strong>+ Teks Baru</strong> untuk mengubah tulisan.</span>`;
    } else {
      banner.classList.remove('warning');
      const tip =
        ed.tool === 'edit-text'
          ? 'Klik langsung tulisan mana saja di halaman untuk mengedit atau menghapusnya.'
          : 'Pilih tombol <strong>Edit Teks PDF</strong> (atau klik ganda tulisan) untuk mengedit teks asli PDF.';
      const badgeHtml = ed.activeFontBadge
        ? `<span class="font-match-chip">${escapeHtml(ed.activeFontBadge)}</span>`
        : '';
      banner.innerHTML = `<span>${ed.pageTextLines.length} baris teks PDF terdeteksi di Hal ${ed.pageIndex + 1} &mdash; ${tip}</span>${badgeHtml}`;
    }
  }

  function syncEditorControls() {
    const hasDoc = Boolean(ed.filePath && ed.pageCount > 0);
    const hasEdits = ed.edits.length > 0;
    $('btn-ed-prev').disabled = !hasDoc || ed.pageIndex <= 0;
    $('btn-ed-next').disabled = !hasDoc || ed.pageIndex >= ed.pageCount - 1;
    $('ed-page-info').textContent = hasDoc ? `Hal ${ed.pageIndex + 1} / ${ed.pageCount}` : 'Hal - / -';
    $('ed-zoom-label').textContent = `${Math.round(ed.zoom * 100)}%`;
    $('btn-ed-undo').disabled = ed.undoStack.length === 0;
    $('btn-ed-redo').disabled = ed.redoStack.length === 0;
    $('btn-ed-delete-sel').disabled = !ed.selectedId;
    $('btn-ed-clear-page').disabled = !ed.edits.some((e) => e.pageIndex === ed.pageIndex);
    $('btn-ed-save').disabled = !hasDoc || !hasEdits;
    if ($('btn-ed-save-as')) $('btn-ed-save-as').disabled = !hasDoc;
    if ($('btn-ed-print')) $('btn-ed-print').disabled = !hasDoc;
    $('ed-edit-count').textContent = hasEdits ? `${ed.edits.length} perubahan • Belum disimpan` : hasDoc ? 'Tersimpan' : '0 perubahan';
    if ($('view-editor')?.classList.contains('active') && ed.filePath) {
      document.title = `${hasEdits ? '* ' : ''}${fileBaseName(ed.filePath)} — Edit PDF — PDF Studio Pro`;
    }
  }

  function setTool(toolName) {
    ed.tool = toolName;
    if (toolName !== 'select' && toolName !== 'edit-text') ed.selectedId = null;
    if (toolName !== 'edit-text') ed.hoveredLineId = null;
    document.querySelectorAll('[data-ed-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.edTool === toolName);
    });
    const canvas = $('editor-draw-canvas');
    if (canvas) {
      canvas.style.cursor =
        toolName === 'select' || toolName === 'edit-text'
          ? 'default'
          : toolName === 'text'
          ? 'text'
          : 'crosshair';
    }
    updateEditorModeBanner();
    redrawEditorCanvas();
    syncEditorControls();
  }

  document.querySelectorAll('[data-ed-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.edTool));
  });

  // Live style updates for currently selected text / edit-text object
  function applyPropChangeToSelected(updater) {
    if (!ed.selectedId) return;
    const item = ed.edits.find((i) => i.id === ed.selectedId && (i.type === 'text' || i.type === 'edit-text'));
    if (!item) return;
    pushUndo();
    const target = ed.edits.find((i) => i.id === ed.selectedId);
    if (!target) return;
    updater(target);
    redrawEditorCanvas();
    syncEditorControls();
  }

  $('ed-color').addEventListener('change', () => applyPropChangeToSelected((it) => { it.color = $('ed-color').value; }));
  $('ed-font').addEventListener('change', () => applyPropChangeToSelected((it) => {
    it.fontFamily = $('ed-font').value;
    syncPropsBarFromItem(it);
  }));
  $('ed-fontsize').addEventListener('change', () => applyPropChangeToSelected((it) => {
    it.fontSize = Math.max(5, Math.min(96, Number($('ed-fontsize').value) || 12));
    syncPropsBarFromItem(it);
  }));
  $('ed-bold').addEventListener('change', () => applyPropChangeToSelected((it) => {
    it.bold = $('ed-bold').checked;
    syncPropsBarFromItem(it);
  }));
  $('ed-italic').addEventListener('change', () => applyPropChangeToSelected((it) => {
    it.italic = $('ed-italic').checked;
    syncPropsBarFromItem(it);
  }));

  function getCanvasNormPt(canvas, evt) {
    const rect = canvas.getBoundingClientRect();
    return {
      xNorm: Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width))),
      yNorm: Math.max(0, Math.min(1, (evt.clientY - rect.top) / Math.max(1, rect.height))),
    };
  }

  function findOriginalTextLineAt(px, py, cw, ch) {
    for (const line of ed.pageTextLines) {
      const lx = line.xNorm * cw;
      const ly = line.yNorm * ch;
      const lw = line.wNorm * cw;
      const lh = line.hNorm * ch;
      if (px >= lx - 4 && px <= lx + lw + 4 && py >= ly - 3 && py <= ly + lh + 3) {
        return line;
      }
    }
    return null;
  }

  function getEditBox(item, cw, ch) {
    const ptHeight = Math.max(1, ed.pageHeightPt || 842);
    if (item.type === 'edit-text') {
      const fontPx = Math.max(8, (Number(item.fontSize) || 12) * (ch / ptHeight));
      const lines = String(item.text || '').split('\n');
      const maxLen = Math.max(...lines.map((l) => l.length), 1);
      const estW = item.text && item.text.trim() ? Math.max((item.wNorm || 0.08) * cw, maxLen * fontPx * 0.58 + 8) : (item.origWNorm || 0.08) * cw;
      const estH = Math.max((item.origHNorm || 0.025) * ch, lines.length * fontPx * 1.25);
      return { x: item.xNorm * cw, y: item.yNorm * ch, w: estW, h: estH };
    }
    if (item.type === 'text') {
      const fontPx = ((Number(item.fontSize) || 14) / ptHeight) * ch * 1.15;
      const lines = String(item.text || '').split('\n');
      const maxLen = Math.max(...lines.map((l) => l.length), 3);
      const w = Math.max(40, maxLen * fontPx * 0.58 + 10);
      const h = Math.max(18, lines.length * fontPx * 1.25 + 6);
      return { x: item.xNorm * cw, y: item.yNorm * ch, w, h };
    }
    if (item.type === 'line' || item.type === 'arrow') {
      const x1 = item.x1Norm * cw;
      const y1 = item.y1Norm * ch;
      const x2 = item.x2Norm * cw;
      const y2 = item.y2Norm * ch;
      return { x: Math.min(x1, x2) - 6, y: Math.min(y1, y2) - 6, w: Math.abs(x2 - x1) + 12, h: Math.abs(y2 - y1) + 12 };
    }
    if (item.type === 'pen' && item.points?.length) {
      const xs = item.points.map((p) => p.xNorm * cw);
      const ys = item.points.map((p) => p.yNorm * ch);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      return { x: minX - 6, y: minY - 6, w: Math.max(...xs) - minX + 12, h: Math.max(...ys) - minY + 12 };
    }
    return {
      x: (item.xNorm || 0) * cw,
      y: (item.yNorm || 0) * ch,
      w: (item.wNorm || 0.1) * cw,
      h: (item.hNorm || 0.05) * ch,
    };
  }

  function drawSingleEdit(ctx, item, cw, ch) {
    ctx.save();
    ctx.globalAlpha = item.opacity ?? 1;
    const ptHeight = Math.max(1, ed.pageHeightPt || 842);
    const ptWidth = Math.max(1, ed.pageWidthPt || 595);

    if (item.type === 'edit-text') {
      // Mask original PDF pixels in live preview using exact sampled page background color
      const ox = (item.origXNorm ?? item.xNorm) * cw;
      const oy = (item.origYNorm ?? item.yNorm) * ch;
      const ow = (item.origWNorm ?? item.wNorm ?? 0.1) * cw;
      const oh = (item.origHNorm ?? item.hNorm ?? 0.025) * ch;
      ctx.fillStyle = item.previewBgColor || '#ffffff';
      ctx.fillRect(ox - 2, oy - 1, ow + 4, oh + 2);

      if (item.id !== ed.activeInlineTargetId) {
        const textStr = String(item.text ?? '');
        if (textStr.trim()) {
          const fontPx = Math.max(7, (Number(item.fontSize) || 12) * (ch / ptHeight));
          const fam = toCssFontStack(item.fontFamily);
          const weight = item.bold ? 'bold' : 'normal';
          const style = item.italic ? 'italic' : 'normal';
          ctx.font = `${style} ${weight} ${fontPx}px ${fam}`;
          ctx.textBaseline = 'alphabetic';
          ctx.fillStyle = item.color || '#0f172a';
          const lines = textStr.split('\n');
          const lh = fontPx * 1.25;
          const tx = item.xNorm * cw;
          const baseY =
            item.baselineYNorm !== undefined && item.baselineYNorm !== null
              ? item.baselineYNorm * ch
              : item.yNorm * ch + fontPx * 0.85;
          lines.forEach((line, idx) => ctx.fillText(line, tx, baseY + idx * lh));
        } else if (item.id === ed.selectedId || ed.tool === 'edit-text') {
          ctx.strokeStyle = 'rgba(220, 38, 38, 0.45)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(ox, oy, ow, oh);
          ctx.setLineDash([]);
        }
      }
    } else if (item.type === 'whiteout') {
      ctx.fillStyle = item.fillColor || '#ffffff';
      ctx.fillRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'highlight') {
      ctx.globalAlpha = item.opacity ?? 0.38;
      ctx.fillStyle = item.color || '#facc15';
      ctx.fillRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'rect') {
      ctx.strokeStyle = item.strokeColor || '#dc2626';
      ctx.lineWidth = (Number(item.strokeWidth) || 2) * (cw / ptWidth);
      ctx.strokeRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'ellipse') {
      ctx.strokeStyle = item.strokeColor || '#2563eb';
      ctx.lineWidth = (Number(item.strokeWidth) || 2) * (cw / ptWidth);
      const rx = (item.wNorm * cw) / 2;
      const ry = (item.hNorm * ch) / 2;
      ctx.beginPath();
      ctx.ellipse(item.xNorm * cw + rx, item.yNorm * ch + ry, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (item.type === 'line' || item.type === 'arrow') {
      const x1 = item.x1Norm * cw;
      const y1 = item.y1Norm * ch;
      const x2 = item.x2Norm * cw;
      const y2 = item.y2Norm * ch;
      const sw = (Number(item.strokeWidth) || 2.5) * (cw / ptWidth);
      ctx.strokeStyle = item.strokeColor || '#dc2626';
      ctx.fillStyle = item.strokeColor || '#dc2626';
      ctx.lineWidth = sw;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (item.type === 'arrow') {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = Math.max(10, sw * 4.2);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
    } else if (item.type === 'pen' && item.points?.length >= 2) {
      ctx.strokeStyle = item.strokeColor || '#0f172a';
      ctx.lineWidth = (Number(item.strokeWidth) || 2.2) * (cw / ptWidth);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      item.points.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.xNorm * cw, pt.yNorm * ch);
        else ctx.lineTo(pt.xNorm * cw, pt.yNorm * ch);
      });
      ctx.stroke();
    } else if (item.type === 'text') {
      if (item.id !== ed.activeInlineTargetId) {
        const fontPx = Math.max(8, (Number(item.fontSize) || 14) * (ch / ptHeight));
        const fam = toCssFontStack(item.fontFamily);
        const weight = item.bold ? 'bold' : 'normal';
        const style = item.italic ? 'italic' : 'normal';
        ctx.font = `${style} ${weight} ${fontPx}px ${fam}`;
        ctx.textBaseline = 'top';
        const lines = String(item.text || '').split('\n');
        const lh = fontPx * 1.25;
        const tx = item.xNorm * cw;
        const ty = item.yNorm * ch;
        if (item.bgColor && item.bgColor !== 'none') {
          const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width), 24);
          ctx.fillStyle = item.bgColor;
          ctx.fillRect(tx - 3, ty - 2, maxW + 8, lines.length * lh + 4);
        }
        ctx.fillStyle = item.color || '#0f172a';
        lines.forEach((line, idx) => ctx.fillText(line, tx, ty + idx * lh));
      }
    } else if (item.type === 'stamp') {
      ctx.globalAlpha = item.opacity ?? 0.85;
      const x = item.xNorm * cw;
      const y = item.yNorm * ch;
      const w = item.wNorm * cw;
      const h = item.hNorm * ch;
      const col = item.color || '#059669';
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(2, 2.2 * (cw / ptWidth));
      ctx.strokeRect(x, y, w, h);
      const label = String(item.label || 'DISETUJUI').toUpperCase();
      const fontPx = Math.max(10, Math.min(h * 0.52, (w - 14) / Math.max(1, label.length * 0.62)));
      ctx.fillStyle = col;
      ctx.font = `bold ${fontPx}px Arial, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + w / 2, y + h / 2);
    } else if (item.type === 'image' && item.imageDataUrl) {
      let cached = ed.imgCache.get(item.imageDataUrl);
      if (!cached) {
        cached = new Image();
        cached.onload = () => redrawEditorCanvas();
        cached.src = item.imageDataUrl;
        ed.imgCache.set(item.imageDataUrl, cached);
      }
      if (cached.complete && cached.naturalWidth > 0) {
        ctx.drawImage(cached, item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
      }
    }

    // Selection frame & resize handle
    if (item.id && item.id === ed.selectedId && item.id !== ed.activeInlineTargetId) {
      const box = getEditBox(item, cw, ch);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = item.type === 'edit-text' ? '#059669' : '#2563eb';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(box.x - 2, box.y - 2, box.w + 4, box.h + 4);
      ctx.setLineDash([]);
      if (['whiteout', 'highlight', 'rect', 'ellipse', 'stamp', 'image'].includes(item.type)) {
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(box.x + box.w - 4, box.y + box.h - 4, 9, 9);
      }
    }

    ctx.restore();
  }

  function redrawEditorCanvas() {
    const canvas = $('editor-draw-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    const pageEdits = ed.edits.filter((e) => e.pageIndex === ed.pageIndex);

    // Draw Acrobat-style subtle clickable outlines over original PDF text lines in 'edit-text' mode
    if (ed.tool === 'edit-text' && ed.pageTextLines.length > 0) {
      const editedSourceIds = new Set(pageEdits.filter((e) => e.type === 'edit-text' && e.sourceLineId).map((e) => e.sourceLineId));
      ctx.save();
      for (const line of ed.pageTextLines) {
        if (editedSourceIds.has(line.id) || line.id === ed.activeInlineTargetId) continue;
        const x = line.xNorm * cw;
        const y = line.yNorm * ch;
        const w = line.wNorm * cw;
        const h = line.hNorm * ch;
        const isHover = line.id === ed.hoveredLineId;
        if (isHover) {
          ctx.fillStyle = 'rgba(37, 99, 235, 0.09)';
          ctx.fillRect(x - 2, y - 1, w + 4, h + 2);
          ctx.strokeStyle = '#2563eb';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([]);
          ctx.strokeRect(x - 2, y - 1, w + 4, h + 2);
        } else {
          ctx.strokeStyle = 'rgba(37, 99, 235, 0.24)';
          ctx.lineWidth = 0.9;
          ctx.setLineDash([3, 3]);
          ctx.strokeRect(x - 1, y - 1, w + 2, h + 2);
        }
      }
      ctx.restore();
    }

    for (const item of pageEdits) {
      drawSingleEdit(ctx, item, cw, ch);
    }
    if (ed.draftEdit) {
      drawSingleEdit(ctx, ed.draftEdit, cw, ch);
    }
  }

  function openInlineTextBox(pt, existingEdit = null, sourceLine = null) {
    const stage = $('ed-stage');
    const canvas = $('editor-draw-canvas');
    stage.querySelector('.inline-ed-input')?.remove();

    const isDirectPdfEdit = Boolean(sourceLine || existingEdit?.type === 'edit-text');
    const targetRef = existingEdit || sourceLine;
    if (targetRef) syncPropsBarFromItem(targetRef);

    const ptHeight = Math.max(1, ed.pageHeightPt || 842);
    const cw = canvas?.width || 600;
    const ch = canvas?.height || 842;

    const fontSize = targetRef ? Number(targetRef.fontSize) || 12 : Number($('ed-fontsize').value) || 12;
    const fontFamily = targetRef ? targetRef.fontFamily || 'Arial' : $('ed-font').value;
    const bold = targetRef ? Boolean(targetRef.bold) : $('ed-bold').checked;
    const italic = targetRef ? Boolean(targetRef.italic) : $('ed-italic').checked;
    const color = targetRef ? targetRef.color || '#0f172a' : $('ed-color').value;
    const previewBg = isDirectPdfEdit
      ? existingEdit?.previewBgColor ||
        sampleBgColorForBox(sourceLine.xNorm, sourceLine.yNorm, sourceLine.wNorm, sourceLine.hNorm)
      : existingEdit
      ? existingEdit.bgColor
      : $('ed-text-bg').checked
      ? '#ffffff'
      : 'transparent';

    const displayFontPx = Math.max(10, fontSize * (ch / ptHeight));
    const xNorm = existingEdit ? existingEdit.xNorm : sourceLine ? sourceLine.xNorm : pt.xNorm;
    const yNorm = existingEdit ? existingEdit.yNorm : sourceLine ? sourceLine.yNorm : pt.yNorm;
    const origPixelW = isDirectPdfEdit
      ? (existingEdit ? existingEdit.origWNorm || existingEdit.wNorm || 0.2 : sourceLine.wNorm) * cw
      : 170;
    const origPixelH = isDirectPdfEdit
      ? (existingEdit ? existingEdit.origHNorm || existingEdit.hNorm || 0.03 : sourceLine.hNorm) * ch
      : 32;

    const ta = document.createElement('textarea');
    ta.className = 'inline-ed-input';
    ta.placeholder = isDirectPdfEdit
      ? 'Edit teks... (kosongkan & Enter untuk hapus baris ini)'
      : 'Ketik teks di sini... (Enter untuk simpan, Shift+Enter baris baru)';
    ta.value = existingEdit ? existingEdit.text : sourceLine ? sourceLine.text : '';
    ta.rows = Math.max(1, ta.value.split('\n').length);

    Object.assign(ta.style, {
      position: 'absolute',
      left: `${Math.max(0, xNorm * cw - 3)}px`,
      top: `${Math.max(0, yNorm * ch - 3)}px`,
      minWidth: `${Math.max(140, Math.min(cw - xNorm * cw + 6, Math.round(origPixelW + 46)))}px`,
      minHeight: `${Math.max(26, Math.round(origPixelH + 8))}px`,
      padding: '2px 5px',
      fontSize: `${displayFontPx.toFixed(1)}px`,
      lineHeight: '1.22',
      color,
      background: previewBg === 'transparent' || previewBg === 'none' ? 'rgba(255,255,255,0.94)' : previewBg,
      border: '2px solid #2563eb',
      borderRadius: '4px',
      boxShadow: '0 4px 14px rgba(37, 99, 235, 0.22)',
      outline: 'none',
      zIndex: 20,
      resize: 'both',
      overflow: 'hidden',
      fontFamily: toCssFontStack(fontFamily),
      fontWeight: bold ? 'bold' : 'normal',
      fontStyle: italic ? 'italic' : 'normal',
    });

    const autoGrow = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(26, ta.scrollHeight + 4)}px`;
    };
    ta.addEventListener('input', autoGrow);

    ed.activeInlineTargetId = existingEdit ? existingEdit.id : sourceLine ? sourceLine.id : null;
    redrawEditorCanvas();

    stage.appendChild(ta);
    autoGrow();
    const openedAt = Date.now();
    setTimeout(() => {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }, 0);

    let committed = false;
    const cleanup = () => {
      ed.activeInlineTargetId = null;
      ta.remove();
    };

    const commit = () => {
      if (committed) return;
      committed = true;
      const rawVal = ta.value;
      const val = rawVal.replace(/\r\n/g, '\n').trimEnd();
      cleanup();

      if (existingEdit) {
        if (existingEdit.type === 'edit-text') {
          if (val !== existingEdit.text) {
            pushUndo();
            const target = ed.edits.find((i) => i.id === existingEdit.id);
            if (target) target.text = val;
          }
          ed.selectedId = existingEdit.id;
        } else {
          if (!val.trim()) {
            redrawEditorCanvas();
            syncEditorControls();
            return;
          }
          if (val !== existingEdit.text) {
            pushUndo();
            const target = ed.edits.find((i) => i.id === existingEdit.id);
            if (target) target.text = val;
          }
          ed.selectedId = existingEdit.id;
        }
      } else if (sourceLine) {
        // Direct edit of an original PDF text line (empty string deletes the line cleanly!)
        if (val === sourceLine.text) {
          redrawEditorCanvas();
          syncEditorControls();
          return;
        }
        pushUndo();
        const newObj = {
          id: `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'edit-text',
          sourceLineId: sourceLine.id,
          pageIndex: ed.pageIndex,
          origXNorm: sourceLine.xNorm,
          origYNorm: sourceLine.yNorm,
          origWNorm: sourceLine.wNorm,
          origHNorm: sourceLine.hNorm,
          xNorm: sourceLine.xNorm,
          yNorm: sourceLine.yNorm,
          wNorm: sourceLine.wNorm,
          hNorm: sourceLine.hNorm,
          baselineYNorm: sourceLine.baselineYNorm,
          previewBgColor: previewBg,
          origText: sourceLine.text,
          origWidthPt: sourceLine.origWidthPt || 0,
          origMatchedFontFamily: sourceLine.fontFamily,
          originalPdfFont: sourceLine.originalPdfFont || '',
          fontMatchedExact: Boolean(sourceLine.fontMatchedExact),
          text: val,
          fontFamily,
          fontSize,
          bold,
          italic,
          color,
          opacity: 1,
        };
        ed.edits.push(newObj);
        ed.selectedId = newObj.id;
      } else {
        if (!val.trim()) {
          redrawEditorCanvas();
          syncEditorControls();
          return;
        }
        pushUndo();
        const newObj = {
          id: `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'text',
          pageIndex: ed.pageIndex,
          xNorm: pt.xNorm,
          yNorm: pt.yNorm,
          text: val,
          fontFamily: $('ed-font').value,
          fontSize: Number($('ed-fontsize').value) || 15,
          bold: $('ed-bold').checked,
          italic: $('ed-italic').checked,
          color: $('ed-color').value,
          bgColor: $('ed-text-bg').checked ? '#ffffff' : 'none',
          opacity: 1,
        };
        ed.edits.push(newObj);
        ed.selectedId = newObj.id;
      }
      redrawEditorCanvas();
      syncEditorControls();
    };

    ta.addEventListener('blur', () => {
      if (Date.now() - openedAt < 160) {
        ta.focus();
        return;
      }
      commit();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        committed = true;
        cleanup();
        redrawEditorCanvas();
      }
    });
  }

  function bindCanvasEvents(canvas) {
    canvas.addEventListener('dblclick', (e) => {
      if (ed.tool !== 'select' && ed.tool !== 'edit-text') return;
      const pt = getCanvasNormPt(canvas, e);
      const px = pt.xNorm * canvas.width;
      const py = pt.yNorm * canvas.height;
      const pageEdits = ed.edits.filter((i) => i.pageIndex === ed.pageIndex).reverse();
      const hit = pageEdits.find((item) => {
        if (item.type !== 'text' && item.type !== 'edit-text') return false;
        const b = getEditBox(item, canvas.width, canvas.height);
        return px >= b.x - 4 && px <= b.x + b.w + 4 && py >= b.y - 4 && py <= b.y + b.h + 4;
      });
      if (hit) {
        openInlineTextBox(pt, hit, null);
        return;
      }
      const origLine = findOriginalTextLineAt(px, py, canvas.width, canvas.height);
      if (origLine) {
        const linked = ed.edits.find((i) => i.pageIndex === ed.pageIndex && i.type === 'edit-text' && i.sourceLineId === origLine.id);
        openInlineTextBox(pt, linked || null, linked ? null : origLine);
      }
    });

    canvas.addEventListener('pointerleave', () => {
      if (ed.hoveredLineId) {
        ed.hoveredLineId = null;
        redrawEditorCanvas();
      }
    });

    canvas.addEventListener('pointerdown', (e) => {
      const pt = getCanvasNormPt(canvas, e);
      ed.startPt = pt;

      if (ed.tool === 'edit-text') {
        const px = pt.xNorm * canvas.width;
        const py = pt.yNorm * canvas.height;
        const pageEdits = ed.edits.filter((i) => i.pageIndex === ed.pageIndex).reverse();
        const hitEdit = pageEdits.find((item) => {
          if (item.type !== 'edit-text' && item.type !== 'text') return false;
          const b = getEditBox(item, canvas.width, canvas.height);
          return px >= b.x - 4 && px <= b.x + b.w + 4 && py >= b.y - 4 && py <= b.y + b.h + 4;
        });
        if (hitEdit) {
          e.preventDefault();
          openInlineTextBox(pt, hitEdit, null);
          return;
        }
        const origLine = findOriginalTextLineAt(px, py, canvas.width, canvas.height);
        if (origLine) {
          e.preventDefault();
          const linked = ed.edits.find((i) => i.pageIndex === ed.pageIndex && i.type === 'edit-text' && i.sourceLineId === origLine.id);
          openInlineTextBox(pt, linked || null, linked ? null : origLine);
          return;
        }
        if (ed.pageIsScanned) {
          showToast('Halaman ini berupa hasil scan/gambar. Gunakan Whiteout + Teks Baru untuk mengubah tulisan.', 'warning');
        }
        ed.selectedId = null;
        redrawEditorCanvas();
        syncEditorControls();
        return;
      }

      if (ed.tool === 'text') {
        e.preventDefault();
        openInlineTextBox(pt, null, null);
        return;
      }

      if (ed.tool === 'stamp') {
        pushUndo();
        const label = $('ed-stamp-label').value;
        const stampColors = { DISETUJUI: '#059669', LUNAS: '#059669', RAHASIA: '#dc2626', DITOLAK: '#dc2626', DRAFT: '#d97706', SELESAI: '#2563eb' };
        const wNorm = 0.24;
        const hNorm = 0.065;
        const stamp = {
          id: `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: 'stamp',
          pageIndex: ed.pageIndex,
          xNorm: Math.max(0, Math.min(1 - wNorm, pt.xNorm - wNorm / 2)),
          yNorm: Math.max(0, Math.min(1 - hNorm, pt.yNorm - hNorm / 2)),
          wNorm,
          hNorm,
          label,
          color: stampColors[label] || $('ed-color').value,
          opacity: 0.85,
        };
        ed.edits.push(stamp);
        ed.selectedId = stamp.id;
        setTool('select');
        return;
      }

      if (ed.tool === 'select') {
        const px = pt.xNorm * canvas.width;
        const py = pt.yNorm * canvas.height;
        // Check resize handle of currently selected item first
        const curSel = ed.edits.find((i) => i.id === ed.selectedId && i.pageIndex === ed.pageIndex);
        if (curSel && ['whiteout', 'highlight', 'rect', 'ellipse', 'stamp', 'image'].includes(curSel.type)) {
          const b = getEditBox(curSel, canvas.width, canvas.height);
          if (Math.abs(px - (b.x + b.w)) <= 12 && Math.abs(py - (b.y + b.h)) <= 12) {
            ed.pointerDown = true;
            ed.dragMode = 'resize';
            ed.moveStartSnapshot = cloneEdits(ed.edits);
            canvas.setPointerCapture(e.pointerId);
            return;
          }
        }
        // Hit-test topmost object
        const pageEdits = ed.edits.filter((i) => i.pageIndex === ed.pageIndex).reverse();
        const hit = pageEdits.find((item) => {
          const b = getEditBox(item, canvas.width, canvas.height);
          return px >= b.x - 4 && px <= b.x + b.w + 4 && py >= b.y - 4 && py <= b.y + b.h + 4;
        });
        ed.selectedId = hit ? hit.id : null;
        if (hit) {
          if (hit.type === 'text' || hit.type === 'edit-text') syncPropsBarFromItem(hit);
          ed.pointerDown = true;
          ed.dragMode = 'move';
          ed.moveStartSnapshot = cloneEdits(ed.edits);
          canvas.setPointerCapture(e.pointerId);
        }
        redrawEditorCanvas();
        syncEditorControls();
        return;
      }

      // Drawing tools
      ed.pointerDown = true;
      ed.dragMode = 'draw';
      canvas.setPointerCapture(e.pointerId);
      const id = `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const color = $('ed-color').value;
      const strokeWidth = Number($('ed-stroke-w').value) || 2.5;

      if (ed.tool === 'pen') {
        ed.draftEdit = { id, type: 'pen', pageIndex: ed.pageIndex, points: [pt], strokeColor: color, strokeWidth, opacity: 1 };
      } else if (ed.tool === 'line' || ed.tool === 'arrow') {
        ed.draftEdit = { id, type: ed.tool, pageIndex: ed.pageIndex, x1Norm: pt.xNorm, y1Norm: pt.yNorm, x2Norm: pt.xNorm, y2Norm: pt.yNorm, strokeColor: color, strokeWidth, opacity: 1 };
      } else if (ed.tool === 'whiteout') {
        ed.draftEdit = { id, type: 'whiteout', pageIndex: ed.pageIndex, xNorm: pt.xNorm, yNorm: pt.yNorm, wNorm: 0.01, hNorm: 0.01, fillColor: '#ffffff', opacity: 1 };
      } else if (ed.tool === 'highlight') {
        ed.draftEdit = { id, type: 'highlight', pageIndex: ed.pageIndex, xNorm: pt.xNorm, yNorm: pt.yNorm, wNorm: 0.01, hNorm: 0.01, color: color === '#dc2626' ? '#facc15' : color, opacity: 0.38 };
      } else if (ed.tool === 'rect' || ed.tool === 'ellipse') {
        ed.draftEdit = { id, type: ed.tool, pageIndex: ed.pageIndex, xNorm: pt.xNorm, yNorm: pt.yNorm, wNorm: 0.01, hNorm: 0.01, strokeColor: color, strokeWidth, opacity: 1 };
      }
      redrawEditorCanvas();
    });

    canvas.addEventListener('pointermove', (e) => {
      const pt = getCanvasNormPt(canvas, e);
      if (!ed.pointerDown) {
        if (ed.tool === 'edit-text') {
          const px = pt.xNorm * canvas.width;
          const py = pt.yNorm * canvas.height;
          const pageEdits = ed.edits.filter((i) => i.pageIndex === ed.pageIndex).reverse();
          const hitEdit = pageEdits.find((item) => {
            if (item.type !== 'edit-text' && item.type !== 'text') return false;
            const b = getEditBox(item, canvas.width, canvas.height);
            return px >= b.x - 4 && px <= b.x + b.w + 4 && py >= b.y - 4 && py <= b.y + b.h + 4;
          });
          const hitOrig = hitEdit ? null : findOriginalTextLineAt(px, py, canvas.width, canvas.height);
          const nextHoverId = hitOrig ? hitOrig.id : null;
          canvas.style.cursor = hitEdit || hitOrig ? 'text' : 'default';
          if (nextHoverId !== ed.hoveredLineId) {
            ed.hoveredLineId = nextHoverId;
            redrawEditorCanvas();
          }
        }
        return;
      }

      if (ed.dragMode === 'draw' && ed.draftEdit) {
        const d = ed.draftEdit;
        if (d.type === 'pen') {
          d.points.push(pt);
        } else if (d.type === 'line' || d.type === 'arrow') {
          d.x2Norm = pt.xNorm;
          d.y2Norm = pt.yNorm;
        } else {
          d.xNorm = Math.min(ed.startPt.xNorm, pt.xNorm);
          d.yNorm = Math.min(ed.startPt.yNorm, pt.yNorm);
          d.wNorm = Math.max(0.008, Math.abs(pt.xNorm - ed.startPt.xNorm));
          d.hNorm = Math.max(0.008, Math.abs(pt.yNorm - ed.startPt.yNorm));
        }
        redrawEditorCanvas();
      } else if (ed.dragMode === 'move' && ed.selectedId) {
        const item = ed.edits.find((i) => i.id === ed.selectedId);
        if (!item) return;
        const dx = pt.xNorm - ed.startPt.xNorm;
        const dy = pt.yNorm - ed.startPt.yNorm;
        ed.startPt = pt;
        if (item.type === 'line' || item.type === 'arrow') {
          item.x1Norm += dx;
          item.y1Norm += dy;
          item.x2Norm += dx;
          item.y2Norm += dy;
        } else if (item.type === 'pen') {
          item.points.forEach((p) => {
            p.xNorm += dx;
            p.yNorm += dy;
          });
        } else {
          const prevY = item.yNorm;
          item.xNorm = Math.max(0, Math.min(0.96, item.xNorm + dx));
          item.yNorm = Math.max(0, Math.min(0.96, item.yNorm + dy));
          if (item.type === 'edit-text' && item.baselineYNorm !== undefined && item.baselineYNorm !== null) {
            item.baselineYNorm += item.yNorm - prevY;
          }
        }
        redrawEditorCanvas();
      } else if (ed.dragMode === 'resize' && ed.selectedId) {
        const item = ed.edits.find((i) => i.id === ed.selectedId);
        if (!item) return;
        item.wNorm = Math.max(0.02, pt.xNorm - item.xNorm);
        item.hNorm = Math.max(0.015, pt.yNorm - item.yNorm);
        redrawEditorCanvas();
      }
    });

    canvas.addEventListener('pointerup', () => {
      if (!ed.pointerDown) return;
      ed.pointerDown = false;
      if (ed.dragMode === 'draw' && ed.draftEdit) {
        const d = ed.draftEdit;
        ed.draftEdit = null;
        const valid =
          d.type === 'pen'
            ? d.points.length >= 2
            : d.type === 'line' || d.type === 'arrow'
            ? Math.hypot(d.x2Norm - d.x1Norm, d.y2Norm - d.y1Norm) > 0.008
            : d.wNorm > 0.01 || d.hNorm > 0.01;
        if (valid) {
          pushUndo();
          ed.edits.push(d);
          ed.selectedId = d.id;
        }
      } else if ((ed.dragMode === 'move' || ed.dragMode === 'resize') && ed.moveStartSnapshot) {
        ed.undoStack.push(ed.moveStartSnapshot);
        ed.redoStack = [];
        ed.moveStartSnapshot = null;
      }
      ed.dragMode = null;
      redrawEditorCanvas();
      syncEditorControls();
    });
  }

  async function renderEditorPage() {
    if (!ed.filePath) return;
    const pw = $('ed-pw').value || '';
    const pageIdx = ed.pageIndex;

    const cachedLines = ed.textLinesCache.get(pageIdx);
    const [res, textRes] = await Promise.all([
      window.pdfApi.renderPagePreview({
        filePath: ed.filePath,
        password: pw,
        pageIndex: pageIdx,
        scale: 1.45,
      }),
      cachedLines
        ? Promise.resolve(cachedLines)
        : window.pdfApi.extractEditableTextLines({
            filePath: ed.filePath,
            password: pw,
            pageIndex: pageIdx,
          }),
    ]);

    if (!res.ok) {
      $('ed-stage').innerHTML = `<div style="padding:56px; color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }

    if (textRes?.ok) {
      ed.textLinesCache.set(pageIdx, textRes);
      ed.pageTextLines = textRes.lines || [];
      ed.pageIsScanned = Boolean(textRes.isLikelyScanned);
      ed.pageWidthPt = textRes.pageWidthPt || 595;
      ed.pageHeightPt = textRes.pageHeightPt || 842;
    } else {
      ed.pageTextLines = [];
      ed.pageIsScanned = false;
    }
    ed.hoveredLineId = null;

    ed.pageCount = res.pageCount;
    const stage = $('ed-stage');
    stage.innerHTML = `<img class="editor-bg-img" id="ed-bg-img" src="${res.dataUrl}" alt="Halaman PDF" /><canvas id="editor-draw-canvas"></canvas>`;

    const bgImg = $('ed-bg-img');
    const canvas = $('editor-draw-canvas');

    const initStage = () => {
      ed.baseImgNaturalW = bgImg.naturalWidth || 595;
      ed.baseImgNaturalH = bgImg.naturalHeight || 842;
      // Prepare offscreen sampling canvas for accurate live background masking
      try {
        const sc = document.createElement('canvas');
        sc.width = ed.baseImgNaturalW;
        sc.height = ed.baseImgNaturalH;
        sc.getContext('2d').drawImage(bgImg, 0, 0);
        ed.bgSampleCanvas = sc;
      } catch {
        ed.bgSampleCanvas = null;
      }
      applyEditorZoom();
      bindCanvasEvents(canvas);
      canvas.style.cursor =
        ed.tool === 'select' || ed.tool === 'edit-text'
          ? 'default'
          : ed.tool === 'text'
          ? 'text'
          : 'crosshair';
      updateEditorModeBanner();
      redrawEditorCanvas();
      syncEditorControls();
    };

    if (bgImg.complete && bgImg.naturalWidth > 0) {
      initStage();
    } else {
      bgImg.onload = initStage;
    }
  }

  function applyEditorZoom() {
    const bgImg = $('ed-bg-img');
    const canvas = $('editor-draw-canvas');
    if (!bgImg || !canvas) return;
    const baseFitW = Math.min(760, ed.baseImgNaturalW * 0.82);
    const displayW = Math.round(baseFitW * ed.zoom);
    const displayH = Math.round((ed.baseImgNaturalH / Math.max(1, ed.baseImgNaturalW)) * displayW);
    bgImg.style.width = `${displayW}px`;
    bgImg.style.height = `${displayH}px`;
    canvas.width = displayW;
    canvas.height = displayH;
    redrawEditorCanvas();
    syncEditorControls();
  }

  async function loadPdfIntoEditor(file, presetPassword = '') {
    if (!file) return;
    const info = await window.pdfApi.inspectPdf(file);
    ed.filePath = file;
    ed.pageIndex = 0;
    ed.edits = [];
    ed.undoStack = [];
    ed.redoStack = [];
    ed.selectedId = null;
    ed.pageTextLines = [];
    ed.pageIsScanned = false;
    ed.textLinesCache.clear();
    ed.hoveredLineId = null;
    ed.activeInlineTargetId = null;
    ed.activeFontBadge = '';
    await loadEditorFontCatalog();
    $('ed-result').innerHTML = '';
    $('ed-pw').value = presetPassword || '';
    $('ed-pw').classList.toggle('hidden', !info.needsUserPassword);
    setTool('edit-text');
    if (!info.needsUserPassword || presetPassword) {
      await renderEditorPage();
      if (ed.pageIsScanned) {
        showToast(`"${fileBaseName(file)}" dibuka (PDF hasil scan). Gunakan Whiteout + Teks Baru.`, 'warning');
      } else {
        showToast(`"${fileBaseName(file)}" siap! Klik langsung tulisan mana saja di halaman untuk mengedit.`, 'info');
      }
    } else {
      showToast('File terkunci password. Masukkan password di bilah properti lalu tekan Enter.', 'warning');
      $('ed-pw').focus();
    }
  }

  $('btn-ed-pick').addEventListener('click', async () => {
    const file = await window.pdfApi.pickSinglePdf();
    if (file) await loadPdfIntoEditor(file);
  });

  window.pdfStudio.openInEditor = async (filePath, password = '') => {
    window.pdfStudio.switchView('editor');
    await loadPdfIntoEditor(filePath, password);
  };

  $('ed-pw').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') renderEditorPage();
  });

  $('btn-ed-add-image').addEventListener('click', async () => {
    if (!ed.filePath) return showToast('Buka file PDF terlebih dahulu.', 'warning');
    const imgPath = await window.pdfApi.pickSingleImage();
    if (!imgPath) return;
    const dataUrl = await window.pdfApi.readImageDataUrl(imgPath);
    if (!dataUrl) return;
    const probe = new Image();
    probe.onload = () => {
      pushUndo();
      const wNorm = 0.25;
      const aspect = probe.width / Math.max(1, probe.height);
      const pageAspect = ed.baseImgNaturalW / Math.max(1, ed.baseImgNaturalH);
      const hNorm = (wNorm * pageAspect) / aspect;
      const item = {
        id: `ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: 'image',
        pageIndex: ed.pageIndex,
        xNorm: 0.35,
        yNorm: 0.35,
        wNorm,
        hNorm: Math.min(0.6, Math.max(0.05, hNorm)),
        imageDataUrl: dataUrl,
        opacity: 1,
      };
      ed.edits.push(item);
      ed.selectedId = item.id;
      setTool('select');
      showToast('Gambar ditambahkan! Geser atau tarik pojok kanan bawah untuk mengubah ukuran.', 'success');
    };
    probe.src = dataUrl;
  });

  // Undo / Redo / Delete / Page Nav / Zoom
  $('btn-ed-undo').addEventListener('click', () => {
    if (ed.undoStack.length === 0) return;
    ed.redoStack.push(cloneEdits(ed.edits));
    ed.edits = ed.undoStack.pop();
    ed.selectedId = null;
    redrawEditorCanvas();
    syncEditorControls();
  });

  $('btn-ed-redo').addEventListener('click', () => {
    if (ed.redoStack.length === 0) return;
    ed.undoStack.push(cloneEdits(ed.edits));
    ed.edits = ed.redoStack.pop();
    ed.selectedId = null;
    redrawEditorCanvas();
    syncEditorControls();
  });

  $('btn-ed-delete-sel').addEventListener('click', () => {
    if (!ed.selectedId) return;
    pushUndo();
    ed.edits = ed.edits.filter((i) => i.id !== ed.selectedId);
    ed.selectedId = null;
    redrawEditorCanvas();
    syncEditorControls();
  });

  $('btn-ed-clear-page').addEventListener('click', () => {
    if (!ed.edits.some((i) => i.pageIndex === ed.pageIndex)) return;
    pushUndo();
    ed.edits = ed.edits.filter((i) => i.pageIndex !== ed.pageIndex);
    ed.selectedId = null;
    redrawEditorCanvas();
    syncEditorControls();
  });

  $('btn-ed-prev').addEventListener('click', () => {
    if (ed.pageIndex > 0) {
      ed.pageIndex--;
      ed.selectedId = null;
      renderEditorPage();
    }
  });

  $('btn-ed-next').addEventListener('click', () => {
    if (ed.pageIndex < ed.pageCount - 1) {
      ed.pageIndex++;
      ed.selectedId = null;
      renderEditorPage();
    }
  });

  $('btn-ed-zoom-in').addEventListener('click', () => {
    ed.zoom = Math.min(1.75, +(ed.zoom + 0.15).toFixed(2));
    applyEditorZoom();
  });

  $('btn-ed-zoom-out').addEventListener('click', () => {
    ed.zoom = Math.max(0.65, +(ed.zoom - 0.15).toFixed(2));
    applyEditorZoom();
  });

  // Ctrl+Wheel zoom inside Editor workspace
  $('ed-workspace')?.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey || !ed.filePath) return;
      e.preventDefault();
      ed.zoom = e.deltaY < 0 ? Math.min(1.75, +(ed.zoom + 0.1).toFixed(2)) : Math.max(0.65, +(ed.zoom - 0.1).toFixed(2));
      applyEditorZoom();
    },
    { passive: false }
  );

  // Keyboard shortcuts inside Editor view
  window.addEventListener('keydown', (e) => {
    if (!$('view-editor').classList.contains('active')) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (ctrl && key === 'z' && !e.shiftKey) {
      e.preventDefault();
      $('btn-ed-undo').click();
    } else if (ctrl && (key === 'y' || (key === 'z' && e.shiftKey))) {
      e.preventDefault();
      $('btn-ed-redo').click();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && ed.selectedId) {
      e.preventDefault();
      $('btn-ed-delete-sel').click();
    } else if ((e.key === 'ArrowRight' || e.key === 'PageDown') && !$('btn-ed-next').disabled) {
      e.preventDefault();
      $('btn-ed-next').click();
    } else if ((e.key === 'ArrowLeft' || e.key === 'PageUp') && !$('btn-ed-prev').disabled) {
      e.preventDefault();
      $('btn-ed-prev').click();
    } else if (e.key === 'Home' && ed.filePath && ed.pageIndex > 0) {
      e.preventDefault();
      ed.pageIndex = 0;
      ed.selectedId = null;
      renderEditorPage();
    } else if (e.key === 'End' && ed.filePath && ed.pageIndex < ed.pageCount - 1) {
      e.preventDefault();
      ed.pageIndex = ed.pageCount - 1;
      ed.selectedId = null;
      renderEditorPage();
    }
  });

  // Find & Replace Text in PDF
  $('btn-ed-toggle-replace').addEventListener('click', () => {
    $('ed-find-replace-bar').classList.toggle('hidden');
    if (!$('ed-find-replace-bar').classList.contains('hidden')) {
      $('ed-find-text').focus();
    }
  });

  $('btn-ed-run-replace').addEventListener('click', async () => {
    if (!ed.filePath) return showToast('Buka file PDF terlebih dahulu.', 'warning');
    const findText = $('ed-find-text').value;
    const replaceText = $('ed-replace-text').value;
    if (!findText.trim()) return showToast('Masukkan teks lama yang ingin dicari.', 'warning');

    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(ed.filePath)}_replaced.pdf`);
    if (!savePath) return;

    const btn = $('btn-ed-run-replace');
    btn.disabled = true;
    btn.textContent = 'Mengganti...';
    try {
      const res = await window.pdfApi.findAndReplaceText({
        filePath: ed.filePath,
        password: $('ed-pw').value || '',
        findText,
        replaceText,
        caseSensitive: $('ed-replace-case').checked,
        textColor: null,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('ed-result', {
          title: `Cari & Ganti Selesai (${res.totalReplaced} Teks Diganti)`,
          subtitle: `Teks lama dihapus & diganti dengan "${replaceText}" (${formatBytes(res.outputSize)})`,
          outputPath: res.outputPath,
          isPdf: true,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Ganti Teks (${res.totalReplaced}x)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast(`${res.totalReplaced} teks berhasil diganti!`, 'success');
      } else {
        showToast(res.error || 'Gagal mengganti teks.', 'error');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Ganti Semua & Simpan';
    }
  });

  function commitOpenInlineEditor() {
    const activeTa = document.querySelector('#ed-stage .inline-ed-input');
    if (activeTa) {
      // Pressing synthetic Enter commits cleanly immediately
      activeTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
  }

  let edSaving = false;
  async function saveEditorPdf(mode = 'save') {
    if (edSaving) return { ok: false };
    commitOpenInlineEditor();
    if (!ed.filePath) {
      showToast('Buka file PDF terlebih dahulu.', 'warning');
      return { ok: false };
    }

    const isSaveAs = mode === 'save-as';
    const hasEdits = ed.edits.length > 0;

    if (!isSaveAs && !hasEdits) {
      showToast(`"${fileBaseName(ed.filePath)}" sudah tersimpan (tidak ada perubahan baru).`, 'info');
      return { ok: true, unchanged: true };
    }

    let targetPath = ed.filePath;
    if (isSaveAs) {
      const suggested = hasEdits ? `${stripExt(ed.filePath)}_edited.pdf` : `${stripExt(ed.filePath)}_salinan.pdf`;
      const picked = await window.pdfApi.pickSavePdfPath(suggested);
      if (!picked) return { ok: false, canceled: true };
      targetPath = picked;
    }

    edSaving = true;
    const btnSave = $('btn-ed-save');
    const btnSaveAs = $('btn-ed-save-as');
    if (btnSave) {
      btnSave.disabled = true;
      if (!isSaveAs) btnSave.textContent = 'Menyimpan...';
    }
    if (btnSaveAs) {
      btnSaveAs.disabled = true;
      if (isSaveAs) btnSaveAs.textContent = 'Menyimpan...';
    }

    try {
      let res;
      if (hasEdits) {
        res = await window.pdfApi.applyCanvasEdits({
          filePath: ed.filePath,
          password: $('ed-pw').value || '',
          edits: ed.edits,
          outputPath: targetPath,
        });
      } else {
        res = await window.pdfApi.savePdfCopy({
          sourcePath: ed.filePath,
          outputPath: targetPath,
        });
      }

      if (res.ok) {
        const savedPath = res.outputPath;
        const editCount = hasEdits ? res.editCount : 0;
        const pagesModified = hasEdits ? res.pagesModified : 0;

        // Adopt saved file cleanly as the new current base document (Adobe Acrobat / Word behavior)
        ed.filePath = savedPath;
        ed.edits = [];
        ed.undoStack = [];
        ed.redoStack = [];
        ed.selectedId = null;
        ed.textLinesCache.clear();
        if (hasEdits) $('ed-pw').value = '';
        await renderEditorPage();

        // Sync any open Pembaca PDF tab displaying this file
        window.pdfStudio.refreshReaderIfOpen?.(savedPath);

        renderResultBanner('ed-result', {
          title: isSaveAs
            ? hasEdits
              ? `Disimpan Sebagai File Baru (${editCount} Perubahan di ${pagesModified} Halaman)`
              : `Salinan PDF Berhasil Disimpan`
            : `Tersimpan Langsung (${editCount} Perubahan di ${pagesModified} Halaman)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: savedPath,
          isPdf: true,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: isSaveAs ? (hasEdits ? `Simpan Sebagai (${editCount})` : 'Simpan Salinan') : `Simpan Edit (${editCount})`,
          fileName: res.outputFileName,
          outputPath: savedPath,
          outputSize: res.outputSize,
        });
        showToast(
          isSaveAs
            ? `Berhasil disimpan sebagai "${res.outputFileName}"!`
            : `Perubahan berhasil disimpan ke "${res.outputFileName}"!`,
          'success'
        );
        return res;
      } else {
        showToast(res.error || 'Gagal menyimpan hasil edit PDF.', 'error');
        return res;
      }
    } finally {
      edSaving = false;
      if (btnSave) btnSave.textContent = 'Simpan (Ctrl+S)';
      if (btnSaveAs) btnSaveAs.textContent = 'Simpan Sebagai...';
      syncEditorControls();
    }
  }

  async function printEditorPdf() {
    commitOpenInlineEditor();
    if (!ed.filePath) {
      showToast('Buka file PDF terlebih dahulu untuk mencetak.', 'warning');
      return;
    }
    if (window.pdfStudio.openPrintDialog) {
      await window.pdfStudio.openPrintDialog({
        source: 'editor',
        filePath: ed.filePath,
        fileName: fileBaseName(ed.filePath),
        password: $('ed-pw').value || '',
        pageCount: ed.pageCount || 1,
        currentPage: ed.pageIndex + 1,
        edits: cloneEdits(ed.edits),
      });
    } else {
      const res = await window.pdfApi.printEditorCurrent({
        filePath: ed.filePath,
        password: $('ed-pw').value || '',
        edits: ed.edits,
      });
      if (!res.ok && !res.canceled) {
        showToast(res.error || 'Gagal mencetak PDF.', 'error');
      }
    }
  }

  // Save (Ctrl+S), Save As (Ctrl+Shift+S / F12), and Print (Ctrl+P) buttons
  $('btn-ed-save').addEventListener('click', () => saveEditorPdf('save'));
  $('btn-ed-save-as')?.addEventListener('click', () => saveEditorPdf('save-as'));
  $('btn-ed-print')?.addEventListener('click', printEditorPdf);

  window.pdfStudio.editorActions = {
    hasFile: () => Boolean(ed.filePath),
    getFilePath: () => ed.filePath,
    getPassword: () => $('ed-pw')?.value || '',
    openFile: () => $('btn-ed-pick')?.click(),
    save: () => saveEditorPdf('save'),
    saveAs: () => saveEditorPdf('save-as'),
    print: () => printEditorPdf(),
    zoomIn: () => $('btn-ed-zoom-in')?.click(),
    zoomOut: () => $('btn-ed-zoom-out')?.click(),
    zoomReset: () => {
      if (!ed.filePath) return;
      ed.zoom = 1.0;
      applyEditorZoom();
    },
    openFindReplace: () => {
      $('ed-find-replace-bar')?.classList.remove('hidden');
      $('ed-find-text')?.focus();
    },
  };
})();
