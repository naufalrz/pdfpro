// ============================================================================
// Teks di pembaca: memilih, menyalin, tautan, dan pencarian.
//
// Halaman digambar sebagai gambar, jadi pilihan teks dihitung dari lapisan teks mesin:
// baris → kata → batas huruf. Posisi kursor ditulis sebagai { page, li, wi, ci }.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, icon, iconButton, debounce } = S.ui;

  // ---------------------------------------------------------------------------
  // Geometri baris
  // ---------------------------------------------------------------------------
  const isVertical = (a) => Math.abs(a) === 90;

  function lineBox(line) {
    if (!line.box) {
      const b = { x0: 1, y0: 1, x1: 0, y1: 0 };
      for (const w of line.words) {
        b.x0 = Math.min(b.x0, w.x);
        b.y0 = Math.min(b.y0, w.y);
        b.x1 = Math.max(b.x1, w.x + w.w);
        b.y1 = Math.max(b.y1, w.y + w.h);
      }
      line.box = b;
    }
    return line.box;
  }

  /** Rentang kata sepanjang arah baca baris. */
  function span(line, w) {
    if (line.a === 90) return [w.y, w.y + w.h];
    if (line.a === -90) return [-(w.y + w.h), -w.y];
    if (Math.abs(line.a) === 180) return [-(w.x + w.w), -w.x];
    return [w.x, w.x + w.w];
  }
  const along = (line, x, y) => (line.a === 90 ? y : line.a === -90 ? -y : Math.abs(line.a) === 180 ? -x : x);

  function caretInLine(line, x, y) {
    const p = along(line, x, y);
    let wi = line.words.findIndex((w) => span(line, w)[1] >= p);
    if (wi < 0) wi = line.words.length - 1;
    else if (wi > 0 && p < span(line, line.words[wi])[0]) {
      const before = p - span(line, line.words[wi - 1])[1];
      if (before < span(line, line.words[wi])[0] - p) wi--;
    }
    const w = line.words[wi];
    const [a, b] = span(line, w);
    const f = (p - a) / (b - a || 1);
    let ci = 0;
    while (ci < w.t.length && (w.c[ci] + w.c[ci + 1]) / 2 < f) ci++;
    return { wi, ci };
  }

  /** Kursor teks terdekat dari titik halaman; `distance` dalam titik PDF. */
  function caretAt(tab, at) {
    const lines = R.textNow(tab, at.page);
    if (!lines?.length) return null;
    const size = tab.info.pages[at.page];
    let best = null;
    for (let li = 0; li < lines.length; li++) {
      const b = lineBox(lines[li]);
      const dx = Math.max(b.x0 - at.x, 0, at.x - b.x1) * size.width;
      const dy = Math.max(b.y0 - at.y, 0, at.y - b.y1) * size.height;
      const score = isVertical(lines[li].a) ? dy + dx * 3 : dx + dy * 3;
      if (!best || score < best.score) best = { li, score, distance: Math.hypot(dx, dy) };
    }
    return { page: at.page, li: best.li, ...caretInLine(lines[best.li], at.x, at.y), distance: best.distance };
  }

  const order = (a, b) => a.page - b.page || a.li - b.li || a.wi - b.wi || a.ci - b.ci;

  function wordEdges(caret, lines, unit) {
    const line = lines[caret.li];
    if (unit === 'line') return [{ ...caret, wi: 0, ci: 0 }, { ...caret, wi: line.words.length - 1, ci: line.words[line.words.length - 1].t.length }];
    return [{ ...caret, ci: 0 }, { ...caret, ci: line.words[caret.wi].t.length }];
  }

  /** Bagian terpilih di satu halaman: [{ line, w0, c0, w1, c1 }]. */
  function pieces(sel, page, lines) {
    const out = [];
    const first = sel.from.page === page ? sel.from : { li: 0, wi: 0, ci: 0 };
    const last = sel.to.page === page ? sel.to : { li: lines.length - 1, wi: Infinity, ci: Infinity };
    for (let li = first.li; li <= last.li && li < lines.length; li++) {
      const line = lines[li];
      const w0 = li === first.li ? first.wi : 0;
      const c0 = li === first.li ? first.ci : 0;
      const w1 = Math.min(li === last.li ? last.wi : Infinity, line.words.length - 1);
      const c1 = Math.min(li === last.li ? last.ci : Infinity, line.words[w1].t.length);
      if (w0 > w1 || (w0 === w1 && c0 >= c1)) continue;
      out.push({ line, w0, c0, w1, c1 });
    }
    return out;
  }

  function pieceRect({ line, w0, c0, w1, c1 }) {
    const b = { x0: 1, y0: 1, x1: 0, y1: 0 };
    for (let k = w0; k <= w1; k++) {
      const w = line.words[k];
      const f0 = k === w0 ? w.c[c0] : 0;
      const f1 = k === w1 ? w.c[c1] : 1;
      let r = [w.x, w.y, w.x + w.w, w.y + w.h];
      if (line.a === 0) r = [w.x + w.w * f0, w.y, w.x + w.w * f1, w.y + w.h];
      else if (line.a === 90) r = [w.x, w.y + w.h * f0, w.x + w.w, w.y + w.h * f1];
      else if (line.a === -90) r = [w.x, w.y + w.h * (1 - f1), w.x + w.w, w.y + w.h * (1 - f0)];
      else if (Math.abs(line.a) === 180) r = [w.x + w.w * (1 - f1), w.y, w.x + w.w * (1 - f0), w.y + w.h];
      b.x0 = Math.min(b.x0, r[0]);
      b.y0 = Math.min(b.y0, r[1]);
      b.x1 = Math.max(b.x1, r[2]);
      b.y1 = Math.max(b.y1, r[3]);
    }
    return b;
  }

  /** Segi empat teks: kiri-atas, kanan-atas, kiri-bawah, kanan-bawah menurut arah baca. */
  function pieceQuad(piece) {
    const { x0, y0, x1, y1 } = pieceRect(piece);
    const a = piece.line.a;
    if (a === 90) return [x1, y0, x1, y1, x0, y0, x0, y1];
    if (a === -90) return [x0, y1, x0, y0, x1, y1, x1, y0];
    if (Math.abs(a) === 180) return [x1, y1, x0, y1, x1, y0, x0, y0];
    return [x0, y0, x1, y0, x0, y1, x1, y1];
  }

  const pieceText = ({ line, w0, c0, w1, c1 }) =>
    line.words
      .slice(w0, w1 + 1)
      .map((w, k) => w.t.slice(k === 0 ? c0 : 0, k === w1 - w0 ? c1 : undefined))
      .join(' ');

  // ---------------------------------------------------------------------------
  // Pilihan
  // ---------------------------------------------------------------------------
  function setSelection(tab, anchor, focus, unit = 'char') {
    let [from, to] = order(anchor, focus) <= 0 ? [anchor, focus] : [focus, anchor];
    if (unit !== 'char') {
      const a = R.textNow(tab, from.page);
      const b = R.textNow(tab, to.page);
      if (a && b) [from, to] = [wordEdges(from, a, unit)[0], wordEdges(to, b, unit)[1]];
    }
    tab.selection = order(from, to) === 0 ? null : { from, to };
    drawSelection(tab);
  }

  function clearSelection(tab) {
    hideQuick();
    if (!tab?.selection) return;
    tab.selection = null;
    drawSelection(tab);
  }

  function drawSelection(tab, only = null) {
    for (const page of only ? [only] : tab.view.mounted.values()) {
      page.selection?.remove();
      page.selection = null;
      const sel = tab.selection;
      const lines = R.textNow(tab, page.index);
      if (!sel || !lines?.length || page.index < sel.from.page || page.index > sel.to.page) continue;
      page.selection = el(
        'div.dv-marks.sel',
        {},
        pieces(sel, page.index, lines).map((p) => {
          const r = pieceRect(p);
          return el('i', { style: { left: `${r.x0 * 100}%`, top: `${r.y0 * 100}%`, width: `${(r.x1 - r.x0) * 100}%`, height: `${(r.y1 - r.y0) * 100}%` } });
        })
      );
      page.overlay.prepend(page.selection);
    }
  }

  async function eachSelectedPage(tab, fn) {
    const { from, to } = tab.selection;
    const out = [];
    for (let i = from.page; i <= to.page; i++) {
      const lines = await R.text(tab, i);
      if (!tab.selection) return out;
      out.push(fn(i, pieces(tab.selection, i, lines)));
    }
    return out;
  }

  R.selectionText = async (tab) => (tab.selection ? (await eachSelectedPage(tab, (_i, list) => list.map(pieceText).join('\n'))).filter(Boolean).join('\n\n') : '');

  /** [{ pageIndex, quads, text }] untuk membuat stabilo, garis bawah, dan coretan dari pilihan. */
  R.selectionQuads = async (tab) =>
    tab.selection
      ? (await eachSelectedPage(tab, (pageIndex, list) => ({ pageIndex, quads: list.map(pieceQuad), text: list.map(pieceText).join(' ') }))).filter((p) => p.quads.length)
      : [];

  /** Susun ulang pilihan menjadi baris & kolom (tab) supaya bisa ditempel ke Excel. */
  async function selectionAsTable(tab) {
    const rows = [];
    await eachSelectedPage(tab, (pageIndex, list) => {
      const { width, height } = tab.info.pages[pageIndex];
      const cells = [];
      for (const { line, w0, w1 } of list) {
        let cell = null;
        for (const w of line.words.slice(w0, w1 + 1)) {
          const x = w.x * width;
          if (cell && x - cell.end < w.s * 1.1) {
            cell.t += ` ${w.t}`;
            cell.end = x + w.w * width;
          } else cells.push((cell = { t: w.t, x, end: x + w.w * width, y: (w.y + w.h / 2) * height, h: w.h * height }));
        }
      }
      cells.sort((a, b) => a.y - b.y);
      const lines = [];
      for (const c of cells) {
        const row = lines.find((r) => Math.abs(r.y - c.y) < Math.min(r.h, c.h) * 0.6);
        if (row) row.cells.push(c);
        else lines.push({ y: c.y, h: c.h, cells: [c] });
      }
      // Kolom: kelompokkan rentang horizontal yang saling menutupi di seluruh baris.
      const columns = [];
      for (const c of [...cells].sort((a, b) => a.x - b.x)) {
        const col = columns.find((k) => c.x < k.end - 1 && c.end > k.x + 1);
        if (col) [col.x, col.end] = [Math.min(col.x, c.x), Math.max(col.end, c.end)];
        else columns.push({ x: c.x, end: c.end });
      }
      columns.sort((a, b) => a.x - b.x);
      for (const row of lines) {
        const out = columns.map(() => '');
        for (const c of row.cells.sort((a, b) => a.x - b.x)) {
          const k = columns.findIndex((col) => c.x >= col.x - 0.5 && c.x < col.end);
          out[Math.max(0, k)] += (out[Math.max(0, k)] ? ' ' : '') + c.t;
        }
        rows.push(out.join('\t'));
      }
    });
    return rows.join('\n');
  }

  async function copySelection(tab, asTable = false) {
    if (!tab?.selection) return false;
    if (!tab.info.permissions.copy) {
      showToast('Pembuat dokumen ini melarang penyalinan. Buka kuncinya lewat alat Buka Kunci bila Anda berhak.', 'warning');
      return true;
    }
    const text = asTable ? await selectionAsTable(tab) : await R.selectionText(tab);
    await api.copyText(text);
    showToast(asTable ? 'Disalin sebagai tabel. Tempel di Excel.' : `${text.length} karakter disalin.`, 'success');
    return true;
  }
  R.copySelection = copySelection;

  R.selectAll = async (tab = R.looking()) => {
    if (!tab) return;
    const last = tab.info.pageCount - 1;
    const lines = await R.text(tab, last);
    for (const page of tab.view.mounted.values()) await R.text(tab, page.index);
    tab.selection = { from: { page: 0, li: 0, wi: 0, ci: 0 }, to: { page: last, li: Math.max(0, lines.length - 1), wi: Infinity, ci: Infinity } };
    drawSelection(tab);
  };

  // Ctrl+C dari menu atau papan ketik.
  for (const name of ['copy', 'beforecopy']) {
    document.addEventListener(name, (e) => {
      const tab = R.looking();
      if (!R.isVisible() || R.isTyping() || S.ui.isDialogOpen() || String(getSelection())) return;
      if (!tab?.owner && R.annot?.copySelected?.(tab, name === 'copy')) e.preventDefault();
      else if (tab?.selection) {
        e.preventDefault();
        if (name === 'copy') copySelection(tab);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Bilah cepat di atas pilihan teks
  // ---------------------------------------------------------------------------
  const quick = el('div.rd-quick', { hidden: true, role: 'toolbar', 'aria-label': 'Tindakan pilihan teks' });
  document.body.append(quick);
  const quickAction = (name, label, run) =>
    iconButton(name, label, async () => {
      const tab = R.current();
      hideQuick();
      if (tab) await run(tab);
    });
  quick.append(
    quickAction('copy', 'Salin (Ctrl+C)', (tab) => copySelection(tab)),
    quickAction('highlight', 'Stabilo', (tab) => R.annot?.markSelection(tab, 'highlight')),
    quickAction('underline', 'Garis bawah', (tab) => R.annot?.markSelection(tab, 'underline')),
    quickAction('strikeout', 'Coret', (tab) => R.annot?.markSelection(tab, 'strikeout')),
    quickAction('comment', 'Stabilo dan beri komentar', (tab) => R.annot?.markSelection(tab, 'highlight', { openNote: true })),
    quickAction('link', 'Jadikan tautan', (tab) => R.annot?.linkSelection?.(tab)),
    quickAction('search', 'Cari teks ini', async (tab) => R.openFind((await R.selectionText(tab)).replace(/\s+/g, ' ').trim().slice(0, 120)))
  );
  function hideQuick() {
    quick.hidden = true;
  }
  function showQuick(tab) {
    if (tab.owner) return; // hampir semua tombolnya mengubah dokumen, dan sisi samping hanya untuk dibaca
    const page = tab.selection && tab.view.mounted.get(tab.selection.from.page);
    const first = page?.selection?.firstElementChild?.getBoundingClientRect();
    if (!first) return;
    quick.hidden = false;
    const host = tab.view.root.getBoundingClientRect();
    const box = quick.getBoundingClientRect();
    const top = first.top - box.height - 8;
    quick.style.left = `${Math.max(host.left + 6, Math.min(first.left, host.right - box.width - 16))}px`;
    quick.style.top = `${top > host.top + 4 ? top : Math.min(first.bottom + 8, host.bottom - box.height - 8)}px`;
  }
  R.on('scroll', hideQuick);
  R.on('leave', hideQuick);
  R.on('tool', hideQuick);
  document.addEventListener('app:view', hideQuick);

  // ---------------------------------------------------------------------------
  // Tautan
  // ---------------------------------------------------------------------------
  const inside = (r, at) => at.x >= r.xNorm && at.x <= r.xNorm + r.wNorm && at.y >= r.yNorm && at.y <= r.yNorm + r.hNorm;
  const linkAt = (tab, at) => (at?.inside ? R.objectsNow(tab, at.page)?.links.find((l) => inside(l, at)) : null) || null;
  const linkHint = (tab, link) => (link.kind === 'page' ? `Ke halaman ${tab.info.pages[link.targetPage]?.label}` : link.uri);

  async function follow(tab, link) {
    if (link.kind === 'page') {
      R.jump(tab, link.targetPage, { y: link.targetY || 0 });
      return;
    }
    if (link.kind === 'file') {
      showToast(`Tautan ke file lain tidak dibuka demi keamanan: ${link.uri}`, 'warning');
      return;
    }
    const res = await api.openLink(link.uri);
    if (!res.ok && !res.cancelled) showToast(res.error, 'error');
  }
  Object.assign(R, { follow, linkHint });

  /** Kata di bawah jari yang ditekan lama. Di dalam pilihan yang sudah ada tidak ada yang berubah, supaya menunya berlaku untuk seluruh pilihan. */
  async function holdWord(tab, at) {
    if (!R.textNow(tab, at.page)) await R.text(tab, at.page);
    const caret = caretAt(tab, at);
    if (!caret || caret.distance >= 12) return;
    const { from, to } = tab.selection || {};
    if (!from || order(caret, from) < 0 || order(caret, to) > 0) setSelection(tab, caret, caret, 'word');
  }

  // ---------------------------------------------------------------------------
  // Alat Pilih: komentar → tautan → teks
  // ---------------------------------------------------------------------------
  const drags = new WeakMap(); // tampilan → yang sedang diseret di sana; dua jari bisa bekerja di kedua sisi sekaligus
  R.tools.select = {
    /** textOnly dipakai alat stabilo dkk.: komentar di bawah kursor tidak ikut terseret. */
    down(tab, at, e, textOnly = false) {
      hideQuick();
      drags.delete(tab);
      if (!at) return;
      const ann = at.inside && !textOnly ? R.annot?.hit(tab, at) : null;
      if (ann && R.annot.startMove(tab, ann, at, e)) {
        drags.set(tab, { kind: 'annot', ann });
        return;
      }
      const unit = R.clicks === 2 ? 'word' : R.clicks >= 3 ? 'line' : 'char';
      const caret = caretAt(tab, at);
      const drag = { kind: 'text', ann, link: linkAt(tab, at), unit, anchor: caret, at };
      drags.set(tab, drag);
      if (e.shiftKey && tab.selection && caret) {
        drag.anchor = order(caret, tab.selection.from) < 0 ? tab.selection.to : tab.selection.from;
        setSelection(tab, drag.anchor, caret);
      } else if (unit !== 'char' && caret && caret.distance < 12) setSelection(tab, caret, caret, unit);
      else clearSelection(tab);
      if (!R.textNow(tab, at.page)) {
        R.text(tab, at.page).then(() => {
          drag.anchor ||= caretAt(tab, at);
        });
      }
    },
    move(tab, at, e) {
      const drag = drags.get(tab);
      if (!drag || !at) return;
      if (drag.kind === 'annot') {
        R.annot.move(tab, at, e);
        return;
      }
      if (!drag.anchor) return;
      const focus = caretAt(tab, at);
      if (focus) setSelection(tab, drag.anchor, focus, drag.unit);
      else R.text(tab, at.page);
    },
    up(tab, at, e, moved) {
      const done = drags.get(tab);
      drags.delete(tab);
      if (!done) return;
      if (done.kind === 'annot') {
        R.annot.endMove(tab, at, e, moved);
        return;
      }
      if (moved || R.clicks > 1 || e.shiftKey) {
        if (tab.selection) showQuick(tab);
        return;
      }
      this.click(tab, at, e);
    },
    click(tab, at) {
      const ann = at?.inside ? R.annot?.hit(tab, at) : null;
      if (ann) {
        R.annot.select(tab, ann);
        return;
      }
      R.annot?.select(tab, null);
      const link = linkAt(tab, at);
      if (link) follow(tab, link);
    },
    cancel(tab) {
      if (drags.get(tab)?.kind === 'annot') R.annot.cancelMove(tab);
      drags.delete(tab);
    },
    double(tab, at) {
      const ann = at?.inside ? R.annot?.hit(tab, at) : null;
      if (ann) R.annot.edit(tab, ann);
    },
    hover(tab, at) {
      const root = tab.view.root;
      if (R.space || !at?.inside) {
        R.hint('');
        root.style.cursor = R.space ? 'grab' : '';
        return;
      }
      const ann = R.annot?.hit(tab, at);
      const link = ann ? null : linkAt(tab, at);
      R.hint(link ? linkHint(tab, link) : '');
      const caret = ann || link ? null : caretAt(tab, at);
      root.style.cursor = ann ? (R.annot.movable(ann) ? 'move' : 'pointer') : link ? 'pointer' : caret && caret.distance < 3 ? 'text' : '';
    },
    /** Jari: tekan lama memilih kata lalu bisa diteruskan ke kata berikutnya, atau memindahkan komentar di bawahnya. */
    finger(tab, at, point) {
      const held = R.annot?.finger(tab, at, point);
      if (held) return held;
      const ann = at?.inside && R.annot?.hit(tab, at);
      return ann ? { use: 'page', zoom: false, clicks: 1 } : { use: 'page', clicks: 2, hold: () => at && holdWord(tab, at) };
    },
    key(tab, e) {
      if (R.annot?.key(tab, e)) return true;
      if (e.key === 'Escape' && tab.selection) {
        clearSelection(tab);
        return true;
      }
      return false;
    },
    off() {
      R.hint('');
    },
  };

  R.contextItems.push((tab, at) => {
    const link = linkAt(tab, at);
    return [
      tab.selection && { label: 'Salin', icon: 'copy', shortcut: 'Ctrl+C', action: () => copySelection(tab) },
      tab.selection && { label: 'Salin sebagai Tabel', icon: 'grid', action: () => copySelection(tab, true) },
      tab.selection && { label: 'Bacakan Pilihan', icon: 'speaker', action: () => R.readAloud?.() },
      link && { label: link.kind === 'page' ? linkHint(tab, link) : 'Buka Tautan', icon: 'link', action: () => follow(tab, link) },
      link && link.kind !== 'page' && { label: 'Salin Alamat Tautan', icon: 'copy', action: () => api.copyText(link.uri) },
      !tab.selection && { label: 'Pilih Semua', shortcut: 'Ctrl+A', action: () => R.selectAll(tab) },
    ].filter(Boolean);
  });

  // ---------------------------------------------------------------------------
  // Pencarian
  // ---------------------------------------------------------------------------
  const options = { caseSensitive: false, wholeWord: false, regex: false };
  const input = el('input.input', { type: 'text', placeholder: 'Cari di dokumen', 'aria-label': 'Cari di dokumen', spellcheck: false });
  const count = el('span.find-count', { 'aria-live': 'polite' });
  const toggles = [
    ['Aa', 'Bedakan huruf besar dan kecil', 'caseSensitive'],
    ['ab|', 'Kata utuh saja', 'wholeWord'],
    ['.*', 'Pola regex', 'regex'],
  ].map(([text, label, key]) =>
    el('button.tb.find-opt', { type: 'button', title: label, 'aria-label': label, 'aria-pressed': 'false', dataset: { key }, onclick: () => {
      setOptions({ [key]: !options[key] });
      search();
    } }, text)
  );
  function setOptions(next) {
    Object.assign(options, next);
    for (const node of toggles) {
      const on = options[node.dataset.key];
      node.classList.toggle('on', on);
      node.setAttribute('aria-pressed', String(on));
    }
  }
  const bar = el(
    'div.rd-find',
    { hidden: true, role: 'search' },
    input,
    toggles,
    count,
    iconButton('up', 'Hasil sebelumnya (Shift+Enter)', () => stepMatch(-1)),
    iconButton('down', 'Hasil berikutnya (Enter)', () => stepMatch(1)),
    iconButton('layout', 'Tampilkan daftar hasil', () => R.openPanel('results'), { className: 'tb find-list' }),
    iconButton('folder', 'Cari di banyak file (Ctrl+Shift+F)', () => S.searchFiles(input.value.trim()), { className: 'tb find-files' }),
    iconButton('close', 'Tutup (Esc)', () => closeFind())
  );
  R.dom.host.append(bar);
  /** Bilahnya hanya satu dan mencari di sisi tempat ia sedang berada. Temuan setiap sisi tersimpan sendiri. */
  const subject = () => (R.side && R.dom.beside.contains(bar) ? R.side.peek : R.current());

  const searchSoon = debounce(() => search(), 220);
  input.addEventListener('input', searchSoon);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const find = subject()?.find;
      if (find && find.query === input.value && find.matches.length) stepMatch(e.shiftKey ? -1 : 1);
      else search();
    } else if (e.key === 'Escape') closeFind();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  /** `using`: pilihan pencarian yang dipakai; `at`: langsung ke temuan ke-`nth` di halaman `pageIndex`. */
  R.openFind = (text, { using = null, at = null } = {}) => {
    const tab = R.looking();
    if (!tab) return;
    if (tab !== subject()) placeBar(tab.owner ? R.dom.besideHost : R.dom.host);
    bar.hidden = false;
    if (using) setOptions(using);
    if (typeof text === 'string' && text) input.value = text;
    input.focus();
    input.select();
    if (input.value && (text || tab.find?.query !== input.value)) search(at);
  };
  /** Pindahkan bilah ke sisi lain, dengan kata yang dicari di sana. Kata yang sudah diketik dibawa bila di sana belum mencari apa pun. */
  function placeBar(host) {
    searchSoon.cancel();
    if (bar.parentNode !== host) host.append(bar);
    const find = subject()?.find;
    if (find) {
      input.value = find.query;
      setOptions(find.options);
    }
    showCount(subject());
  }
  function endFind(tab) {
    tab.find = null;
    drawMatches(tab);
    if (!tab.owner) R.emit('found', tab);
  }
  function closeFind() {
    searchSoon.cancel();
    bar.hidden = true;
    const tab = subject();
    // Bilahnya hilang untuk kedua sisi, jadi sorotan di sisi yang lain ikut dihapus.
    for (const look of new Set([R.current(), R.side?.peek, tab])) if (look?.find || (look && look === tab)) endFind(look);
    tab?.view.root.focus({ preventScroll: true });
  }

  /** `again`: isi dokumennya berubah, jadi yang tadi dicari dihitung lagi tanpa menggeser tempat membaca. */
  async function search(target = null, tab = subject(), again = false) {
    searchSoon.cancel();
    if (!tab) return;
    const query = again ? tab.find.query : input.value;
    const using = again ? tab.find.options : { ...options };
    const shown = () => tab === subject() && !bar.hidden; // ditutup selagi mencari: hasilnya tidak ditampilkan lagi
    if (!query.trim()) {
      count.textContent = '';
      endFind(tab);
      return;
    }
    if (shown()) count.textContent = 'Mencari';
    const res = await R.call(tab, 'sessionSearch', { query, ...using, seat: tab.owner ? 'samping' : 'utama' });
    if (res.superseded || (again ? !tab.find : !shown())) return;
    if (!res.ok) {
      if (shown()) count.textContent = '';
      tab.find = null;
      drawMatches(tab);
      showToast(res.error || 'Pencarian gagal.', 'error');
      return;
    }
    const byPage = new Map();
    res.matches.forEach((m, k) => {
      if (!byPage.has(m.pageIndex)) byPage.set(m.pageIndex, []);
      byPage.get(m.pageIndex).push(k);
    });
    const from = tab.view.current;
    const wanted = target && (byPage.get(target.pageIndex)?.[target.nth] ?? byPage.get(target.pageIndex)?.[0]);
    const at = wanted ?? Math.max(0, res.matches.findIndex((m) => m.pageIndex >= from));
    tab.find = { query, options: using, matches: res.matches, byPage, at: res.matches.length ? at : -1, truncated: res.truncated, noTextPages: res.noTextPages, pagesSearched: res.pagesSearched };
    showCount(tab);
    drawMatches(tab);
    if (res.matches.length && !again) revealMatch(tab);
    if (tab.owner) return; // panel hasil dan pemberitahuan milik sisi utama
    R.emit('found', tab);
    R.renderNotices();
  }

  function showCount(tab) {
    if (tab !== subject()) return;
    const f = tab?.find;
    count.textContent = !f ? '' : f.matches.length ? `${f.at + 1} / ${f.matches.length}${f.truncated ? '+' : ''}` : 'Tidak ada';
    count.classList.toggle('none', Boolean(f && !f.matches.length));
  }

  function revealMatch(tab) {
    const m = tab.find.matches[tab.find.at];
    tab.view.reveal(m.pageIndex, m.rects[0]);
    drawMatches(tab);
    showCount(tab);
  }
  function stepMatch(delta) {
    const tab = subject();
    if (!tab?.find?.matches.length) return;
    const n = tab.find.matches.length;
    tab.find.at = (tab.find.at + delta + n) % n;
    revealMatch(tab);
    if (!tab.owner) R.emit('found-step', tab);
  }
  R.goToMatch = (tab, k) => {
    tab.find.at = k;
    revealMatch(tab);
    R.emit('found-step', tab);
  };
  R.stepMatch = stepMatch;
  /** F3: temuan berikutnya di sisi yang sedang dilihat, tanpa memindahkan fokus. Sesudah bilahnya ditutup, kata terakhir dicari lagi. */
  R.findNext = async (delta) => {
    const tab = R.looking();
    if (!tab || R.organizing || document.querySelector('.present')) return; // halamannya sedang tidak terlihat
    if (tab !== subject()) placeBar(tab.owner ? R.dom.besideHost : R.dom.host);
    if (!input.value.trim()) {
      R.openFind();
      return;
    }
    bar.hidden = false;
    const fresh = tab.find?.query !== input.value;
    if (fresh) await search(); // berhenti di temuan pertama mulai halaman ini, jadi "berikutnya" sudah tercapai
    if (tab === subject() && (!fresh || delta < 0)) stepMatch(delta);
  };

  function drawMatches(tab, only = null) {
    for (const page of only ? [only] : tab.view.mounted.values()) {
      page.matches?.remove();
      page.matches = null;
      const list = tab.find?.byPage.get(page.index);
      if (!list) continue;
      page.matches = el(
        'div.dv-marks.found',
        {},
        list.flatMap((k) =>
          tab.find.matches[k].rects.map((r) =>
            el(`i${k === tab.find.at ? '.now' : ''}`, { style: { left: `${r.xNorm * 100}%`, top: `${r.yNorm * 100}%`, width: `${r.wNorm * 100}%`, height: `${r.hNorm * 100}%` } })
          )
        )
      );
      page.overlay.prepend(page.matches);
    }
  }

  // Dokumen hasil scan: tawarkan OCR begitu pencarian atau halaman pertama tidak punya teks.
  R.noticeItems.push((tab) =>
    tab.looksScanned || (tab.find && tab.find.noTextPages === tab.find.pagesSearched)
      ? { id: 'scan', icon: 'scanner', text: 'Dokumen ini hasil scan, jadi teksnya belum bisa dicari atau disalin.', actions: [['Kenali Teks (OCR)', () => S.openTool('ocr')]] }
      : null
  );

  R.on('mount', (tab, page) => drawMatches(tab, page));
  R.on('text', (tab, i) => {
    const page = tab.view.mounted.get(i);
    if (page) drawSelection(tab, page);
    // Tanpa teks tersimpan berarti halamannya baru saja berubah; penilaiannya menunggu teks yang baru.
    const first = tab.looksScanned === undefined && i === 0 ? R.textNow(tab, 0) : null;
    if (first) {
      tab.looksScanned = first.length === 0 && tab.info.pageCount > 0 && !tab.info.hasForm;
      if (tab.looksScanned) R.text(tab, Math.min(1, tab.info.pageCount - 1)).then((lines) => {
        tab.looksScanned = lines.length === 0;
        if (tab === R.current()) R.renderNotices();
      });
    }
  });
  R.on('change', (tab, { structure }) => {
    if (structure) clearSelection(tab);
    for (const look of R.looksOf(tab)) if (look.find) search(null, look, look.owner || look !== subject());
  });
  R.on('host', () => {
    const tab = R.current();
    if (tab !== subject()) return; // bilahnya sedang di sisi samping
    bar.hidden = !tab?.find;
    if (tab?.find) {
      input.value = tab.find.query;
      showCount(tab);
    }
  });
  // Sisi samping dibuka, ditutup, atau berganti isi. `swapped`: tempat membaca sisi utama ikut bertukar.
  R.on('beside', (swapped) => {
    if (!swapped && R.dom.host.contains(bar)) return;
    if (!R.side) R.dom.host.append(bar);
    // Temuannya ikut dokumennya pindah sisi, jadi bilahnya juga: tanpa bilah, sorotannya tidak bisa ditutup.
    else if (!subject()?.find) for (const look of [R.current(), R.side.peek]) if (look?.find) (look.owner ? R.dom.besideHost : R.dom.host).append(bar);
    bar.hidden = !subject()?.find;
    if (!bar.hidden) placeBar(bar.parentNode);
  });

  Object.assign(R, { clearSelection, drawSelection, drawMatches, linkAt, caretAt, linkHint, follow });
})();
