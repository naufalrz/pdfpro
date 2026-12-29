// ============================================================================
// DRAF — pekerjaan yang belum disimpan di sebuah alat dicatat sesaat sesudah setiap perubahan, lalu ditawarkan lagi bila
// aplikasinya berhenti mendadak. Catatannya terenkripsi dan diurus src/main/draft-store.js.
//
// Alat yang pekerjaannya dicatat menulis dua kait:
//   draft(t, pack)                      → data biasa (yang bisa menjadi JSON), atau null bila sekarang tidak ada yang bisa dicatat.
//                                         Gambar { path } atau { dataUrl } dibungkus pack(art), supaya isinya cukup ditulis sekali.
//   restore(t, data, { unpack, changed }) → kalimat tentang setiap bagian yang tidak bisa dipulihkan; boleh menunggu.
//                                         `changed` = filenya sudah berbeda dari saat dicatat. unpack(art) null = gambarnya hilang.
// Kerangka alat memanggil changed() dari setDirty(), jadi alat cukup menandai pekerjaannya seperti biasa.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, dialog, checkbox, formatDate, dirName } = S.ui;

  const WAIT_MS = 1000; // jeda sesudah perubahan terakhir
  const MAX_WAIT_MS = 5000; // mengetik tanpa berhenti tetap dicatat
  const RETRY_MS = 30000; // foldernya tidak bisa ditulis: gambar besar tidak dikirim ulang pada setiap ketikan
  const SURVIVED_MS = 3000; // alat yang masih hidup sesudah ini tidak dihentikan oleh draf yang baru dipulihkan
  const CHANGED = 'File sudah berubah sejak terakhir dibuka, jadi posisi perubahan yang dipulihkan perlu diperiksa.'; // sama dengan kalimat di pembaca
  const KEPT = 'Catatannya tetap disimpan dan ditawarkan lagi saat aplikasi dibuka.';

  /** `id` diberikan untuk draf yang dipulihkan: pekerjaannya diteruskan di catatan yang sama. */
  const newDraft = (id = null) => ({ id: id || crypto.randomUUID(), started: Boolean(id), saved: Boolean(id), keys: new Map(), sent: new Set(), count: 0, since: 0, timer: 0 });

  // ---------------------------------------------------------------------------
  // Mencatat
  // ---------------------------------------------------------------------------
  function changed(tool, on) {
    if (tool.restoring || !tool.has('draft')) return;
    if (!on) {
      const { draft } = tool;
      tool.draft = null;
      if (!draft) return;
      draft.dead = true;
      clearTimeout(draft.timer);
      if (draft.started) api.discardDraft(draft.id);
      return;
    }
    const draft = (tool.draft ||= newDraft());
    draft.since ||= performance.now();
    clearTimeout(draft.timer);
    const [soon, late] = draft.failed ? [RETRY_MS, RETRY_MS] : [WAIT_MS, MAX_WAIT_MS];
    const wait = Math.max(0, Math.min(soon, draft.since + late - performance.now()));
    draft.timer = setTimeout(() => requestIdleCallback(() => write(tool, draft), { timeout: 1000 }), wait);
  }

  async function write(tool, draft) {
    if (draft.dead || !tool.doc) return;
    if (draft.writing) {
      draft.again = true;
      return;
    }
    draft.writing = true;
    draft.since = 0;
    const pictures = [];
    const uses = new Set();
    const pack = (art) => {
      const source = art?.path || art?.dataUrl;
      if (!source) return art;
      if (!draft.keys.has(source)) draft.keys.set(source, `g${++draft.count}`);
      const key = draft.keys.get(source);
      if (!draft.sent.has(key)) pictures.push(art.path ? { key, path: art.path } : { key, dataUrl: art.dataUrl });
      draft.sent.add(key);
      uses.add(key);
      const { path, dataUrl, ...rest } = art;
      return { ...rest, picture: key };
    };
    let res = { ok: false };
    try {
      const work = tool.hook('draft', pack);
      const { filePath, fileSize, mtimeMs, password } = tool.doc;
      if (work) {
        draft.started = true;
        res = await api.saveDraft({ id: draft.id, tool: tool.view, mode: tool.mode, filePath, size: fileSize, mtimeMs, needsPassword: Boolean(password), data: { page: tool.viewer?.current || 0, work }, pictures, uses: [...uses] });
      } else if (draft.started) {
        // Semuanya sudah dihapus pengguna, jadi catatan lamanya tidak boleh muncul lagi.
        draft.started = false;
        draft.sent.clear();
        await api.discardDraft(draft.id);
      }
    } catch (err) {
      S.logError(err, 'draf alat');
    }
    draft.writing = false;
    draft.failed = !res.ok && pictures.length > 0;
    // Yang gagal disalin dikirim lagi bersama perubahan berikutnya.
    for (const { key } of pictures) if (!res.ok || res.missing?.includes(key)) draft.sent.delete(key);
    if (draft.dead) return;
    const saved = Boolean(res.ok && !res.missing);
    if (draft.saved !== saved) {
      draft.saved = saved;
      S.reportUnsaved?.();
    }
    if (draft.again) {
      draft.again = false;
      changed(tool, true);
    }
  }

  // ---------------------------------------------------------------------------
  // Memulihkan
  // ---------------------------------------------------------------------------
  /** Buka alatnya dengan dokumen draf itu. Isinya dipasang sesudah dokumennya terbuka, juga bila password-nya harus ditanyakan dulu. */
  async function restore({ id, tool: view, fileName }) {
    const { tool } = S.tools[view];
    S.switchView(view);
    // Pengguna sudah mulai mengerjakan sesuatu di alat ini sebelum menjawab daftarnya.
    if (tool.refuseWhileBusy() || !(await tool.mayDiscard())) {
      showToast(`Pekerjaan pada ${fileName} belum dipulihkan. ${KEPT}`, 'info');
      return;
    }
    const kept = await api.openDraft(id);
    if (!kept.ok) {
      showToast(`${fileName}: ${kept.error}`, 'error');
      return;
    }
    tool.setDirty(false); // draf pekerjaan yang dibuang ikut dihapus, sebelum catatannya beralih ke draf ini
    if (kept.mode) tool.setMode(kept.mode);
    tool.restoring = { ...kept, id };
    if (kept.needsPassword) showToast(`Masukkan password ${fileName} untuk memulihkan pekerjaan Anda di ${tool.name}.`, 'info');
    await tool.open(kept.filePath, { pageIndex: kept.data.page, force: true });
  }

  /** Pemulihan yang masih menunggu ditinggalkan: pengguna memilih file lain, atau dokumennya tidak bisa dibuka. Catatannya tetap ada. */
  function leave(tool) {
    if (!tool.restoring) return;
    api.releaseDraft(tool.restoring.id);
    tool.restoring = null;
  }

  /** Dokumennya sudah terbuka di alat: pasang isi draf yang menunggu. */
  async function arrive(tool) {
    const kept = tool.restoring;
    if (!kept) return;
    const { doc } = tool;
    let lost = null;
    try {
      await tool.starting; // sebagian alat membaca isi dokumennya dulu
      await api.tryingDraft(kept.id);
      const unpack = (art) => {
        if (!art?.picture) return art;
        const { picture, ...rest } = art;
        return kept.pictures[picture] ? { ...rest, ...kept.pictures[picture] } : null;
      };
      if (tool.doc === doc) lost = (await tool.hook('restore', kept.data.work, { unpack, changed: kept.state === 'changed' })) || [];
    } catch (err) {
      console.error(err);
      S.logError(err, `memulihkan ${tool.view}`);
    }
    if (tool.restoring !== kept) return;
    tool.restoring = null;
    const complete = lost?.length === 0;
    // Catatan yang tidak pulih seluruhnya tidak ditimpa, supaya sisanya masih bisa dicoba lagi.
    tool.draft = complete ? newDraft(kept.id) : null;
    if (complete) {
      for (const [key, art] of Object.entries(kept.pictures)) {
        tool.draft.keys.set(art.path || art.dataUrl, key);
        tool.draft.sent.add(key);
        tool.draft.count = Math.max(tool.draft.count, Number(key.slice(1)));
      }
    }
    setTimeout(() => (complete ? api.draftSettled : api.releaseDraft)(kept.id), SURVIVED_MS);
    changed(tool, tool.dirty);
    S.reportUnsaved?.();
    if (!lost) showToast(`Pekerjaan di ${tool.name} tidak bisa dipulihkan. ${KEPT}`, 'error');
    else {
      if (kept.state === 'changed') showToast(CHANGED, 'warning');
      if (complete) showToast(`Pekerjaan Anda di ${tool.name} sudah kembali, tetapi belum disimpan.`, 'success');
      else await explain(tool, kept.id, lost, kept.state === 'changed');
    }
  }

  async function explain(tool, id, lost, changed) {
    const choice = await dialog({
      title: 'Sebagian pekerjaan tidak bisa dipulihkan',
      width: 520,
      body: [
        el('p.dlg-text', {}, `Yang berikut dari pekerjaan Anda di ${tool.name} tidak dipasang${changed ? `, karena isi ${tool.doc?.fileName || 'filenya'} sudah berubah dan bisa mengenai bagian yang salah` : ''}:`),
        el('ul.dlg-list', {}, lost.map((line) => el('li', {}, line))),
        el('p.dlg-text.dlg-small', {}, `Selama catatannya disimpan, semuanya ditawarkan lagi saat aplikasi dibuka${changed ? ', misalnya sesudah file yang lama dikembalikan' : ''}.`),
      ],
      actions: [
        { label: 'Buang Catatan', value: 'discard' },
        { label: 'Simpan Catatan', value: null, primary: true },
      ],
    });
    if (choice === 'discard') api.discardDraft(id);
  }

  const NOTES = {
    missing: 'Filenya tidak ditemukan di tempat semula, jadi belum bisa dipulihkan.',
    away: 'Drive tempat filenya tidak menjawab, jadi belum bisa dipulihkan.',
    changed: 'Filenya sudah berubah sejak dikerjakan. Sebagian mungkin tidak bisa dipulihkan.',
  };

  /**
   * Baris untuk dialog "Pulihkan perubahan yang belum disimpan?" di reader.js.
   * @returns {{ rows: Element[], finish(choice) }} `choice` = 'recover', 'discard', atau null untuk nanti
   */
  async function offered() {
    // Daftar yang gagal dibaca tidak boleh menahan yang lain: dialog pembaca dan tab yang dibuka kembali menunggunya.
    const { items = [] } = await api.listDrafts().catch((err) => S.logError(err, 'daftar draf') || {});
    const taken = new Set(); // satu alat memegang satu dokumen, jadi hanya satu draf per alat yang dipulihkan sekaligus
    const picks = items
      .filter((item) => S.tools[item.tool]?.tool.has('restore'))
      .map((item) => {
        const usable = !['missing', 'away'].includes(item.state);
        const on = usable && !item.tried && !taken.has(item.tool);
        if (on) taken.add(item.tool);
        const notes = [
          items.some((other) => other.fileName === item.fileName && other.filePath !== item.filePath) ? `Dari folder ${dirName(item.filePath)}.` : '',
          item.tried && usable ? 'Aplikasi pernah berhenti saat memulihkan yang ini.' : NOTES[item.state],
          usable && !item.tried && !on ? 'Satu alat hanya memegang satu dokumen, jadi pilih salah satu. Yang lain ditawarkan lagi saat aplikasi dibuka berikutnya.' : '',
        ].filter(Boolean);
        const box = checkbox([`${item.fileName} (${S.toolInfo(item.tool).name}), ${formatDate(item.savedAt)}`, notes.length ? el('small', {}, notes.join(' ')) : null], on, (ticked) => {
          for (const other of picks) if (ticked && other.item !== item && other.item.tool === item.tool) other.box.input.checked = false;
        });
        box.input.disabled = !usable;
        return { item, box };
      });
    return {
      rows: picks.map((p) => p.box),
      async finish(choice) {
        for (const { item, box } of picks) {
          try {
            if (choice === 'discard') await api.discardDraft(item.id);
            else if (choice === 'recover' && box.input.checked) await restore(item);
          } catch (err) {
            S.logError(err, 'draf alat'); // sisanya tetap dipulihkan
            leave(S.tools[item.tool].tool);
            showToast(`Pekerjaan pada ${item.fileName} belum dipulihkan. ${KEPT}`, 'error');
          }
        }
      },
    };
  }

  /** Pekerjaan alat ini sudah tercatat, jadi boleh dijanjikan kembali bila tampilannya berhenti sekarang. */
  const covers = (tool) => Boolean(tool.draft?.saved);

  /** Kotak yang masih bisa dipasang di dokumen ini, dan kalimat untuk yang tidak. */
  function sift(tool, boxes, describe, usable = () => true) {
    const fits = boxes.filter((b) => b.pageIndex < tool.doc.pageCount && usable(b));
    return { fits, lost: boxes.filter((b) => !fits.includes(b)).map((b) => `Halaman ${b.pageIndex + 1}: ${describe(b)}`) };
  }

  S.drafts = { changed, arrive, leave, offered, covers, sift };
})();
