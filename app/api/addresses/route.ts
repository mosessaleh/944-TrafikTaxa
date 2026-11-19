import { NextResponse } from 'next/server';
import { searchLocal, searchPhoton, AddressSuggestion } from '@/lib/addresses-free';
import { searchCurated } from '@/lib/curated-landmarks';

function validateQuery(q: string): boolean {
  if (!q || q.trim().length < 2) return false;
  if (q.length > 100) return false;
  if (/[<>\"'`\\]/.test(q)) return false;
  // Allow Danish characters, basic punctuation and Arabic script
  if (!/^[\w\sæøåÆØÅéÉüÜöÖäÄß\-.,&()\u0600-\u06FF]+$/.test(q)) return false;
  return true;
}

function dedupe(suggestions: AddressSuggestion[]): AddressSuggestion[] {
  const seen = new Set<string>();
  const out: AddressSuggestion[] = [];
  for (const s of suggestions) {
    const key = `${s.text}|${s.postcode || ''}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

// Paid Google fallback — used only when all free sources return nothing.
async function googleSuggestions(q: string, limit: number): Promise<AddressSuggestion[]> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return [];
  const placesUrl = `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(q)}&components=country:dk&key=${apiKey}&language=da`;

  const response = await fetch(placesUrl, {
    signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) return [];
  const data = await response.json();
  if (data.status !== 'OK' || !data.predictions) return [];

  // Fetch details for the TOP 3 predictions only (cost control).
  const topPredictions = data.predictions.slice(0, 3);
  const suggestions = await Promise.all(
    topPredictions.map(async (prediction: any) => {
      try {
        const detailsUrl = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${prediction.place_id}&fields=formatted_address,geometry,address_components&key=${apiKey}&language=da`;
        const detailsResponse = await fetch(detailsUrl, {
          signal: AbortSignal.timeout(2000)
        });
        if (detailsResponse.ok) {
          const detailsData = await detailsResponse.json();
          if (detailsData.status === 'OK' && detailsData.result) {
            const result = detailsData.result;
            const location = result.geometry?.location;
            let postcode: string | null = null;
            let city: string | null = null;
            if (result.address_components) {
              for (const component of result.address_components) {
                if (component.types.includes('postal_code')) {
                  postcode = component.long_name;
                }
                if (component.types.includes('locality') || component.types.includes('administrative_area_level_2')) {
                  city = component.long_name;
                }
              }
            }
            return {
              id: prediction.place_id,
              text: result.formatted_address,
              postcode,
              city,
              lat: location?.lat ?? null,
              lon: location?.lng ?? null
            };
          }
        }
      } catch (detailsError) {
        console.warn('Failed to get place details for', prediction.place_id);
      }
      return {
        id: prediction.place_id,
        text: prediction.description,
        postcode: null,
        city: null,
        lat: null,
        lon: null
      };
    })
  );

  return suggestions.filter(s => s.text && /^[\w\s,.\-()&éÉüÜöÖäÄßæøåÆØÅ]+$/.test(s.text));
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || '20')));

    if (!validateQuery(q)) {
      return NextResponse.json({ ok: true, suggestions: [] });
    }

    // 0) Curated critical landmarks (airport, central stations...) — hand-verified,
    //    merged with the local database so exact matches rank first without hiding
    //    local cities/POIs (e.g. "billund" should show the town AND the airport).
    const curated = searchCurated(q);
    const local = await searchLocal(q, limit);

    const exactCurated = curated.filter((c) => c.score === 2).map((c) => c.suggestion);
    const prefixCurated = curated.filter((c) => c.score === 1).map((c) => c.suggestion);

    const merged = dedupe([...exactCurated, ...(local || []), ...prefixCurated]).slice(0, limit);
    if (merged.length > 0) {
      return NextResponse.json({ ok: true, suggestions: merged });
    }

    // 2) Photon / OpenStreetMap for landmarks and POIs
    const photon = await searchPhoton(q, limit);
    if (photon.length > 0) {
      return NextResponse.json({ ok: true, suggestions: dedupe(photon).slice(0, limit) });
    }

    // 3) Paid Google fallback — last resort
    const google = await googleSuggestions(q, limit);
    return NextResponse.json({ ok: true, suggestions: dedupe(google).slice(0, limit) });

  } catch (error: any) {
    console.error("Addresses API error:", error);

    if (error.name === 'AbortError') {
      return NextResponse.json({
        ok: false,
        error: 'Address service timeout'
      }, { status: 504 });
    }

    return NextResponse.json({
      ok: false,
      error: 'Address service error'
    }, { status: 500 });
  }
}
