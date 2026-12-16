const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mammoth = require('mammoth');
const ExcelJS = require('exceljs');
const PptxGenJS = require('pptxgenjs');
const {
  Document: DocxDocument,
  Packer,
  Paragraph,
  TextRun,
  ImageRun,
  PageBreak,
  HeadingLevel,
} = require('docx');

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

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildUniquePath(targetPath) {
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  fs.mkdirSync(dir, { recursive: true });
  let candidate = targetPath;
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter++;
  }
  return candidate;
}

function resolveSavePath(explicitOutputPath, fallbackAutoPath) {
  if (explicitOutputPath) {
    fs.mkdirSync(path.dirname(explicitOutputPath), { recursive: true });
    return explicitOutputPath;
  }
  return buildUniquePath(fallbackAutoPath);
}

function openAuthenticatedPdf(mupdf, filePath, password = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('File PDF tidak ditemukan.');
  }
  const bytes = fs.readFileSync(filePath);
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  if (!doc || !doc.isPDF()) {
    destroyQuietly(doc);
    throw new Error('File bukan dokumen PDF yang valid.');
  }
  const pdfDoc = doc.asPDF();
  if (pdfDoc.needsPassword()) {
    if (!password || pdfDoc.authenticatePassword(password) === 0) {
      destroyQuietly(pdfDoc);
      throw new Error('Dokumen terkunci password. Masukkan password yang benar.');
    }
  }
  return pdfDoc;
}

function extractPageLinesFromJson(stextJsonStr) {
  const parsed = JSON.parse(stextJsonStr || '{}');
  const lines = [];
  for (const block of parsed.blocks || []) {
    if (block.type !== 'text') continue;
    for (const line of block.lines || []) {
      const text = String(line.text || '').trim();
      if (!text) continue;
      const bbox = line.bbox || { x: line.x || 0, y: line.y || 0, w: 0, h: 12 };
      const font = line.font || {};
      lines.push({
        x: Number(bbox.x) || 0,
        y: Number(bbox.y) || 0,
        w: Number(bbox.w) || 0,
        h: Number(bbox.h) || 12,
        text,
        size: Number(font.size) || 11,
        bold: String(font.weight || '').toLowerCase() === 'bold' || /bold/i.test(font.name || ''),
        italic: String(font.style || '').toLowerCase() === 'italic' || /italic|oblique/i.test(font.name || ''),
      });
    }
  }
  return lines;
}

function groupLinesIntoVisualRows(lines, yTolerance = 5) {
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  for (const item of sorted) {
    let row = rows.find((r) => Math.abs(r.y - item.y) <= yTolerance);
    if (!row) {
      row = { y: item.y, items: [] };
      rows.push(row);
    }
    row.items.push(item);
  }
  rows.forEach((r) => r.items.sort((a, b) => a.x - b.x));
  return rows;
}

// ============================================================================
// 1. PDF -> WORD (.DOCX)
// ============================================================================
async function pdfToWord({ filePath, password = '', mode = 'editable', outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const children = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      let pix = null;
      try {
        page = pdfDoc.loadPage(i);
        if (i > 0) {
          children.push(new Paragraph({ children: [new PageBreak()] }));
        }

        if (mode === 'layout') {
          const b = page.getBounds();
          const w = Math.max(1, b[2] - b[0]);
          const h = Math.max(1, b[3] - b[1]);
          const scale = Math.min(2.0, 1500 / Math.max(w, h));
          pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
          const pngBytes = Buffer.from(pix.asPNG());
          const targetW = 590;
          const targetH = Math.round((h / w) * targetW);
          children.push(
            new Paragraph({
              children: [
                new ImageRun({
                  data: pngBytes,
                  transformation: { width: targetW, height: targetH },
                  type: 'png',
                }),
              ],
            })
          );
        } else {
          stext = page.toStructuredText('preserve-whitespace');
          const lines = extractPageLinesFromJson(stext.asJSON());
          const rows = groupLinesIntoVisualRows(lines, 4.5);

          if (rows.length === 0) {
            children.push(new Paragraph({ children: [new TextRun({ text: '' })] }));
          } else {
            for (const row of rows) {
              const runs = [];
              let prevRight = null;
              for (const seg of row.items) {
                const gap = prevRight !== null ? seg.x - prevRight : 0;
                const prefix = prevRight === null ? '' : gap > 24 ? '\t' : ' ';
                runs.push(
                  new TextRun({
                    text: `${prefix}${seg.text}`,
                    bold: seg.bold,
                    italics: seg.italic,
                    size: Math.max(16, Math.min(72, Math.round(seg.size * 2))),
                    font: 'Calibri',
                  })
                );
                prevRight = seg.x + seg.w;
              }
              const maxFont = Math.max(...row.items.map((s) => s.size));
              const heading =
                maxFont >= 20 ? HeadingLevel.HEADING_1 : maxFont >= 15.5 ? HeadingLevel.HEADING_2 : undefined;

              children.push(
                new Paragraph({
                  heading,
                  spacing: { after: 100 },
                  children: runs,
                })
              );
            }
          }
        }
      } finally {
        destroyQuietly(pix, stext, page);
      }
    }

    const docx = new DocxDocument({
      creator: 'PDF Studio Pro',
      title: path.basename(filePath, path.extname(filePath)),
      sections: [{ properties: {}, children }],
    });

    const buffer = await Packer.toBuffer(docx);
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}.docx`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, buffer);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: buffer.length,
      pageCount: totalPages,
      mode,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi PDF ke Word (.docx).' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 2. PDF -> EXCEL (.XLSX)
// ============================================================================
async function pdfToExcel({ filePath, password = '', outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'PDF Studio Pro';
    workbook.created = new Date();

    let totalRowsExported = 0;

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      try {
        page = pdfDoc.loadPage(i);
        stext = page.toStructuredText('preserve-whitespace');
        const lines = extractPageLinesFromJson(stext.asJSON());
        const rows = groupLinesIntoVisualRows(lines, 5.5);

        const sheet = workbook.addWorksheet(`Halaman ${i + 1}`);

        // Discover column X anchors across the page
        const xAnchors = [];
        for (const row of rows) {
          for (const item of row.items) {
            const existing = xAnchors.find((ax) => Math.abs(ax - item.x) <= 22);
            if (existing === undefined) xAnchors.push(item.x);
          }
        }
        xAnchors.sort((a, b) => a - b);

        const colMaxWidths = new Map();

        rows.forEach((row, rIdx) => {
          const cellValues = new Array(Math.max(1, xAnchors.length)).fill('');
          for (const item of row.items) {
            let bestCol = 0;
            let bestDist = Infinity;
            xAnchors.forEach((ax, cIdx) => {
              const d = Math.abs(ax - item.x);
              if (d < bestDist) {
                bestDist = d;
                bestCol = cIdx;
              }
            });
            cellValues[bestCol] = cellValues[bestCol] ? `${cellValues[bestCol]} ${item.text}` : item.text;
          }

          // Trim trailing empty cells and auto-convert pure numbers
          while (cellValues.length > 1 && cellValues[cellValues.length - 1] === '') {
            cellValues.pop();
          }
          const typedRow = cellValues.map((val, cIdx) => {
            const trimmed = String(val || '').trim();
            colMaxWidths.set(cIdx + 1, Math.max(colMaxWidths.get(cIdx + 1) || 10, Math.min(54, trimmed.length + 3)));
            if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
            return trimmed;
          });

          const excelRow = sheet.addRow(typedRow);
          if (rIdx === 0) {
            excelRow.font = { bold: true };
            excelRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
          }
          totalRowsExported++;
        });

        for (const [colIdx, width] of colMaxWidths.entries()) {
          sheet.getColumn(colIdx).width = width;
        }
      } finally {
        destroyQuietly(stext, page);
      }
    }

    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}.xlsx`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    await workbook.xlsx.writeFile(finalPath);
    const stat = fs.statSync(finalPath);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: stat.size,
      pageCount: totalPages,
      totalRows: totalRowsExported,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi PDF ke Excel (.xlsx).' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 3. PDF -> HTML (.HTML)
// ============================================================================
async function pdfToHtml({ filePath, password = '', outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const pageSections = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      try {
        page = pdfDoc.loadPage(i);
        stext = page.toStructuredText('preserve-whitespace');
        const pageHtml = stext.asHTML(i);
        pageSections.push(`<section class="pdf-page-card" data-page="${i + 1}">${pageHtml}</section>`);
      } finally {
        destroyQuietly(stext, page);
      }
    }

    const title = path.basename(filePath, path.extname(filePath));
    const fullHtml = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; padding: 28px; background: #f1f5f9; font-family: 'Segoe UI', system-ui, sans-serif; color: #0f172a; }
    .pdf-page-card { max-width: 860px; margin: 0 auto 24px; background: #fff; padding: 36px 42px; border-radius: 10px; box-shadow: 0 4px 18px rgba(15,23,42,0.08); overflow-x: auto; }
    @media print { body { background: #fff; padding: 0; } .pdf-page-card { box-shadow: none; page-break-after: always; } }
  </style>
</head>
<body>
${pageSections.join('\n')}
</body>
</html>`;

    const defaultOut = path.join(path.dirname(filePath), `${title}.html`);
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, fullHtml, 'utf8');

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: Buffer.byteLength(fullHtml, 'utf8'),
      pageCount: totalPages,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi PDF ke HTML.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 4. DOCUMENT (WORD .DOCX / EXCEL .XLSX / CSV / HTML / TXT) -> HTML BUILDERS
// ============================================================================
async function buildHtmlFromOfficeFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('File sumber tidak ditemukan.');
  }
  const ext = path.extname(filePath).toLowerCase();
  const title = path.basename(filePath, ext);

  if (ext === '.docx') {
    const result = await mammoth.convertToHtml({ path: filePath });
    return {
      landscape: false,
      html: `<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title>
<style>
  body { font-family: 'Calibri', 'Segoe UI', Arial, sans-serif; font-size: 11.5pt; line-height: 1.55; color: #0f172a; margin: 0; padding: 8px; }
  h1, h2, h3, h4 { color: #0f172a; margin-top: 1.1em; margin-bottom: 0.4em; }
  p { margin: 0 0 0.7em; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 9px; text-align: left; font-size: 10.5pt; }
  th { background: #f1f5f9; font-weight: 700; }
  img { max-width: 100%; height: auto; }
</style></head><body>${result.value}</body></html>`,
    };
  }

  if (ext === '.xlsx' || ext === '.csv') {
    const wb = new ExcelJS.Workbook();
    if (ext === '.csv') {
      await wb.csv.readFile(filePath);
    } else {
      await wb.xlsx.readFile(filePath);
    }

    const sheetBlocks = [];
    let maxCols = 0;

    wb.eachSheet((ws) => {
      const rowsHtml = [];
      ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        const vals = Array.isArray(row.values) ? row.values.slice(1) : [];
        maxCols = Math.max(maxCols, vals.length);
        const tag = rowNumber === 1 ? 'th' : 'td';
        const cells = vals
          .map((v) => {
            let txt = '';
            if (v && typeof v === 'object') {
              if ('result' in v) txt = String(v.result ?? '');
              else if ('text' in v) txt = String(v.text ?? '');
              else if (Array.isArray(v.richText)) txt = v.richText.map((r) => r.text).join('');
              else if (v instanceof Date) txt = v.toLocaleDateString('id-ID');
              else txt = String(v);
            } else {
              txt = String(v ?? '');
            }
            return `<${tag}>${escapeHtml(txt)}</${tag}>`;
          })
          .join('');
        rowsHtml.push(`<tr>${cells}</tr>`);
      });

      if (rowsHtml.length > 0) {
        sheetBlocks.push(
          `<div class="sheet-block"><h2>${escapeHtml(ws.name)}</h2><table>${rowsHtml.join('')}</table></div>`
        );
      }
    });

    return {
      landscape: maxCols > 6,
      html: `<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title>
<style>
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 0; padding: 4px; }
  .sheet-block { page-break-after: always; }
  .sheet-block:last-child { page-break-after: auto; }
  h2 { font-size: 13pt; margin: 0 0 10px; color: #1e293b; border-bottom: 2px solid #2563eb; padding-bottom: 4px; }
  table { border-collapse: collapse; width: 100%; font-size: 9.5pt; }
  th, td { border: 1px solid #cbd5e1; padding: 5px 8px; text-align: left; vertical-align: top; }
  th { background: #eff6ff; font-weight: 700; color: #1e3a8a; }
  tr:nth-child(even) td { background: #f8fafc; }
</style></head><body>${sheetBlocks.join('\n') || '<p>Lembar kerja kosong.</p>'}</body></html>`,
    };
  }

  if (ext === '.html' || ext === '.htm') {
    return { landscape: false, html: fs.readFileSync(filePath, 'utf8') };
  }

  // Plain text / Markdown fallback
  const raw = fs.readFileSync(filePath, 'utf8');
  return {
    landscape: false,
    html: `<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title>
<style>
  body { font-family: 'Consolas', 'Segoe UI', monospace; font-size: 10.5pt; line-height: 1.55; color: #0f172a; white-space: pre-wrap; word-wrap: break-word; margin: 0; padding: 8px; }
</style></head><body>${escapeHtml(raw)}</body></html>`,
  };
}

// ============================================================================
// 5. OFFICE / HTML / TXT -> PDF (POWERED BY CHROMIUM PRINT-TO-PDF IN ELECTRON)
// ============================================================================
async function officeToPdf({ filePath, pageSize = 'A4', orientation = 'auto', outputPath = null }) {
  let tmpHtmlPath = null;
  let printWin = null;

  try {
    const { BrowserWindow } = require('electron');
    const built = await buildHtmlFromOfficeFile(filePath);
    const landscape = orientation === 'landscape' ? true : orientation === 'portrait' ? false : built.landscape;

    tmpHtmlPath = path.join(os.tmpdir(), `pdf-studio-conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.html`);
    fs.writeFileSync(tmpHtmlPath, built.html, 'utf8');

    printWin = new BrowserWindow({
      width: 960,
      height: 1200,
      show: false,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        javascript: false,
      },
    });

    await printWin.loadFile(tmpHtmlPath);
    await new Promise((r) => setTimeout(r, 250));

    const pdfBytes = await printWin.webContents.printToPDF({
      printBackground: true,
      pageSize: pageSize === 'Letter' ? 'Letter' : 'A4',
      landscape,
      margins: { top: 0.55, bottom: 0.55, left: 0.55, right: 0.55 },
    });

    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, pdfBytes);

    const mupdf = await getMuPDF();
    let checkDoc = null;
    let pageCount = 1;
    try {
      checkDoc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
      pageCount = checkDoc.countPages();
    } finally {
      destroyQuietly(checkDoc);
    }

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: pdfBytes.length,
      pageCount,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi dokumen ke PDF.' };
  } finally {
    if (printWin && !printWin.isDestroyed()) printWin.destroy();
    if (tmpHtmlPath && fs.existsSync(tmpHtmlPath)) {
      try {
        fs.unlinkSync(tmpHtmlPath);
      } catch {
        // ignore
      }
    }
  }
}

// ============================================================================
// 6. PDF -> POWERPOINT (.PPTX) — MODE EDITABLE & TATA LETAK PRESISI
// ============================================================================
async function pdfToPptx({ filePath, password = '', mode = 'editable', outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const pptx = new PptxGenJS();
    pptx.author = 'PDF Studio Pro';
    pptx.title = path.basename(filePath, path.extname(filePath));

    // Match slide aspect ratio to first page dimensions
    let slideW = 10;
    let slideH = 7.5;
    if (totalPages > 0) {
      const p0 = pdfDoc.loadPage(0);
      try {
        const b0 = p0.getBounds();
        const wIn = Math.max(4, Math.min(20, (b0[2] - b0[0]) / 72));
        const hIn = Math.max(4, Math.min(20, (b0[3] - b0[1]) / 72));
        slideW = +wIn.toFixed(2);
        slideH = +hIn.toFixed(2);
      } finally {
        destroyQuietly(p0);
      }
    }
    pptx.defineLayout({ name: 'PDF_EXACT', width: slideW, height: slideH });
    pptx.layout = 'PDF_EXACT';

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      let pix = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);
        const slide = pptx.addSlide();
        slide.background = { color: 'FFFFFF' };

        let addedEditableText = false;
        if (mode === 'editable') {
          stext = page.toStructuredText('preserve-whitespace');
          const parsed = JSON.parse(stext.asJSON(1) || '{}');
          const blocks = (parsed.blocks || []).filter((blk) => blk.type === 'text' && Array.isArray(blk.lines));

          for (const blk of blocks) {
            const linesText = [];
            let dominantSize = 12;
            let isBold = false;
            let isItalic = false;
            for (const ln of blk.lines) {
              const t = String(ln.text || '').trim();
              if (!t) continue;
              linesText.push(t);
              if (ln.font?.size) dominantSize = Math.max(8, Math.min(60, Math.round(ln.font.size)));
              if (ln.font?.weight === 'bold') isBold = true;
              if (ln.font?.style === 'italic') isItalic = true;
            }
            if (linesText.length === 0) continue;

            const bx = ((blk.bbox.x - b[0]) / pw) * slideW;
            const by = ((blk.bbox.y - b[1]) / ph) * slideH;
            const bw = Math.max(0.8, Math.min(slideW - Math.max(0, bx), (blk.bbox.w / pw) * slideW + 0.35));
            const bh = Math.max(0.35, Math.min(slideH - Math.max(0, by), (blk.bbox.h / ph) * slideH + 0.25));

            slide.addText(linesText.join('\n'), {
              x: Math.max(0, bx),
              y: Math.max(0, by),
              w: bw,
              h: bh,
              fontSize: dominantSize,
              fontFace: 'Calibri',
              bold: isBold,
              italic: isItalic,
              color: '0F172A',
              margin: 2,
              valign: 'top',
            });
            addedEditableText = true;
          }
        }

        if (mode === 'layout' || !addedEditableText) {
          const scale = Math.min(180 / 72, 1800 / Math.max(pw, ph));
          pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
          const pngBase64 = Buffer.from(pix.asPNG()).toString('base64');
          slide.addImage({
            data: `image/png;base64,${pngBase64}`,
            x: 0,
            y: 0,
            w: slideW,
            h: slideH,
            sizing: { type: 'contain', w: slideW, h: slideH },
          });
        }
      } finally {
        destroyQuietly(pix, stext, page);
      }
    }

    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}.pptx`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    await pptx.writeFile({ fileName: finalPath });
    const stat = fs.statSync(finalPath);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: stat.size,
      slideCount: totalPages,
      mode,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi PDF ke PowerPoint (.pptx).' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

module.exports = {
  pdfToWord,
  pdfToExcel,
  pdfToHtml,
  pdfToPptx,
  buildHtmlFromOfficeFile,
  officeToPdf,
};
