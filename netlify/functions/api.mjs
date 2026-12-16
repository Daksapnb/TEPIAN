
const BBOX = { s: -6.69, w: 106.73, n: -6.50, e: 106.86 };

const AMENITIES = [
  'school', 'kindergarten', 'college', 'university',
  'hospital', 'clinic', 'doctors',
  'place_of_worship', 'townhall', 'police', 'fire_station'
];

const CACHE_TTL = 12 * 60 * 60 * 1000;
const WX_TTL = 30 * 60 * 1000;

const BIG_URL =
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

const OVERPASS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter'
];

const INARISK = {
  banjir: [
    'https://gis.bnpb.go.id/server/rest/services/inarisk/INDEKS_BAHAYA_BANJIR/ImageServer',
    'https://gis.bnpb.go.id/server/rest/services/inarisk/layer_bahaya_banjir/ImageServer'
  ],
  longsor: [
    'https://gis.bnpb.go.id/server/rest/services/inarisk/INDEKS_BAHAYA_TANAHLONGSOR/ImageServer',
    'https://gis.bnpb.go.id/server/rest/services/inarisk/layer_bahaya_tanah_longsor/ImageServer'
  ]
};

const headers = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store'
};

function response(statusCode, data, extra = {}) {
  return {
    statusCode,
    headers: { ...headers, ...extra },
    body: JSON.stringify(data)
  };
}

async function fetchTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

// =====================================================
// CACHE READER
// GitHub Raw menjadi sumber utama.
// Netlify menjadi sumber cadangan.
// =====================================================

async function readCache(event, filename) {
  const encodedName = encodeURIComponent(filename);

  const cacheUrls = [
    `https://raw.githubusercontent.com/Daksapnb/TEPIAN/main/cache/${encodedName}`,
    `https://tepian.netlify.app/cache/${encodedName}`
  ];

  const origins = [
    process.env.URL,
    process.env.DEPLOY_PRIME_URL
  ];

  try {
    if (event?.rawUrl) {
      origins.push(new URL(event.rawUrl).origin);
    }
  } catch {}

  const requestHeaders = event?.headers || {};

  const host =
    requestHeaders['x-forwarded-host'] ||
    requestHeaders['X-Forwarded-Host'] ||
    requestHeaders.host ||
    requestHeaders.Host;

  const protocol =
    requestHeaders['x-forwarded-proto'] ||
    requestHeaders['X-Forwarded-Proto'] ||
    'https';

  if (host) {
    origins.push(`${protocol}://${host}`);
  }

  for (const origin of [...new Set(origins.filter(Boolean))]) {
    const base = String(origin).replace(/\/+$/, '');
    cacheUrls.push(`${base}/cache/${encodedName}`);
  }

  // Coba seluruh sumber cache secara berurutan.
  for (const cacheUrl of [...new Set(cacheUrls)]) {
    try {
      const res = await fetchTimeout(cacheUrl, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Cache-Control': 'no-cache'
        },
        cache: 'no-store'
      }, 15000);

      if (!res.ok) {
        console.warn(
          `Cache tidak tersedia (${res.status}): ${cacheUrl}`
        );
        continue;
      }

      const parsed = await res.json();

      if (!parsed || typeof parsed !== 'object') {
        console.warn(`Format cache tidak valid: ${cacheUrl}`);
        continue;
      }

      // Format asli: { savedAt, meta, data }
      const hasEnvelope =
        Object.prototype.hasOwnProperty.call(parsed, 'data');

      const data = hasEnvelope ? parsed.data : parsed;

      const meta = hasEnvelope && parsed.meta
        ? parsed.meta
        : {};

      const savedAt = hasEnvelope
        ? Number(parsed.savedAt) || 0
        : 0;

      // Validasi data OSM.
      if (
        filename === 'osm.json' &&
        !Array.isArray(data)
      ) {
        console.warn(`Data OSM bukan array: ${cacheUrl}`);
        continue;
      }

      // Validasi data kelurahan.
      if (
        filename === 'kelurahan.json' &&
        !Array.isArray(data?.features) &&
        !Array.isArray(data)
      ) {
        console.warn(`Data kelurahan tidak valid: ${cacheUrl}`);
        continue;
      }

      // Validasi data BMKG.
      if (
        filename.startsWith('bmkg_') &&
        (
          data === null ||
          Array.isArray(data) ||
          typeof data !== 'object'
        )
      ) {
        console.warn(`Data BMKG tidak valid: ${cacheUrl}`);
        continue;
      }

      console.log(`Cache berhasil dibaca: ${filename}`);

      return { data, meta, savedAt };

    } catch (error) {
      console.warn(
        `Gagal membaca cache ${filename}: ${error.message}`
      );
    }
  }

  console.error(`Semua sumber cache gagal untuk ${filename}`);

  return null;
}

function isFresh(cache, ttl) {
  return !!cache &&
    cache.savedAt > 0 &&
    Date.now() - cache.savedAt < ttl;
}

// =====================================================
// OPENSTREETMAP
// =====================================================

function slimElements(elements) {
  return elements.map(e => ({
    t: e.type,
    id: e.id,
    tags: e.tags || {},
    lat: e.lat ?? e.center?.lat ?? null,
    lon: e.lon ?? e.center?.lon ?? null,
    g: e.geometry
      ? e.geometry.map(p => [
          +p.lat.toFixed(6),
          +p.lon.toFixed(6)
        ])
      : null
  }));
}

async function queryOverpass(query) {
  const attempts = OVERPASS.map(async endpoint => {
    const res = await fetchTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Accept': 'application/json',
        'User-Agent': 'SempadanSungaiBogorWebGIS/1.0'
      },
      body: 'data=' + encodeURIComponent(query)
    }, 8000);

    if (!res.ok) {
      throw new Error(`Overpass HTTP ${res.status}`);
    }

    const data = await res.json();

    if (!Array.isArray(data.elements)) {
      throw new Error('Data Overpass tidak valid');
    }

    return { elements: data.elements, endpoint };
  });

  return Promise.any(attempts);
}

// =====================================================
// BIG: BATAS ADMINISTRASI KELURAHAN
// =====================================================

async function getKelurahan(event, refresh) {
  const cached = await readCache(event, 'kelurahan.json');

  // Gunakan cache jika tersedia dan belum diminta refresh.
  if (!refresh && cached) {
    return response(200, {
      ok: true,
      source: 'static-cache',
      meta: cached.meta,
      warning: null,
      data: cached.data
    });
  }

  try {
    const res = await fetchTimeout(BIG_URL, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'SempadanSungaiBogor/1.0'
      }
    }, 8000);

    if (!res.ok) {
      throw new Error(`BIG HTTP ${res.status}`);
    }

    const data = await res.json();

    if (!data.features?.length) {
      throw new Error('Data BIG kosong');
    }

    return response(200, {
      ok: true,
      source: 'live',
      meta: {
        upstream: 'BIG',
        count: data.features.length
      },
      warning: null,
      data
    });

  } catch (error) {
    if (cached) {
      return response(200, {
        ok: true,
        source: 'stale-cache',
        meta: cached.meta,
        warning: error.message,
        data: cached.data
      });
    }

    throw error;
  }
}

// =====================================================
// OPENSTREETMAP: SUNGAI DAN FASILITAS UMUM
// =====================================================

async function getOSM(event, refresh) {
  const cached = await readCache(event, 'osm.json');

  // Cache menjadi sumber utama.
  // Overpass hanya digunakan ketika diminta refresh.
  if (cached && !refresh) {
    return response(200, {
      ok: true,
      source: 'static-cache',
      meta: cached.meta,
      warning: null,
      data: cached.data
    });
  }

  const b = `${BBOX.s},${BBOX.w},${BBOX.n},${BBOX.e}`;
  const am = AMENITIES.join('|');

  const qRiver =
    `[out:json][timeout:60];way["waterway"~"^(river|canal)$"](${b});out geom;`;

  const qFacility =
    `[out:json][timeout:60];nwr["amenity"~"^(${am})$"](${b});out center tags;`;

  try {
    const [riverResult, facilityResult] = await Promise.all([
      queryOverpass(qRiver),
      queryOverpass(qFacility)
    ]);

    const unique = new Map();

    for (const el of [
      ...riverResult.elements,
      ...facilityResult.elements
    ]) {
      unique.set(`${el.type}/${el.id}`, el);
    }

    const data = slimElements([...unique.values()]);

    return response(200, {
      ok: true,
      source: 'live',
      meta: {
        total: data.length,
        riversEndpoint: riverResult.endpoint,
        facilitiesEndpoint: facilityResult.endpoint
      },
      warning: null,
      data
    });

  } catch (error) {
    // Jika Overpass gagal, tetap gunakan cache.
    if (cached) {
      return response(200, {
        ok: true,
        source: 'stale-cache',
        meta: cached.meta,
        warning: error.message,
        data: cached.data
      });
    }

    return response(502, {
      ok: false,
      error: `Data OSM tidak tersedia. Cache gagal dibaca dan Overpass gagal: ${error.message}`,
      cacheAvailable: false
    });
  }
}

// =====================================================
// BMKG: PRAKIRAAN CUACA
// =====================================================

async function getBMKG(event, url) {
  const adm4 = (url.searchParams.get('adm4') || '')
    .replace(/[^0-9.]/g, '');

  if (!adm4) {
    return response(400, {
      ok: false,
      error: 'Parameter adm4 wajib diisi'
    });
  }

  const filename = `bmkg_${adm4}.json`;
  const cached = await readCache(event, filename);

  if (isFresh(cached, WX_TTL)) {
    return response(200, cached.data, {
      'X-Data-Source': 'static-cache'
    });
  }

  try {
    const api =
      `https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${encodeURIComponent(adm4)}`;

    const res = await fetchTimeout(api, {
      headers: {
        'User-Agent': 'SempadanSungaiBogorWebGIS/1.0'
      }
    }, 8000);

    if (!res.ok) {
      throw new Error(`BMKG HTTP ${res.status}`);
    }

    const data = await res.json();

    return response(200, data, {
      'X-Data-Source': 'live'
    });

  } catch (error) {
    if (cached) {
      return response(200, cached.data, {
        'X-Data-Source': 'stale-cache'
      });
    }

    throw error;
  }
}

// =====================================================
// PROXY BNPB INARISK
// =====================================================

async function getInarisk(url) {
  const match = url.pathname.match(
    /^\/api\/inarisk\/(banjir|longsor)(\/.*)?$/
  );

  if (!match) {
    return response(404, {
      error: 'Layer inaRISK tidak dikenal'
    });
  }

  const kind = match[1];
  const subpath = match[2] || '';

  let lastError;

  for (const base of INARISK[kind]) {
    try {
      const target = `${base}${subpath}${url.search}`;

      const res = await fetchTimeout(target, {
        headers: {
          'User-Agent': 'SempadanSungaiBogorWebGIS/1.0'
        }
      }, 8000);

      if (!res.ok) {
        throw new Error(`inaRISK HTTP ${res.status}`);
      }

      const buffer = Buffer.from(await res.arrayBuffer());

      return {
        statusCode: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Content-Type':
            res.headers.get('content-type') ||
            'application/octet-stream'
        },
        isBase64Encoded: true,
        body: buffer.toString('base64')
      };

    } catch (error) {
      lastError = error;
    }
  }

  return response(502, {
    error: lastError?.message || 'inaRISK gagal diakses'
  });
}

// =====================================================
// NETLIFY FUNCTION ENTRY POINT
// =====================================================

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      },
      body: ''
    };
  }

  try {
    const original = new URL(event.rawUrl);

    const rawPath = event.path || original.pathname;

    const path = rawPath.replace(
      /^\/\.netlify\/functions\/api/,
      '/api'
    );

    const url = new URL(path, original.origin);
    url.search = original.search;

    const refresh = url.searchParams.get('refresh') === '1';

    if (url.pathname === '/api/health') {
      return response(200, {
        ok: true,
        service: 'tepian-netlify-api'
      });
    }

    if (url.pathname === '/api/kelurahan') {
      return await getKelurahan(event, refresh);
    }

    if (url.pathname === '/api/osm') {
      return await getOSM(event, refresh);
    }

    if (url.pathname === '/api/bmkg') {
      return await getBMKG(event, url);
    }

    if (url.pathname.startsWith('/api/inarisk/')) {
      return await getInarisk(url);
    }

    if (url.pathname === '/api/cache/clear') {
      return response(200, {
        ok: true,
        message: 'Cache statis repository tidak dihapus.'
      });
    }

    return response(404, {
      ok: false,
      error: 'Endpoint tidak ditemukan',
      path: url.pathname
    });

  } catch (error) {
    console.error('Netlify API error:', error);

    return response(502, {
      ok: false,
      error: error.message || 'Kesalahan server'
    });
  }
};
