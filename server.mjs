import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8765);
const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_TTL_MS = 12 * 3600 * 1000;
const WX_TTL_MS = 30 * 60 * 1000;

fs.mkdirSync(CACHE_DIR, { recursive: true });

const BBOX = { s: -6.69, w: 106.73, n: -6.50, e: 106.86 };
const AMENITIES = [
  'school', 'kindergarten', 'college', 'university',
  'hospital', 'clinic', 'doctors',
  'place_of_worship', 'townhall', 'police', 'fire_station'
];

const BIG_KEL_URL =
  'https://geoservices.big.go.id/rbi/rest/services/BATASWILAYAH/Administrasi_AR_KelDesa_10K/MapServer/0/query?' +
  new URLSearchParams({
    where: "WADMKK='Kota Bogor'",
    outFields: 'NAMOBJ,WADMKC,WADMKK,KDEPUM,KDEBPS,LUASWH',
    returnGeometry: 'true',
    returnZ: 'false',
    returnM: 'false',
    maxAllowableOffset: '0.00005',
    outSR: '4326',
    geometryPrecision: '5',
    f: 'geojson'
  });

const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];

const INARISK_SERVICES = {
  banjir: [
    'https://gis.bnpb.go.id/server/rest/services/inarisk/INDEKS_BAHAYA_BANJIR/ImageServer',
    'https://gis.bnpb.go.id/server/rest/services/inarisk/layer_bahaya_banjir/ImageServer'
  ],
  longsor: [
    'https://gis.bnpb.go.id/server/rest/services/inarisk/INDEKS_BAHAYA_TANAHLONGSOR/ImageServer',
    'https://gis.bnpb.go.id/server/rest/services/inarisk/layer_bahaya_tanah_longsor/ImageServer'
  ]
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function readDiskCache(name, maxAgeMs) {
  const file = path.join(CACHE_DIR, name);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    const fresh = Date.now() - parsed.savedAt < maxAgeMs;
    return { data: parsed.data, meta: parsed.meta || {}, fresh };
  } catch {
    return null;
  }
}

function writeDiskCache(name, data, meta = {}) {
  const file = path.join(CACHE_DIR, name);
  fs.writeFileSync(file, JSON.stringify({ savedAt: Date.now(), meta, data }));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchKelurahan(forceRefresh = false) {
  const cached = !forceRefresh ? readDiskCache('kelurahan.json', CACHE_TTL_MS) : null;
  if (cached?.fresh) return { ...cached, source: 'cache' };

  try {
    const res = await fetchWithTimeout(BIG_KEL_URL, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'SempadanSungaiBogor/1.0' }
    }, 30000);
    if (!res.ok) throw new Error(`BIG HTTP ${res.status}`);
    const fc = await res.json();
    if (!fc?.features?.length) throw new Error('BIG mengembalikan 0 fitur');
    const meta = { upstream: BIG_KEL_URL.split('?')[0], count: fc.features.length };
    writeDiskCache('kelurahan.json', fc, meta);
    return { data: fc, meta, source: 'live' };
  } catch (err) {
    const stale = readDiskCache('kelurahan.json', Infinity);
    if (stale) return { ...stale, source: 'stale-cache', warning: err.message };
    throw err;
  }
}

async function querySingleOverpass(query, label) {
  let lastErr = null;
  for (const ep of OVERPASS_ENDPOINTS) {
    const host = new URL(ep).host;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchWithTimeout(ep, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': 'SempadanSungaiBogorWebGIS/1.0',
            'Accept': 'application/json'
          },
          body: 'data=' + encodeURIComponent(query)
        }, 25000);
        const text = await res.text();
        if (!res.ok) throw new Error(`${host} HTTP ${res.status}`);
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          const msgMatch = text.match(/<strong[^>]*>Error<\/strong>\s*:?\s*([^<]+)/i);
          throw new Error(`${host} non-JSON (${msgMatch ? msgMatch[1].trim() : 'HTML/XML'})`);
        }
        if (!Array.isArray(json.elements)) throw new Error(`${host} tanpa elements`);
        return { elements: json.elements, endpoint: ep };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise(r => setTimeout(r, 900));
      }
    }
  }
  throw new Error(`${label} gagal: ${lastErr?.message || 'semua server Overpass gagal'}`);
}

function slimElements(elements) {
  return elements.map(e => ({
    t: e.type,
    id: e.id,
    tags: e.tags || {},
    lat: e.lat ?? e.center?.lat ?? null,
    lon: e.lon ?? e.center?.lon ?? null,
    g: e.geometry ? e.geometry.map(p => [+p.lat.toFixed(6), +p.lon.toFixed(6)]) : null
  }));
}

async function fetchOSM(forceRefresh = false) {
  const cached = !forceRefresh ? readDiskCache('osm.json', CACHE_TTL_MS) : null;
  if (cached?.fresh) return { ...cached, source: 'cache' };

  const b = `${BBOX.s},${BBOX.w},${BBOX.n},${BBOX.e}`;
  const am = AMENITIES.join('|');
  const qRiv = `[out:json][timeout:60];way["waterway"~"^(river|canal)$"](${b});out geom;`;
  const qFac = `[out:json][timeout:60];nwr["amenity"~"^(${am})$"](${b});out center tags;`;

  try {
    const rivRes = await querySingleOverpass(qRiv, 'Sungai OSM');
    await new Promise(r => setTimeout(r, 600));
    const facRes = await querySingleOverpass(qFac, 'Fasilitas OSM');

    const dedup = new Map();
    for (const el of [...rivRes.elements, ...facRes.elements]) {
      dedup.set(`${el.type}/${el.id}`, el);
    }
    const slim = slimElements([...dedup.values()]);
    const meta = {
      upstream: facRes.endpoint,
      riversEndpoint: rivRes.endpoint,
      facilitiesEndpoint: facRes.endpoint,
      total: slim.length
    };
    writeDiskCache('osm.json', slim, meta);
    return { data: slim, meta, source: 'live' };
  } catch (err) {
    const stale = readDiskCache('osm.json', Infinity);
    if (stale) return { ...stale, source: 'stale-cache', warning: err.message };
    throw err;
  }
}

async function fetchBMKG(adm4) {
  const safeCode = adm4.replace(/[^0-9.]/g, '');
  const cacheName = `bmkg_${safeCode}.json`;
  const cached = readDiskCache(cacheName, WX_TTL_MS);
  if (cached?.fresh) return { data: cached.data, source: 'cache' };

  const url = `https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${encodeURIComponent(safeCode)}`;
  try {
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'SempadanSungaiBogorWebGIS/1.0' }
    }, 15000);
    if (!res.ok) throw new Error(`BMKG HTTP ${res.status}`);
    const data = await res.json();
    writeDiskCache(cacheName, data, { adm4: safeCode });
    return { data, source: 'live' };
  } catch (err) {
    const stale = readDiskCache(cacheName, Infinity);
    if (stale) return { data: stale.data, source: 'stale-cache', warning: err.message };
    throw err;
  }
}

async function proxyInarisk(reqUrl, res) {
  const m = reqUrl.pathname.match(/^\/api\/inarisk\/(banjir|longsor)(\/.*)?$/);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Layer inaRISK tidak dikenal' }));
    return;
  }
  const kind = m[1];
  const subPath = m[2] || '';
  const candidates = INARISK_SERVICES[kind];
  let lastErr = null;

  for (const base of candidates) {
    try {
      const target = `${base}${subPath}${reqUrl.search || ''}`;
      const up = await fetchWithTimeout(target, {
        headers: { 'User-Agent': 'SempadanSungaiBogorWebGIS/1.0' }
      }, 20000);
      if (!up.ok) throw new Error(`HTTP ${up.status}`);
      const buf = Buffer.from(await up.arrayBuffer());
      const ct = up.headers.get('content-type') || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': ct,
        'Access-Control-Allow-Origin': '*',
        'X-Upstream': base
      });
      res.end(buf);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  res.writeHead(502, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: lastErr?.message || 'inaRISK gagal' }));
}

function sendJSON(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  try {
    if (reqUrl.pathname === '/api/kelurahan') {
      const force = reqUrl.searchParams.get('refresh') === '1';
      const out = await fetchKelurahan(force);
      sendJSON(res, 200, { ok: true, source: out.source, meta: out.meta, warning: out.warning || null, data: out.data });
      return;
    }

    if (reqUrl.pathname === '/api/osm') {
      const force = reqUrl.searchParams.get('refresh') === '1';
      const out = await fetchOSM(force);
      sendJSON(res, 200, { ok: true, source: out.source, meta: out.meta, warning: out.warning || null, data: out.data });
      return;
    }

    if (reqUrl.pathname === '/api/bmkg') {
      const adm4 = reqUrl.searchParams.get('adm4') || '';
      if (!adm4) { sendJSON(res, 400, { ok: false, error: 'Parameter adm4 wajib diisi' }); return; }
      const out = await fetchBMKG(adm4);
      sendJSON(res, 200, out.data, { 'X-Data-Source': out.source });
      return;
    }

    if (reqUrl.pathname.startsWith('/api/inarisk/')) {
      await proxyInarisk(reqUrl, res);
      return;
    }

    if (reqUrl.pathname === '/api/cache/clear') {
      for (const f of fs.readdirSync(CACHE_DIR)) {
        if (f.endsWith('.json')) fs.unlinkSync(path.join(CACHE_DIR, f));
      }
      sendJSON(res, 200, { ok: true });
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      sendJSON(res, 200, { ok: true, service: 'sempadan-bogor-api', port: PORT });
      return;
    }

    const isAppRoute = reqUrl.pathname === '/' || reqUrl.pathname === '/peta' || reqUrl.pathname === '/beranda';
    const relPath = isAppRoute ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(__dirname, relPath);
    if (!filePath.startsWith(__dirname) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    sendJSON(res, 502, { ok: false, error: err?.message || 'Kesalahan server' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Server WebGIS Sempadan Kota Bogor aktif di http://127.0.0.1:${PORT}`);
});
