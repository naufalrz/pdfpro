// Komentar, daftar isi, dan alat ukur bekerja langsung di pembaca. Tampilannya di sini hanya kartu pilih file.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;

  S.tool('review', {
    startTitle: 'Pilih PDF yang akan dikomentari',
    viewer: false,
    async redirect(t, filePath, options) {
      if (await R.open(filePath, options)) R.review();
    },
  });
})();
