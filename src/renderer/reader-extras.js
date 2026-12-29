// ============================================================================
// Alat tambahan pembaca: salin area sebagai gambar, mode presentasi, dan bacakan teks.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { showToast } = S;
  const { el, iconButton, rename, menu, dialog, select, paintCanvas, stem, clamp } = S.ui;

  // ---------------------------------------------------------------------------
  // Seret kotak di satu halaman; dipakai juga oleh alat lain (R.marquee).
  // ---------------------------------------------------------------------------
  /** Alat yang meminta pengguna menyeret sebuah area. onArea(tab, { pageIndex, xNorm, yNorm, wNorm, hNorm }, e) */
  R.areaTool = ({ onArea, onClick, className = '' }) => {
    let start = null;
    let box = null;
    const rect = (at) => {
      const x = clamp(at.x, 0, 1);
      const y = clamp(at.y, 0, 1);
      return { pageIndex: start.page, xNorm: Math.min(start.x, x), yNorm: Math.min(start.y, y), wNorm: Math.abs(x - start.x), hNorm: Math.abs(y - start.y) };
    };
    const reset = () => {
      box?.remove();
      box = start = null;
    };
    return {
      cursor: 'crosshair',
      down(tab, at) {
        reset();
        if (!at) return;
        start = { page: at.page, x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1) };
      },
      move(tab, at) {
        if (!start || !at || at.page !== start.page) return;
        const page = tab.view.mounted.get(start.page);
        if (!page) return;
        box ||= page.overlay.appendChild(el(`div.dv-marquee${className}`));
        const r = rect(at);
        Object.assign(box.style, { left: `${r.xNorm * 100}%`, top: `${r.yNorm * 100}%`, width: `${r.wNorm * 100}%`, height: `${r.hNorm * 100}%` });
      },
      up(tab, at, e, moved) {
        if (!start) return;
        const target = at && at.page === start.page ? at : start;
        const area = rect(target);
        const origin = start;
        reset();
        const page = tab.info.pages[area.pageIndex];
        if (moved && area.wNorm * page.width > 4 && area.hNorm * page.height > 4) onArea(tab, area, e);
        else onClick?.(tab, { page: origin.page, x: origin.x, y: origin.y, inside: true }, e);
      },
      cancel: reset,
      off: reset,
      key(tab, e) {
        if (e.key !== 'Escape') return false;
        reset();
        R.setTool('select');
        return true;
      },
    };
  };

  R.tools.snapshot = R.areaTool({
    async onArea(tab, area, e) {
      if (!tab.info.permissions.copy) {
        showToast('Pembuat dokumen ini melarang penyalinan.', 'warning');
        return;
      }
      const a = tab.view.turnPoint(area.xNorm, area.yNorm);
      const b = tab.view.turnPoint(area.xNorm + area.wNorm, area.yNorm + area.hNorm);
      const res = await R.call(tab, 'sessionCopyRegion', {
        pageIndex: area.pageIndex,
        rotation: tab.view.rotation,
        xNorm: Math.min(a.x, b.x),
        yNorm: Math.min(a.y, b.y),
        wNorm: Math.abs(a.x - b.x),
        hNorm: Math.abs(a.y - b.y),
      });
      if (!res.ok) {
        showToast(res.error, 'error');
        return;
      }
      await api.copyImage({ width: res.width, height: res.height, data: res.data });
      showToast('Area disalin sebagai gambar. Tempel dengan Ctrl+V.', 'success');
      menu({ x: e.clientX, y: e.clientY }, [
        {
          label: 'Simpan sebagai Gambar',
          icon: 'image',
          action: async () => {
            const outputPath = await api.pickSave({ title: 'Simpan Gambar', defaultName: `${stem(tab.fileName)}_hal${area.pageIndex + 1}.png`, filters: [{ name: 'PNG', extensions: ['png'] }, { name: 'JPEG', extensions: ['jpg'] }] });
            if (!outputPath) return;
            const saved = await api.saveImage({ width: res.width, height: res.height, data: res.data, outputPath });
            showToast(saved.ok ? `"${saved.outputFileName}" tersimpan.` : saved.error, saved.ok ? 'success' : 'error');
          },
        },
        { label: 'Kenali Teks di Area Ini (OCR)', icon: 'scanner', action: () => readArea(tab, area) },
        { label: 'Baca Kode QR di Area Ini', icon: 'qr', action: () => R.readCodes(tab, { area }) },
      ]);
    },
  });

  async function readArea(tab, area) {
    showToast('Mengenali teks', 'info');
    const res = await api.ocrRegion({ filePath: tab.filePath, password: tab.password, ...area });
    if (!res.ok) {
      showToast(res.error || 'Teks di area ini gagal dikenali.', 'error');
      return;
    }
    const box = el('textarea.textarea', { value: res.text || '', rows: 8 });
    const copy = await dialog({
      title: 'Teks hasil OCR',
      width: 520,
      body: [box, res.text ? null : el('p.dlg-text', {}, 'Tidak ada teks yang dikenali di area ini.')],
      actions: [{ label: 'Tutup', value: false }, { label: 'Salin', value: true, primary: true }],
    });
    if (copy) await api.copyText(box.value);
  }

  // ---------------------------------------------------------------------------
  // Presentasi
  // ---------------------------------------------------------------------------
  R.endPresentation = () => {}; // presentasi yang sedang berjalan ditutup bila ada file datang dari Windows
  R.present = async () => {
    const tab = R.current();
    if (!tab) return;
    let index = tab.view.current;
    let token = 0;
    const cache = new Map();
    const canvas = el('canvas');
    const counter = el('div.present-count');
    const layer = el('div.present', { tabIndex: 0, role: 'dialog', 'aria-label': 'Presentasi' }, canvas, counter);
    document.body.append(layer);
    layer.focus();

    const load = (i) => {
      const { width, height } = tab.info.pages[i];
      const scale = Math.min((innerWidth * devicePixelRatio) / width, (innerHeight * devicePixelRatio) / height);
      const key = `${i}|${scale.toFixed(3)}`;
      if (!cache.has(key)) {
        cache.set(key, R.call(tab, 'sessionRender', { pageIndex: i, scale, annotations: tab.view.annotations }));
        if (cache.size > 4) cache.delete(cache.keys().next().value);
      }
      return cache.get(key);
    };
    const draw = async () => {
      const mine = ++token;
      const res = await load(index);
      if (mine !== token || !res.ok) return;
      paintCanvas(canvas, res);
      canvas.style.width = `${res.width / devicePixelRatio}px`;
      canvas.hidden = false;
      counter.textContent = `${index + 1} / ${tab.info.pageCount}`;
      if (index + 1 < tab.info.pageCount) load(index + 1);
    };
    const go = (i) => {
      const next = clamp(i, 0, tab.info.pageCount - 1);
      if (next !== index) {
        index = next;
        draw();
      }
    };
    let idle = null;
    const wake = () => {
      layer.classList.remove('idle');
      clearTimeout(idle);
      idle = setTimeout(() => layer.classList.add('idle'), 1800);
    };
    const close = () => {
      R.endPresentation = () => {};
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', draw);
      clearTimeout(idle);
      layer.remove();
      api.setFullScreen(false);
      setTimeout(() => {
        tab.view.goTo(index);
        tab.view.root.focus({ preventScroll: true });
      }, 120);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'F5') close();
      else if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n'].includes(e.key)) go(index + 1);
      else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p'].includes(e.key)) go(index - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(tab.info.pageCount - 1);
      else if (e.key === 'b') canvas.hidden = !canvas.hidden;
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    R.endPresentation = close;
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', draw);
    layer.addEventListener('click', () => go(index + 1));
    layer.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      go(index - 1);
    });
    let lastWheel = 0;
    layer.addEventListener('wheel', (e) => {
      if (performance.now() - lastWheel < 180) return;
      lastWheel = performance.now();
      go(index + Math.sign(e.deltaY));
    }, { passive: true });
    layer.addEventListener('pointermove', wake);
    wake();
    await api.setFullScreen(true);
    draw();
  };

  // ---------------------------------------------------------------------------
  // Bacakan teks (suara Windows, tanpa internet)
  // ---------------------------------------------------------------------------
  const synth = window.speechSynthesis;
  let reading = null;

  const voices = () => synth.getVoices().filter((v) => v.localService !== false);
  function pickVoice(list, name) {
    return list.find((v) => v.name === name) || list.find((v) => /^id/i.test(v.lang)) || list.find((v) => v.default) || list[0];
  }

  /** Potong teks halaman per kalimat, sambil mencatat letak setiap kata untuk penanda. */
  function chunksOf(lines, from) {
    const chunks = [];
    let text = '';
    let words = [];
    const flush = () => {
      if (text.trim()) chunks.push({ text, words });
      text = '';
      words = [];
    };
    lines.forEach((line, li) =>
      line.words.forEach((w, wi) => {
        if (from && (li < from.li || (li === from.li && wi < from.wi))) return;
        words.push({ at: text.length, w });
        text += `${w.t} `;
        // Nomor butir seperti "1." bukan akhir kalimat.
        if ((/[.!?:;]$/.test(w.t) && !/^\(?(\d{1,3}|[a-z]|[ivx]{1,4})[.)]$/i.test(w.t)) || text.length > 240) flush();
      })
    );
    flush();
    return chunks;
  }

  function markWord(tab, pageIndex, w) {
    const page = tab.view.mounted.get(pageIndex);
    reading?.mark?.remove();
    if (!page || !reading) return;
    reading.mark = page.overlay.appendChild(el('div.dv-marks.spoken', {}, el('i', { style: { left: `${w.x * 100}%`, top: `${w.y * 100}%`, width: `${w.w * 100}%`, height: `${w.h * 100}%` } })));
  }

  function stopReading() {
    if (!reading) return;
    const done = reading;
    reading = null;
    synth.cancel();
    done.mark?.remove();
    done.bar.remove();
  }
  R.on('leave', stopReading);
  R.on('closed', stopReading);

  R.readAloud = async () => {
    if (reading) {
      stopReading();
      return;
    }
    const tab = R.current();
    if (!tab) return;
    if (R.looking() !== tab) {
      R.tellReadOnly('Yang bisa dibacakan hanya sisi yang dikerjakan. Untuk dokumen ini');
      return;
    }
    let list = voices();
    if (!list.length) {
      await new Promise((done) => {
        synth.addEventListener('voiceschanged', done, { once: true });
        setTimeout(done, 800);
      });
      list = voices();
    }
    if (!list.length) {
      showToast('Windows belum punya suara pembaca. Tambahkan di Pengaturan > Waktu & bahasa > Ucapan.', 'warning');
      return;
    }
    const saved = R.prefs.speech || {};
    if (!saved.voice && !list.some((v) => /^id/i.test(v.lang))) showToast('Suara bahasa Indonesia belum terpasang, jadi dibacakan dengan suara lain. Tambahkan di Pengaturan > Waktu & bahasa > Ucapan.', 'info');
    const state = { tab, page: tab.selection?.from.page ?? tab.view.current, from: tab.selection?.from || null, chunks: [], at: 0, rate: saved.rate || 1, voice: pickVoice(list, saved.voice), token: 0 };
    const pause = iconButton('pause', 'Jeda', () => {
      if (synth.paused) synth.resume();
      else synth.pause();
      showPause(synth.paused);
    });
    const showPause = (paused) => {
      pause.replaceChildren(S.ui.icon(paused ? 'play' : 'pause'));
      rename(pause, paused ? 'Lanjutkan' : 'Jeda');
    };
    const remember = () => R.setPref({ speech: { rate: state.rate, voice: state.voice.name } });
    const choice = (label, options, value, onchange) => {
      const node = select(options, value, onchange);
      node.title = label;
      node.setAttribute('aria-label', label);
      return node;
    };
    state.bar = el(
      'div.speech-bar',
      { role: 'toolbar', 'aria-label': 'Bacakan teks' },
      iconButton('left', 'Kalimat sebelumnya', () => skip(-1)),
      pause,
      iconButton('right', 'Kalimat berikutnya', () => skip(1)),
      choice('Kecepatan membaca', [['0.7', 'Lambat'], ['1', 'Normal'], ['1.3', 'Cepat'], ['1.7', 'Sangat cepat']], String(state.rate), (v) => {
        state.rate = Number(v);
        remember();
        skip(0);
      }),
      choice('Suara', list.map((v) => [v.name, v.name.replace(/^Microsoft /, '').replace(/ - .*/, '')]), state.voice.name, (name) => {
        state.voice = list.find((v) => v.name === name);
        remember();
        skip(0);
      }),
      iconButton('stop', 'Berhenti', stopReading)
    );
    R.dom.host.append(state.bar);
    reading = state;
    R.clearSelection(tab);

    async function loadPage(i, fromEnd = false) {
      const lines = await R.text(tab, i);
      state.page = i;
      state.chunks = chunksOf(lines, state.from && state.from.page === i ? state.from : null);
      state.from = null;
      state.at = fromEnd ? Math.max(0, state.chunks.length - 1) : 0;
    }
    async function speak() {
      const mine = ++state.token;
      while (reading === state && state.at >= state.chunks.length) {
        if (state.page + 1 >= tab.info.pageCount) {
          stopReading();
          return;
        }
        await loadPage(state.page + 1);
      }
      if (reading !== state || mine !== state.token) return;
      const chunk = state.chunks[state.at];
      const first = chunk.words[0].w;
      tab.view.reveal(state.page, { xNorm: first.x, yNorm: first.y, wNorm: first.w, hNorm: first.h });
      markWord(tab, state.page, first);
      const say = new SpeechSynthesisUtterance(chunk.text);
      say.voice = state.voice;
      say.lang = state.voice.lang;
      say.rate = state.rate;
      say.onboundary = (e) => {
        if (mine !== state.token) return;
        const word = chunk.words.findLast((w) => w.at <= e.charIndex);
        if (word) markWord(tab, state.page, word.w);
      };
      say.onend = () => {
        if (mine !== state.token || reading !== state) return;
        state.at++;
        speak();
      };
      synth.speak(say);
    }
    async function skip(delta) {
      state.token++;
      synth.cancel();
      synth.resume();
      showPause(false);
      state.at += delta;
      if (state.at < 0) {
        if (state.page > 0) await loadPage(state.page - 1, true);
        else state.at = 0;
      }
      speak();
    }

    await loadPage(state.page);
    if (!state.chunks.length && state.page + 1 >= tab.info.pageCount) {
      stopReading();
      showToast('Tidak ada teks yang bisa dibacakan. Jalankan OCR bila dokumen ini hasil scan.', 'warning');
      return;
    }
    speak();
  };
})();
