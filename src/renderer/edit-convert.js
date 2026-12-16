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
    tool: 'select', // select | text | whiteout | highlight | rect | ellipse | arrow | line | pen | stamp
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
  };

  function cloneEdits(list) {
    return JSON.parse(JSON.stringify(list));
  }

  function pushUndo() {
    ed.undoStack.push(cloneEdits(ed.edits));
    if (ed.undoStack.length > 50) ed.undoStack.shift();
    ed.redoStack = [];
    syncEditorControls();
  }

  function syncEditorControls() {
    const hasDoc = Boolean(ed.filePath && ed.pageCount > 0);
    $('btn-ed-prev').disabled = !hasDoc || ed.pageIndex <= 0;
    $('btn-ed-next').disabled = !hasDoc || ed.pageIndex >= ed.pageCount - 1;
    $('ed-page-info').textContent = hasDoc ? `Hal ${ed.pageIndex + 1} / ${ed.pageCount}` : 'Hal - / -';
    $('ed-zoom-label').textContent = `${Math.round(ed.zoom * 100)}%`;
    $('btn-ed-undo').disabled = ed.undoStack.length === 0;
    $('btn-ed-redo').disabled = ed.redoStack.length === 0;
    $('btn-ed-delete-sel').disabled = !ed.selectedId;
    $('btn-ed-clear-page').disabled = !ed.edits.some((e) => e.pageIndex === ed.pageIndex);
    $('btn-ed-save').disabled = !hasDoc || ed.edits.length === 0;
    $('ed-edit-count').textContent = `${ed.edits.length} perubahan`;
  }

  function setTool(toolName) {
    ed.tool = toolName;
    if (toolName !== 'select') ed.selectedId = null;
    document.querySelectorAll('[data-ed-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.edTool === toolName);
    });
    const canvas = $('editor-draw-canvas');
    if (canvas) {
      canvas.style.cursor = toolName === 'select' ? 'default' : toolName === 'text' ? 'text' : 'crosshair';
    }
    redrawEditorCanvas();
    syncEditorControls();
  }

  document.querySelectorAll('[data-ed-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.edTool));
  });

  function getCanvasNormPt(canvas, evt) {
    const rect = canvas.getBoundingClientRect();
    return {
      xNorm: Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width))),
      yNorm: Math.max(0, Math.min(1, (evt.clientY - rect.top) / Math.max(1, rect.height))),
    };
  }

  function getEditBox(item, cw, ch) {
    if (item.type === 'text') {
      const fontPx = ((Number(item.fontSize) || 14) / 842) * ch * 1.15;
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

    if (item.type === 'whiteout') {
      ctx.fillStyle = item.fillColor || '#ffffff';
      ctx.fillRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'highlight') {
      ctx.globalAlpha = item.opacity ?? 0.38;
      ctx.fillStyle = item.color || '#facc15';
      ctx.fillRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'rect') {
      ctx.strokeStyle = item.strokeColor || '#dc2626';
      ctx.lineWidth = (Number(item.strokeWidth) || 2) * (cw / 595);
      ctx.strokeRect(item.xNorm * cw, item.yNorm * ch, item.wNorm * cw, item.hNorm * ch);
    } else if (item.type === 'ellipse') {
      ctx.strokeStyle = item.strokeColor || '#2563eb';
      ctx.lineWidth = (Number(item.strokeWidth) || 2) * (cw / 595);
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
      const sw = (Number(item.strokeWidth) || 2.5) * (cw / 595);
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
      ctx.lineWidth = (Number(item.strokeWidth) || 2.2) * (cw / 595);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      item.points.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.xNorm * cw, pt.yNorm * ch);
        else ctx.lineTo(pt.xNorm * cw, pt.yNorm * ch);
      });
      ctx.stroke();
    } else if (item.type === 'text') {
      const fontPx = Math.max(8, (Number(item.fontSize) || 14) * (ch / 842));
      const fam = item.fontFamily === 'times' ? 'Georgia, serif' : item.fontFamily === 'courier' ? 'Consolas, monospace' : 'Arial, sans-serif';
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
    } else if (item.type === 'stamp') {
      ctx.globalAlpha = item.opacity ?? 0.85;
      const x = item.xNorm * cw;
      const y = item.yNorm * ch;
      const w = item.wNorm * cw;
      const h = item.hNorm * ch;
      const col = item.color || '#059669';
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(2, 2.2 * (cw / 595));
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
    if (item.id && item.id === ed.selectedId) {
      const box = getEditBox(item, cw, ch);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#2563eb';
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
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const pageEdits = ed.edits.filter((e) => e.pageIndex === ed.pageIndex);
    for (const item of pageEdits) {
      drawSingleEdit(ctx, item, canvas.width, canvas.height);
    }
    if (ed.draftEdit) {
      drawSingleEdit(ctx, ed.draftEdit, canvas.width, canvas.height);
    }
  }

  function openInlineTextBox(pt, existingEdit = null) {
    const stage = $('ed-stage');
    stage.querySelector('.inline-ed-input')?.remove();

    const ta = document.createElement('textarea');
    ta.className = 'inline-ed-input';
    ta.placeholder = 'Ketik teks di sini... (Enter untuk simpan, Shift+Enter baris baru)';
    ta.value = existingEdit ? existingEdit.text : '';
    const fontSize = existingEdit ? existingEdit.fontSize : Number($('ed-fontsize').value) || 15;
    const color = existingEdit ? existingEdit.color : $('ed-color').value;
    const bg = existingEdit ? existingEdit.bgColor : $('ed-text-bg').checked ? '#ffffff' : 'transparent';

    Object.assign(ta.style, {
      position: 'absolute',
      left: `${(existingEdit ? existingEdit.xNorm : pt.xNorm) * 100}%`,
      top: `${(existingEdit ? existingEdit.yNorm : pt.yNorm) * 100}%`,
      minWidth: '170px',
      minHeight: '34px',
      padding: '4px 7px',
      fontSize: `${Math.max(11, fontSize * ed.zoom)}px`,
      color,
      background: bg === 'transparent' || bg === 'none' ? 'rgba(255,255,255,0.92)' : bg,
      border: '2px solid #2563eb',
      borderRadius: '4px',
      outline: 'none',
      zIndex: 20,
      fontFamily: $('ed-font').value === 'times' ? 'Georgia, serif' : $('ed-font').value === 'courier' ? 'Consolas, monospace' : 'Arial, sans-serif',
      fontWeight: $('ed-bold').checked ? 'bold' : 'normal',
      fontStyle: $('ed-italic').checked ? 'italic' : 'normal',
    });

    stage.appendChild(ta);
    const openedAt = Date.now();
    setTimeout(() => ta.focus(), 0);

    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      const val = ta.value.trim();
      ta.remove();
      if (!val) return;
      pushUndo();
      if (existingEdit) {
        existingEdit.text = val;
        ed.selectedId = existingEdit.id;
      } else {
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
        ta.remove();
      }
    });
  }

  function bindCanvasEvents(canvas) {
    canvas.addEventListener('dblclick', (e) => {
      if (ed.tool !== 'select') return;
      const pt = getCanvasNormPt(canvas, e);
      const px = pt.xNorm * canvas.width;
      const py = pt.yNorm * canvas.height;
      const pageEdits = ed.edits.filter((i) => i.pageIndex === ed.pageIndex).reverse();
      const hit = pageEdits.find((item) => {
        if (item.type !== 'text') return false;
        const b = getEditBox(item, canvas.width, canvas.height);
        return px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
      });
      if (hit) openInlineTextBox(pt, hit);
    });

    canvas.addEventListener('pointerdown', (e) => {
      const pt = getCanvasNormPt(canvas, e);
      ed.startPt = pt;

      if (ed.tool === 'text') {
        e.preventDefault();
        openInlineTextBox(pt, null);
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
      if (!ed.pointerDown) return;
      const pt = getCanvasNormPt(canvas, e);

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
          item.xNorm = Math.max(0, Math.min(0.96, item.xNorm + dx));
          item.yNorm = Math.max(0, Math.min(0.96, item.yNorm + dy));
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
    const res = await window.pdfApi.renderPagePreview({
      filePath: ed.filePath,
      password: $('ed-pw').value || '',
      pageIndex: ed.pageIndex,
      scale: 1.45,
    });
    if (!res.ok) {
      $('ed-stage').innerHTML = `<div style="padding:56px; color:var(--danger);">${escapeHtml(res.error)}</div>`;
      return;
    }

    ed.pageCount = res.pageCount;
    const stage = $('ed-stage');
    stage.innerHTML = `<img class="editor-bg-img" id="ed-bg-img" src="${res.dataUrl}" alt="Halaman PDF" /><canvas id="editor-draw-canvas"></canvas>`;

    const bgImg = $('ed-bg-img');
    const canvas = $('editor-draw-canvas');

    const initStage = () => {
      ed.baseImgNaturalW = bgImg.naturalWidth || 595;
      ed.baseImgNaturalH = bgImg.naturalHeight || 842;
      applyEditorZoom();
      bindCanvasEvents(canvas);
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
    $('ed-result').innerHTML = '';
    $('ed-pw').value = presetPassword || '';
    $('ed-pw').classList.toggle('hidden', !info.needsUserPassword);
    if (!info.needsUserPassword || presetPassword) {
      await renderEditorPage();
      showToast(`"${fileBaseName(file)}" siap diedit! Pilih alat di toolbar atas.`, 'info');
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

  // Keyboard shortcuts inside Editor view
  window.addEventListener('keydown', (e) => {
    if (!$('view-editor').classList.contains('active')) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      $('btn-ed-undo').click();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      $('btn-ed-redo').click();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && ed.selectedId) {
      e.preventDefault();
      $('btn-ed-delete-sel').click();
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
        textColor: $('ed-color').value === '#dc2626' ? '#0f172a' : $('ed-color').value,
        bgColor: '#ffffff',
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

  // Save Visual Edits to PDF
  $('btn-ed-save').addEventListener('click', async () => {
    if (!ed.filePath || ed.edits.length === 0) return;
    const savePath = await window.pdfApi.pickSavePdfPath(`${stripExt(ed.filePath)}_edited.pdf`);
    if (!savePath) return;

    const btn = $('btn-ed-save');
    btn.disabled = true;
    btn.textContent = 'Menyimpan PDF...';
    try {
      const res = await window.pdfApi.applyCanvasEdits({
        filePath: ed.filePath,
        password: $('ed-pw').value || '',
        edits: ed.edits,
        outputPath: savePath,
      });
      if (res.ok) {
        renderResultBanner('ed-result', {
          title: `Hasil Edit PDF Disimpan (${res.editCount} Objek di ${res.pagesModified} Halaman)`,
          subtitle: `Ukuran akhir: ${formatBytes(res.outputSize)}`,
          outputPath: res.outputPath,
          isPdf: true,
        });
        pushHistory({
          kind: 'pdf',
          badgeText: `Edit PDF (${res.editCount} objek)`,
          fileName: res.outputFileName,
          outputPath: res.outputPath,
          outputSize: res.outputSize,
        });
        showToast('Perubahan berhasil ditanamkan secara vektor ke PDF!', 'success');
      } else {
        showToast(res.error || 'Gagal menyimpan hasil edit PDF.', 'error');
      }
    } finally {
      btn.disabled = ed.edits.length === 0;
      btn.textContent = 'Simpan PDF Hasil Edit';
    }
  });
})();
