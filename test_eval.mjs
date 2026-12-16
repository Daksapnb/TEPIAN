import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8765';
const LAT0 = -6.6, LON0 = 106.8;
const KX = 111320 * Math.cos(LAT0 * Math.PI / 180);
const KY = 110574;
const toXY = (lon, lat) => [(lon - LON0) * KX, (lat - LAT0) * KY];

const TY = [
  { k: 'pend', n: 'Pendidikan', a: ['school', 'kindergarten', 'college', 'university'] },
  { k: 'kes', n: 'Kesehatan', a: ['hospital', 'clinic', 'doctors'] },
  { k: 'ibd', n: 'Peribadatan', a: ['place_of_worship'] },
  { k: 'pub', n: 'Pemerintahan & darurat', a: ['townhall', 'police', 'fire_station'] }
];

function ringsOf(g) {
  return g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
}
function pip(x, y, polys) {
  for (const poly of polys) {
    let ins = false;
    for (const r of poly) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const a = r[i], b = r[j];
        if (((a[1] > y) !== (b[1] > y)) && (x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0])) ins = !ins;
      }
    }
    if (ins) return true;
  }
  return false;
}
function ringArea(r) {
  let s = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
  return Math.abs(s / 2);
}
function segDist(px, py, s) {
  const dx = s[2] - s[0], dy = s[3] - s[1], l = dx * dx + dy * dy;
  let t = l ? ((px - s[0]) * dx + (py - s[1]) * dy) / l : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const x = s[0] + t * dx - px, y = s[1] + t * dy - py;
  return Math.sqrt(x * x + y * y);
}

console.log('=== 1. EVALUASI KONEKTIVITAS API SERVER ===');
const health = await fetch(`${BASE}/api/health`).then(r => r.json());
assert.equal(health.ok, true);
console.log('[PASS] /api/health:', health);

const tKel0 = Date.now();
const kelRes = await fetch(`${BASE}/api/kelurahan?refresh=1`).then(r => r.json());
assert.equal(kelRes.ok, true);
assert.ok(kelRes.data.features.length > 0, 'Kelurahan harus > 0');
console.log(`[PASS] /api/kelurahan (${kelRes.source}): ${kelRes.data.features.length} fitur dalam ${Date.now() - tKel0}ms`);

const tOsm0 = Date.now();
const osmRes = await fetch(`${BASE}/api/osm?refresh=1`).then(r => r.json());
assert.equal(osmRes.ok, true);
assert.ok(osmRes.data.length > 0, 'Data OSM harus > 0');
console.log(`[PASS] /api/osm (${osmRes.source}, via ${osmRes.meta?.upstream}): ${osmRes.data.length} elemen dalam ${Date.now() - tOsm0}ms`);

for (const kind of ['banjir', 'longsor']) {
  const meta = await fetch(`${BASE}/api/inarisk/${kind}?f=json`).then(r => r.json());
  assert.ok(meta.name, `inaRISK ${kind} metadata harus ada`);
  const img = await fetch(`${BASE}/api/inarisk/${kind}/exportImage?bbox=11877000,-746500,11900000,-725000&bboxSR=3857&imageSR=3857&size=128,128&format=png32&transparent=true&f=image`);
  assert.equal(img.status, 200);
  const bytes = (await img.arrayBuffer()).byteLength;
  assert.ok(bytes > 500, `inaRISK ${kind} image terlalu kecil`);
  console.log(`[PASS] /api/inarisk/${kind}: ${meta.name}, exportImage=${bytes} bytes`);
}

// Test BMKG using first kelurahan with KDEPUM
const firstWithCode = kelRes.data.features.find(f => String(f.properties?.KDEPUM || '').replace(/\D/g, '').length === 10);
assert.ok(firstWithCode, 'Harus ada kelurahan dengan KDEPUM');
const rawCode = String(firstWithCode.properties.KDEPUM).replace(/\D/g, '');
const adm4 = `${rawCode.slice(0, 2)}.${rawCode.slice(2, 4)}.${rawCode.slice(4, 6)}.${rawCode.slice(6)}`;
const bmkgRes = await fetch(`${BASE}/api/bmkg?adm4=${adm4}`).then(r => r.json());
const wxItems = ((bmkgRes.data && bmkgRes.data[0] && bmkgRes.data[0].cuaca) || []).flat();
assert.ok(wxItems.length > 0, 'Prakiraan cuaca BMKG harus terisi');
console.log(`[PASS] /api/bmkg (${firstWithCode.properties.NAMOBJ}, ${adm4}): ${wxItems.length} slot cuaca, contoh=${wxItems[0].weather_desc} ${wxItems[0].t}°C`);

console.log('\n=== 2. EVALUASI BASEMAP TILES (KOTA BOGOR z=13 x=6526 y=4246) ===');
const basemapChecks = [
  ['Esri Abu terang', 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/13/4246/6526'],
  ['CartoDB Terang', 'https://a.basemaps.cartocdn.com/light_all/13/6526/4246.png'],
  ['Rupabumi BIG', 'https://geoservices.big.go.id/rbi/rest/services/BASEMAP/Rupabumi_Indonesia/MapServer/tile/13/4246/6526'],
  ['Esri Topografi', 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/13/4246/6526'],
  ['Esri Citra', 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/13/4246/6526'],
  ['Esri Jalan', 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/13/4246/6526'],
  ['OpenStreetMap', 'https://tile.openstreetmap.org/13/6526/4246.png'],
  ['Google Hibrida', 'https://mt0.google.com/vt/lyrs=y&x=6526&y=4246&z=13'],
  ['Google Peta', 'https://mt0.google.com/vt/lyrs=m&x=6526&y=4246&z=13'],
  ['Google Satelit', 'https://mt0.google.com/vt/lyrs=s&x=6526&y=4246&z=13'],
  ['Esri Ref Overlay', 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Reference_Overlay/MapServer/tile/13/4246/6526'],
  ['Esri Transport', 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/13/4246/6526']
];
let bmOk = 0;
for (const [name, u] of basemapChecks) {
  try {
    const r = await fetch(u);
    const bytes = (await r.arrayBuffer()).byteLength;
    if (r.ok && bytes > 100) { bmOk++; console.log(`[PASS] ${name}: HTTP ${r.status} (${bytes} bytes)`); }
    else console.log(`[WARN] ${name}: HTTP ${r.status} (${bytes} bytes)`);
  } catch (e) { console.log(`[FAIL] ${name}: ${e.message}`); }
}
assert.ok(bmOk >= 10, 'Minimal 10 ubin basemap/referensi harus aktif');

console.log('\n=== 3. EVALUASI MODEL SPASIAL SEMPADAN SUNGAI ===');
const KEL = kelRes.data.features.filter(f => f.geometry).map((f, i) => {
  const p = f.properties;
  const xy = ringsOf(f.geometry).map(poly => poly.map(r => r.map(c => toXY(c[0], c[1]))));
  let bb = [Infinity, Infinity, -Infinity, -Infinity];
  xy.flat(2).forEach(([x, y]) => {
    bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
  });
  const area = xy.reduce((s, poly) => s + ringArea(poly[0]) - poly.slice(1).reduce((h, r) => h + ringArea(r), 0), 0);
  return { i, nama: p.NAMOBJ, kec: p.WADMKC, xy, bb, area, samples: null };
});

const RIV = osmRes.data.filter(e => e.t === 'way' && e.tags.waterway && e.g && e.g.length > 1).map(e => ({
  id: e.id,
  nama: e.tags.name || (e.tags.waterway === 'canal' ? 'Saluran tanpa nama' : 'Sungai tanpa nama'),
  kind: e.tags.waterway,
  xy: e.g.map(p => toXY(p[1], p[0]))
}));

const cell = 200, grid = new Map(), segs = [];
RIV.forEach((r, ri) => {
  for (let i = 1; i < r.xy.length; i++) {
    const a = r.xy[i - 1], b = r.xy[i], si = segs.length;
    segs.push([a[0], a[1], b[0], b[1], ri]);
    for (let gx = Math.floor(Math.min(a[0], b[0]) / cell); gx <= Math.floor(Math.max(a[0], b[0]) / cell); gx++) {
      for (let gy = Math.floor(Math.min(a[1], b[1]) / cell); gy <= Math.floor(Math.max(a[1], b[1]) / cell); gy++) {
        const k = gx + '|' + gy;
        let arr = grid.get(k); if (!arr) grid.set(k, arr = []);
        arr.push(si);
      }
    }
  }
});

const MAXD = 2000;
function nearest(x, y) {
  const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
  let best = Infinity, bi = -1;
  for (let ring = 0; ring * cell <= MAXD + cell; ring++) {
    for (let gx = cx - ring; gx <= cx + ring; gx++) {
      for (let gy = cy - ring; gy <= cy + ring; gy++) {
        if (Math.max(Math.abs(gx - cx), Math.abs(gy - cy)) !== ring) continue;
        const arr = grid.get(gx + '|' + gy); if (!arr) continue;
        for (const si of arr) {
          const s = segs[si], d = segDist(x, y, s);
          if (d < best) { best = d; bi = s[4]; }
        }
      }
    }
    if (best <= ring * cell) break;
  }
  return [best, bi];
}

const tmap = {}; TY.forEach(t => t.a.forEach(a => tmap[a] = t));
const FAC = [];
osmRes.data.forEach(e => {
  if (!e.tags.amenity || e.lat == null) return;
  const ty = tmap[e.tags.amenity]; if (!ty) return;
  const [x, y] = toXY(e.lon, e.lat);
  const kel = KEL.find(k => x >= k.bb[0] && x <= k.bb[2] && y >= k.bb[1] && y <= k.bb[3] && pip(x, y, k.xy));
  if (!kel) return;
  const [d, ri] = nearest(x, y);
  FAC.push({ id: `${e.t}/${e.id}`, nama: e.tags.name || '(tanpa nama)', ty, d, ri, kel });
});

const step = 60;
let totalSamples = 0;
KEL.forEach(k => {
  const out = [];
  for (let x = Math.ceil(k.bb[0] / step) * step; x <= k.bb[2]; x += step) {
    for (let y = Math.ceil(k.bb[1] / step) * step; y <= k.bb[3]; y += step) {
      if (pip(x, y, k.xy)) out.push(nearest(x, y)[0]);
    }
  }
  k.samples = Float32Array.from(out.length ? out : [Infinity]);
  totalSamples += k.samples.length;
});

assert.ok(RIV.length > 100, 'Ruas sungai harus > 100');
assert.ok(FAC.length > 500, 'Fasilitas dalam Kota Bogor harus > 500');
console.log(`Kelurahan: ${KEL.length}, Ruas sungai/kanal: ${RIV.length} (${segs.length} segmen), Fasilitas dalam Kota Bogor: ${FAC.length}, Titik sampel grid 60m: ${totalSamples}`);

console.log('\nSensitivitas Lebar Sempadan:');
for (const buf of [10, 15, 30, 50, 100]) {
  const nIn = FAC.filter(f => f.d <= buf).length;
  let sIn = 0;
  KEL.forEach(k => { for (const d of k.samples) if (d <= buf) sIn++; });
  const areaPct = (sIn / totalSamples) * 100;
  console.log(`  - Sempadan ${String(buf).padStart(3)} m: ${nIn}/${FAC.length} fasilitas (${(nIn / FAC.length * 100).toFixed(1)}%), luas kota ${areaPct.toFixed(1)}%`);
}

const topKel = KEL.map(k => ({
  nama: k.nama,
  kec: k.kec,
  inn: FAC.filter(f => f.kel === k && f.d <= 50).length,
  all: FAC.filter(f => f.kel === k).length
})).sort((a, b) => b.inn - a.inn).slice(0, 5);
console.log('\nTop 5 Kelurahan Terpapar (sempadan 50 m):');
topKel.forEach((k, i) => console.log(`  ${i + 1}. ${k.nama} (${k.kec}): ${k.inn} / ${k.all} fasilitas`));

const byRiv = {};
FAC.filter(f => f.d <= 50 && RIV[f.ri]).forEach(f => {
  const n = RIV[f.ri].nama;
  byRiv[n] = (byRiv[n] || 0) + 1;
});
console.log('\nTop 5 Sungai dengan Fasilitas Terbanyak (<= 50 m):');
Object.entries(byRiv).sort((a, b) => b[1] - a[1]).slice(0, 5).forEach(([n, c], i) => console.log(`  ${i + 1}. ${n}: ${c} fasilitas`));

console.log('\n[SELESAI] Seluruh konektivitas API, basemap, dan model spasial terverifikasi.');
