// Ukuran tampilan dan tema: apa yang boleh dipilih, dan nilai yang dipakai di layar yang sekarang.
const SCALES = [1, 1.15, 1.3, 1.5];
const THEMES = ['system', 'light', 'dark'];
// Bidang tersempit yang masih memuat semua alat, dalam ukuran tampilan 100%. Tinggi jendela ikut menghitung bilah judul dan menu.
const ROOM = { width: 640, height: 430 };
// Warna latar aplikasi di styles.css. Jendela memakainya sebelum halamannya digambar, jadi tidak ada kilatan warna lain.
const BACKGROUND = { light: '#f4f6fb', dark: '#0b1120' };

/** Ukuran yang masih menyisakan jendela yang bisa dipakai di bidang kerja layar ini. 100% selalu ada. */
const scalesFor = ({ width, height }) => SCALES.filter((n) => n === 1 || (width / n >= ROOM.width && height / n >= ROOM.height));

/** Ukuran yang dipakai: pilihan pengguna, atau yang terbesar di bawahnya bila layarnya terlalu kecil. */
const scaleFor = (wanted, area) => Math.max(...scalesFor(area).filter((n) => n <= (Number(wanted) || 1) + 0.001), 1);

const themeOf = (value) => (THEMES.includes(value) ? value : 'system');
const backgroundOf = (dark) => (dark ? BACKGROUND.dark : BACKGROUND.light);

module.exports = { SCALES, scalesFor, scaleFor, themeOf, backgroundOf };
