// Builds the local Danish address database from OpenStreetMap (Geofabrik Denmark).
// OSM Denmark contains the official DAR addresses (imported + maintained) with
// street, house number, postcode, city and coordinates — free and updated daily.
//
// Usage:  npm run sync:addresses
// Output: data/addresses.sqlite  (used by /api/addresses as the primary source)
//
// Schedule twice a week on the server, e.g. cron:
//   0 3 * * 2,5  cd /path/to/app && npm run sync:addresses >> /var/log/addresses-sync.log 2>&1

import { createWriteStream, createReadStream, mkdirSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { get } from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import OSMPBF from 'osm-pbf-parser';

const OUT_DIR = path.join(process.cwd(), 'data');
const OUT_DB = path.join(OUT_DIR, 'addresses.sqlite');
const OUT_DB_TMP = `${OUT_DB}.tmp`;
const PBF_URL = 'https://download.geofabrik.de/europe/denmark-latest.osm.pbf';
const PBF_FILE = path.join(OUT_DIR, 'denmark-latest.osm.pbf');

function tagValue(tags, key) {
  if (!tags) return null;
  if (Array.isArray(tags)) {
    const found = tags.find((t) => t.key === key);
    return found ? found.value : null;
  }
  return tags[key] ?? null;
}

function downloadFile(url) {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'User-Agent': '944trafik-sync/1.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        const target = new URL(res.headers.location || '', url).href;
        resolve(downloadFile(target));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let received = 0;
      const file = createWriteStream(PBF_FILE);
      res.on('data', (chunk) => {
        received += chunk.length;
        file.write(chunk);
        if (total > 0 && received % (50 * 1024 * 1024) < chunk.length) {
          console.log(`[SYNC] downloaded ${(received / 1024 / 1024).toFixed(0)} / ${(total / 1024 / 1024).toFixed(0)} MB`);
        }
      });
      res.on('end', () => {
        file.end(() => resolve(received));
      });
      res.on('error', (err) => {
        file.destroy();
        reject(err);
      });
      file.on('error', reject);
    }).on('error', reject);
  });
}

async function downloadPbf() {
  try {
    const stat = await import('node:fs').then((m) => m.statSync(PBF_FILE));
    if (stat.size > 10 * 1024 * 1024) {
      console.log(`[SYNC] using existing extract (${(stat.size / 1024 / 1024).toFixed(0)} MB)`);
      return;
    }
  } catch {
    // file missing -> download below
  }
  console.log('[SYNC] downloading Geofabrik Denmark extract...');
  const received = await downloadFile(PBF_URL);
  console.log(`[SYNC] downloaded ${(received / 1024 / 1024).toFixed(0)} MB`);
}

function readPbf(handler) {
  return new Promise((resolve, reject) => {
    const parser = new OSMPBF();
    parser.on('data', (items) => {
      try {
        handler(items);
      } catch (err) {
        reject(err);
      }
    });
    parser.on('end', resolve);
    parser.on('error', reject);
    createReadStream(PBF_FILE).pipe(parser);
  });
}

function addressTags(tags) {
  const street = tagValue(tags, 'addr:street');
  const housenumber = tagValue(tags, 'addr:housenumber');
  const housename = tagValue(tags, 'addr:housename');
  if (!street && !housename) return null;
  if (!housenumber && !housename) return null;
  return {
    vejnavn: street || housename,
    husnr: housenumber || housename,
    supplerendebynavn: tagValue(tags, 'addr:place') || tagValue(tags, 'addr:suburb'),
    postnr: tagValue(tags, 'addr:postcode'),
    postnrnavn: tagValue(tags, 'addr:city') || tagValue(tags, 'addr:town') || tagValue(tags, 'addr:municipality')
  };
}

// POI categories relevant for a taxi service (key -> Danish label), in priority order.
const POI_CATEGORIES = [
  ['aeroway', 'aerodrome', 'Lufthavn'],
  ['aeroway', 'terminal', 'Lufthavn'],
  ['railway', 'station', 'Togstation'],
  ['railway', 'halt', 'Togstation'],
  ['railway', 'tram_stop', 'Stop'],
  ['amenity', 'bus_station', 'Busstation'],
  ['amenity', 'ferry_terminal', 'Færgeterminal'],
  ['amenity', 'hospital', 'Hospital'],
  ['amenity', 'clinic', 'Klinik'],
  ['tourism', 'hotel', 'Hotel'],
  ['tourism', 'motel', 'Hotel'],
  ['tourism', 'hostel', 'Hotel'],
  ['tourism', 'guest_house', 'Hotel'],
  ['shop', 'mall', 'Indkøbscenter'],
  ['shop', 'department_store', 'Stormagasin'],
  ['shop', 'supermarket', 'Supermarked'],
  ['amenity', 'university', 'Universitet'],
  ['amenity', 'college', 'Uddannelse'],
  ['amenity', 'school', 'Skole'],
  ['amenity', 'kindergarten', 'Skole'],
  ['tourism', 'attraction', 'Seværdighed'],
  ['tourism', 'museum', 'Museum'],
  ['tourism', 'zoo', 'Zoologisk have'],
  ['tourism', 'theme_park', 'Forlystelsespark'],
  ['tourism', 'aquarium', 'Akvarium'],
  ['amenity', 'cinema', 'Biograf'],
  ['amenity', 'theatre', 'Teater'],
  ['amenity', 'restaurant', 'Restaurant'],
  ['amenity', 'cafe', 'Café'],
  ['amenity', 'fast_food', 'Restaurant'],
  ['amenity', 'pub', 'Bar'],
  ['amenity', 'bar', 'Bar'],
  ['amenity', 'nightclub', 'Natklub'],
  ['amenity', 'casino', 'Kasino'],
  ['leisure', 'stadium', 'Stadion'],
  ['leisure', 'sports_centre', 'Sportscenter'],
  ['leisure', 'park', 'Park'],
  ['leisure', 'water_park', 'Badepark'],
  ['leisure', 'bowling_alley', 'Bowling'],
  ['historic', 'castle', 'Slot'],
  ['historic', 'monument', 'Monument'],
  ['historic', 'memorial', 'Mindesmærke'],
  ['amenity', 'pharmacy', 'Apotek'],
  ['amenity', 'bank', 'Bank'],
  ['amenity', 'post_office', 'Posthus'],
  ['amenity', 'library', 'Bibliotek'],
  ['amenity', 'townhall', 'Rådhus'],
  ['amenity', 'police', 'Politi'],
  ['amenity', 'place_of_worship', 'Kirke'],
  ['amenity', 'fuel', 'Tankstation'],
  ['natural', 'beach', 'Strand']
];

const PLACE_CATEGORIES = {
  city: 'By',
  town: 'By',
  village: 'Landsby',
  suburb: 'Byområde',
  neighbourhood: 'Kvarter',
  quarter: 'Kvarter',
  hamlet: 'Landsby',
  isolated_dwelling: 'Sted',
  farm: 'Gård',
  locality: 'Sted'
};

// Extracts a POI (or named place) from tags — name + category + address parts.
function poiInfo(tags) {
  const name = tagValue(tags, 'name') || tagValue(tags, 'name:da') || tagValue(tags, 'name:en');
  if (!name) return null;

  const place = tagValue(tags, 'place');
  if (place && PLACE_CATEGORIES[place]) {
    return {
      navn: name,
      kategori: PLACE_CATEGORIES[place],
      adresse: '',
      postnr: tagValue(tags, 'postal_code') || null,
      postnrnavn: null
    };
  }

  for (const [key, value, label] of POI_CATEGORIES) {
    if (tagValue(tags, key) === value) {
      const adresse = [tagValue(tags, 'addr:street'), tagValue(tags, 'addr:housenumber')].filter(Boolean).join(' ');
      return {
        navn: name,
        kategori: label,
        adresse: adresse || '',
        postnr: tagValue(tags, 'addr:postcode') || null,
        postnrnavn: tagValue(tags, 'addr:city') || tagValue(tags, 'addr:town') || null
      };
    }
  }
  return null;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });

  await downloadPbf();

  // ---- Pass 1: collect address ways/nodes AND POIs/named places ----
  console.log('[SYNC] pass 1: scanning ways/nodes with address + POI tags...');
  const addressWays = [];
  const directAddressNodes = [];
  const poiNodes = [];
  const poiWays = [];
  const neededNodeIds = new Set();

  await readPbf((items) => {
    for (const item of items) {
      if (item.type === 'node') {
        const addr = addressTags(item.tags);
        if (addr && item.lat !== undefined && item.lon !== undefined) {
          directAddressNodes.push({ lat: Number(item.lat), lon: Number(item.lon), addr });
        }
        const poi = poiInfo(item.tags);
        if (poi && item.lat !== undefined && item.lon !== undefined) {
          poiNodes.push({ lat: Number(item.lat), lon: Number(item.lon), poi });
        }
      } else if (item.type === 'way') {
        const addr = addressTags(item.tags);
        if (addr && Array.isArray(item.refs) && item.refs.length > 0) {
          addressWays.push({ refs: item.refs.map((r) => BigInt(r).toString()), addr });
          for (const r of item.refs) neededNodeIds.add(BigInt(r).toString());
        }
        const poi = poiInfo(item.tags);
        if (poi && Array.isArray(item.refs) && item.refs.length > 0) {
          poiWays.push({ refs: item.refs.map((r) => BigInt(r).toString()), poi });
          for (const r of item.refs) neededNodeIds.add(BigInt(r).toString());
        }
      }
    }
  });

  console.log(`[SYNC] pass 1 done: ${addressWays.length} address ways, ${directAddressNodes.length} address nodes, ${poiNodes.length} POI nodes, ${poiWays.length} POI ways, ${neededNodeIds.size} node ids to resolve`);

  // ---- Pass 2: collect coordinates for needed nodes ----
  console.log('[SYNC] pass 2: resolving node coordinates...');
  const nodeCoords = new Map();
  await readPbf((items) => {
    for (const item of items) {
      if (item.type !== 'node') continue;
      const id = BigInt(item.id).toString();
      if (neededNodeIds.has(id)) {
        nodeCoords.set(id, [Number(item.lat), Number(item.lon)]);
      }
    }
  });
  console.log(`[SYNC] pass 2 done: resolved ${nodeCoords.size} coordinates`);

  // ---- Build SQLite ----
  console.log('[SYNC] building SQLite...');
  if (existsSync(OUT_DB_TMP)) unlinkSync(OUT_DB_TMP);
  const db = new DatabaseSync(OUT_DB_TMP);
  db.exec(`
    CREATE TABLE adresser (
      id INTEGER PRIMARY KEY,
      vejnavn TEXT,
      husnr TEXT,
      supplerendebynavn TEXT,
      postnr TEXT,
      postnrnavn TEXT,
      lat REAL,
      lon REAL
    );
    CREATE TABLE poi (
      id INTEGER PRIMARY KEY,
      navn TEXT,
      kategori TEXT,
      adresse TEXT,
      postnr TEXT,
      postnrnavn TEXT,
      lat REAL,
      lon REAL
    );
  `);
  const insert = db.prepare(
    'INSERT INTO adresser (vejnavn, husnr, supplerendebynavn, postnr, postnrnavn, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insertPoi = db.prepare(
    'INSERT INTO poi (navn, kategori, adresse, postnr, postnrnavn, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );

  let count = 0;
  let batch = 0;
  db.exec('BEGIN');

  const insertAddr = (addr, lat, lon) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    insert.run(addr.vejnavn, addr.husnr, addr.supplerendebynavn || null, addr.postnr || null, addr.postnrnavn || null, lat, lon);
    count++;
    batch++;
    if (batch >= 50000) {
      db.exec('COMMIT');
      db.exec('BEGIN');
      batch = 0;
      console.log(`[SYNC] inserted ${count} addresses...`);
    }
  };

  for (const n of directAddressNodes) {
    insertAddr(n.addr, n.lat, n.lon);
  }

  let resolvedWays = 0;
  let unresolvedWays = 0;
  for (const way of addressWays) {
    let sumLat = 0;
    let sumLon = 0;
    let found = 0;
    for (const ref of way.refs) {
      const c = nodeCoords.get(ref);
      if (c) {
        sumLat += c[0];
        sumLon += c[1];
        found++;
      }
    }
    if (found === 0) {
      unresolvedWays++;
      continue;
    }
    resolvedWays++;
    insertAddr(way.addr, sumLat / found, sumLon / found);
  }
  db.exec('COMMIT');

  console.log(`[SYNC] inserted total addresses: ${count} (ways resolved: ${resolvedWays}, unresolved: ${unresolvedWays})`);

  // ---- Insert POIs and named places ----
  console.log('[SYNC] inserting POIs...');
  db.exec('BEGIN');
  let poiCount = 0;
  batch = 0;

  const insertPoiEntry = (poi, lat, lon) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    insertPoi.run(poi.navn, poi.kategori, poi.adresse || null, poi.postnr || null, poi.postnrnavn || null, lat, lon);
    poiCount++;
    batch++;
    if (batch >= 50000) {
      db.exec('COMMIT');
      db.exec('BEGIN');
      batch = 0;
      console.log(`[SYNC] inserted ${poiCount} POIs...`);
    }
  };

  for (const n of poiNodes) {
    insertPoiEntry(n.poi, n.lat, n.lon);
  }

  let poiWaysResolved = 0;
  let poiWaysUnresolved = 0;
  for (const way of poiWays) {
    let sumLat = 0;
    let sumLon = 0;
    let found = 0;
    for (const ref of way.refs) {
      const c = nodeCoords.get(ref);
      if (c) {
        sumLat += c[0];
        sumLon += c[1];
        found++;
      }
    }
    if (found === 0) {
      poiWaysUnresolved++;
      continue;
    }
    poiWaysResolved++;
    insertPoiEntry(way.poi, sumLat / found, sumLon / found);
  }
  db.exec('COMMIT');

  console.log(`[SYNC] inserted total POIs: ${poiCount} (ways resolved: ${poiWaysResolved}, unresolved: ${poiWaysUnresolved})`);

  // ---- Enrich POIs missing postcode/city with the nearest known address ----
  console.log('[SYNC] enriching POIs with nearest postcode/city...');
  db.exec('CREATE INDEX IF NOT EXISTS idx_adr_latlon ON adresser(lat, lon);');

  const missing = db.prepare('SELECT id, lat, lon FROM poi WHERE postnr IS NULL OR postnrnavn IS NULL').all();
  console.log(`[SYNC] ${missing.length} POIs need enrichment`);

  const nearestStmt = db.prepare(`
    SELECT postnr, postnrnavn, lat, lon
    FROM adresser
    WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
    LIMIT 800
  `);
  const updateStmt = db.prepare('UPDATE poi SET postnr = ?, postnrnavn = ? WHERE id = ?');

  db.exec('BEGIN');
  let enriched = 0;
  for (const poi of missing) {
    const dLat = 0.02;
    const dLon = 0.025;
    const candidates = nearestStmt.all(poi.lat - dLat, poi.lat + dLat, poi.lon - dLon, poi.lon + dLon);
    let best = null;
    let bestDist = Infinity;
    for (const c of candidates) {
      if (!c.postnr || !c.postnrnavn) continue;
      const dist = (c.lat - poi.lat) ** 2 + (c.lon - poi.lon) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    }
    if (best && bestDist < 0.0004) {
      updateStmt.run(best.postnr, best.postnrnavn, poi.id);
      enriched++;
    }
  }
  db.exec('COMMIT');
  console.log(`[SYNC] enriched ${enriched} POIs`);

  console.log('[SYNC] building full-text indexes (FTS5)...');

  db.exec(`
    CREATE VIRTUAL TABLE fts USING fts5(
      vejnavn, husnr, postnr, postnrnavn, supplerendebynavn,
      content='adresser',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  db.exec(`
    INSERT INTO fts(rowid, vejnavn, husnr, postnr, postnrnavn, supplerendebynavn)
    SELECT id, vejnavn, husnr, postnr, postnrnavn, supplerendebynavn FROM adresser;
  `);

  db.exec(`
    CREATE VIRTUAL TABLE poi_fts USING fts5(
      navn, adresse, postnr, postnrnavn,
      content='poi',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);
  db.exec(`
    INSERT INTO poi_fts(rowid, navn, adresse, postnr, postnrnavn)
    SELECT id, navn, adresse, postnr, postnrnavn FROM poi;
  `);

  const verify = db.prepare('SELECT COUNT(*) AS c FROM adresser').get();
  const verifyPoi = db.prepare('SELECT COUNT(*) AS c FROM poi').get();
  console.log('[SYNC] verify addresses:', verify.c, '| POIs:', verifyPoi.c);
  db.close();

  if (existsSync(OUT_DB)) unlinkSync(OUT_DB);
  renameSync(OUT_DB_TMP, OUT_DB);
  console.log(`[SYNC] done -> ${OUT_DB}`);
}

main().catch((err) => {
  console.error('[SYNC] failed:', err);
  process.exit(1);
});
