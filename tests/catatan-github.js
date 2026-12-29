// Di GitHub Actions, sebab kegagalan ditulis juga sebagai catatan di halaman hasilnya, jadi terbaca tanpa membuka log.
// Di komputer sendiri tidak melakukan apa-apa.
const MAX = 3000; // cukup untuk pesannya dan beberapa baris letaknya

const escape = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** @param {'awal'|'akhir'} keep bagian yang dipertahankan bila terlalu panjang */
function noteFailure(title, detail, keep = 'awal') {
  if (!process.env.GITHUB_ACTIONS) return;
  const text = String(detail?.stack || detail).trim();
  const short = text.length <= MAX ? text : keep === 'awal' ? `${text.slice(0, MAX)} …` : `… ${text.slice(-MAX)}`;
  console.log(`\n::error title=${escape(title).replace(/:/g, '%3A').replace(/,/g, '%2C')}::${escape(short)}`);
}

module.exports = { noteFailure };
