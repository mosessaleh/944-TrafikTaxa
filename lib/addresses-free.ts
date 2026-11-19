// Address resolution chain (free sources first, paid Google last):
//   1. Local SQLite file with all Danish addresses from OpenStreetMap/Geofabrik
//      (built by scripts/sync-addresses.mjs — includes the official DAR addresses)
//   2. Photon (OpenStreetMap) for landmarks/POIs
//   3. Google Places — paid, last resort only

export type AddressSuggestion = {
  id: string;
  text: string;
  postcode: string | null;
  city: string | null;
  lat: number | null;
  lon: number | null;
};

function localDbPath(): string {
  return process.env.ADDRESSES_DB_PATH || `${process.cwd()}/data/addresses.sqlite`;
}

function escapeFtsToken(t: string): string {
  return t.replace(/"/g, '""');
}

function buildText(parts: (string | null | undefined)[]): string {
  return parts.filter(Boolean).join(', ');
}

// ---------------------------------------------------------------------------
// Layer 1: local SQLite file (node:sqlite built-in)
// Searches BOTH tables: addresses (adresser) and POIs/named places (poi).
// Ordering: queries containing a house number/postcode prefer addresses first,
// otherwise POIs (landmarks, cities, villages) come first.
// ---------------------------------------------------------------------------
export async function searchLocal(q: string, limit: number): Promise<AddressSuggestion[] | null> {
  try {
    const fs = await import('node:fs');
    const dbPath = localDbPath();
    if (!fs.existsSync(dbPath)) return null;

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const tokens = q.trim().split(/\s+/).filter((t) => t.length >= 2).map(escapeFtsToken);
      if (tokens.length === 0) return [];

      const runFts = (table: 'fts' | 'poi_fts', match: string, cap: number): AddressSuggestion[] => {
        const rows = table === 'fts'
          ? db.prepare(`
              SELECT a.vejnavn, a.husnr, a.supplerendebynavn, a.postnr, a.postnrnavn, a.lat, a.lon
              FROM fts
              JOIN adresser a ON a.id = fts.rowid
              WHERE fts MATCH ?
              ORDER BY rank
              LIMIT ?
            `).all(match, cap) as any[]
          : db.prepare(`
              SELECT p.navn, p.kategori, p.adresse, p.postnr, p.postnrnavn, p.lat, p.lon
              FROM poi_fts
              JOIN poi p ON p.id = poi_fts.rowid
              WHERE poi_fts MATCH ?
              ORDER BY rank
              LIMIT ?
            `).all(match, cap) as any[];

        return rows.map((r: any) => {
          if (table === 'fts') {
            return {
              id: `osm:${r.vejnavn}:${r.husnr}:${r.postnr || ''}`,
              text: buildText([
                [r.vejnavn, r.husnr].filter(Boolean).join(' '),
                r.supplerendebynavn,
                [r.postnr, r.postnrnavn].filter(Boolean).join(' ')
              ]),
              postcode: r.postnr ? String(r.postnr) : null,
              city: r.postnrnavn || null,
              lat: Number.isFinite(Number(r.lat)) ? Number(r.lat) : null,
              lon: Number.isFinite(Number(r.lon)) ? Number(r.lon) : null
            };
          }
          return {
            id: `poi:${r.navn}:${r.postnr || ''}`,
            text: buildText([
              r.navn,
              r.adresse ? r.adresse : null,
              [r.postnr, r.postnrnavn].filter(Boolean).join(' ')
            ]),
            postcode: r.postnr ? String(r.postnr) : null,
            city: r.postnrnavn || null,
            lat: Number.isFinite(Number(r.lat)) ? Number(r.lat) : null,
            lon: Number.isFinite(Number(r.lon)) ? Number(r.lon) : null
          };
        });
      };

      // Strict AND first, fall back to OR for better recall
      const andMatch = tokens.map((t) => `"${t}*"`).join(' AND ');
      const orMatch = tokens.map((t) => `"${t}*"`).join(' OR ');

      const hasNumber = /\d/.test(q);

      const addressAnd = runFts('fts', andMatch, limit);
      const addressResults = addressAnd.length > 0 ? addressAnd : runFts('fts', orMatch, limit);

      const poiAnd = runFts('poi_fts', andMatch, limit);
      const poiResults = poiAnd.length > 0 ? poiAnd : runFts('poi_fts', orMatch, limit);

      const merged = hasNumber
        ? [...addressResults, ...poiResults]
        : [...poiResults, ...addressResults];

      // Dedupe by text (some POIs are also addresses)
      const seen = new Set<string>();
      const out: AddressSuggestion[] = [];
      for (const s of merged) {
        const key = s.text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
      }
      return out.slice(0, limit);
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn('[ADDRESSES] local search failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Layer 2: Photon (OpenStreetMap) for landmarks/POIs
// ---------------------------------------------------------------------------
export async function searchPhoton(q: string, limit: number): Promise<AddressSuggestion[]> {
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${Math.min(limit, 20)}&lang=en&lat=56.0&lon=10.0`;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(4000),
      headers: { 'User-Agent': '944trafik/1.0' }
    });
    if (!response.ok) return [];
    const data = await response.json();
    const features = data?.features;
    if (!Array.isArray(features)) return [];

    return features
      .map((f: any) => {
        const p = f.properties || {};
        const geom = f.geometry?.coordinates;
        if (!geom) return null;
        const streetPart = [p.street, p.housenumber].filter(Boolean).join(' ');
        const namePart = streetPart || p.name;
        if (!namePart) return null;
        const cityPart = p.city || p.town || p.village || p.municipality;
        const postPart = p.postcode ? String(p.postcode) : null;

        return {
          id: `osm:${p.osm_type || 'node'}:${p.osm_id || namePart}`,
          text: buildText([namePart, cityPart ? [postPart, cityPart].filter(Boolean).join(' ') : postPart]),
          postcode: postPart,
          city: cityPart || null,
          lat: Number(geom[1]),
          lon: Number(geom[0])
        };
      })
      .filter(Boolean) as AddressSuggestion[];
  } catch (err) {
    console.warn('[PHOTON] search failed:', err instanceof Error ? err.message : err);
    return [];
  }
}
