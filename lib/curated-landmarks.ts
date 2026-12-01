// Curated critical landmarks with hand-verified drop-off coordinates.
// Checked FIRST in the address chain — these are places where OSM labels
// can point to the wrong spot (e.g. the airport aerodrome node vs the terminal).

import { AddressSuggestion } from './addresses-free';

export type CuratedLandmark = {
  names: string[];
  text: string;
  postcode: string | null;
  city: string | null;
  lat: number;
  lon: number;
};

const LANDMARKS: CuratedLandmark[] = [
  {
    names: ['kobenhavns lufthavn', 'copenhagen airport', 'cph airport', 'cph', 'مطار كوبنهاغن', 'مطار كوبنهاقن', 'lufthavnen', 'the airport', 'airport'],
    text: 'Københavns Lufthavn (Terminal 3)',
    postcode: '2770', city: 'Kastrup', lat: 55.6291, lon: 12.6499
  },
  {
    names: ['kobenhavn h', 'kobenhavns hovedbanegard', 'hovedbanegarden', 'copenhagen central station', 'central station', 'محطة كوبنهاغن المركزية'],
    text: 'København H (Hovedbanegården)',
    postcode: '1651', city: 'København', lat: 55.6726, lon: 12.5647
  },
  {
    names: ['aarhus h', 'arhus h', 'aarhus hovedbanegard', 'arhus hovedbanegard'],
    text: 'Aarhus Hovedbanegård',
    postcode: '8000', city: 'Aarhus', lat: 56.1497, lon: 10.2047
  },
  {
    names: ['odense banegard', 'odense st', 'odense station'],
    text: 'Odense Banegård',
    postcode: '5000', city: 'Odense', lat: 55.4012, lon: 10.387
  },
  {
    names: ['aalborg st', 'aalborg station'],
    text: 'Aalborg Station',
    postcode: '9000', city: 'Aalborg', lat: 57.0422, lon: 9.9167
  },
  {
    names: ['billund lufthavn', 'billund airport', 'مطار بيلوند'],
    text: 'Billund Lufthavn',
    postcode: '7190', city: 'Billund', lat: 55.7403, lon: 9.1517
  },
  {
    names: ['aalborg lufthavn', 'aalborg airport'],
    text: 'Aalborg Lufthavn',
    postcode: '9400', city: 'Nørresundby', lat: 57.0928, lon: 9.8492
  },
  {
    names: ['aarhus lufthavn', 'aarhus airport'],
    text: 'Aarhus Lufthavn',
    postcode: '8560', city: 'Kolind', lat: 56.3, lon: 10.619
  },
  {
    names: ['legoland', 'legoland billund'],
    text: 'LEGOLAND Billund Resort',
    postcode: '7190', city: 'Billund', lat: 55.7355, lon: 9.126
  },
  {
    names: ['rigshospitalet'],
    text: 'Rigshospitalet, Blegdamsvej 9',
    postcode: '2100', city: 'København Ø', lat: 55.6966, lon: 12.5664
  },
  {
    names: ['herlev hospital'],
    text: 'Herlev Hospital, Borgmester Ib Juuls Vej 1',
    postcode: '2730', city: 'Herlev', lat: 55.7304, lon: 12.445
  },
  {
    names: ['frederiksberg hospital'],
    text: 'Frederiksberg Hospital, Nordre Fasanvej 57',
    postcode: '2000', city: 'Frederiksberg', lat: 55.6864, lon: 12.5268
  },
  {
    names: ['radhuspladsen', 'radhuspladsen kobenhavn', 'city hall square'],
    text: 'Rådhuspladsen',
    postcode: '1550', city: 'København', lat: 55.6759, lon: 12.5691
  },
  {
    names: ['kongens nytorv'],
    text: 'Kongens Nytorv',
    postcode: '1050', city: 'København', lat: 55.6803, lon: 12.5861
  },
  {
    names: ['nyhavn'],
    text: 'Nyhavn',
    postcode: '1051', city: 'København', lat: 55.6798, lon: 12.5901
  },
  {
    names: ['rosengardcentret', 'rosengard center'],
    text: 'Rosengårdcentret',
    postcode: '5220', city: 'Odense SØ', lat: 55.3763, lon: 10.4219
  },
  {
    names: ['dyrehavsbakken', 'bakken klampenborg'],
    text: 'Dyrehavsbakken',
    postcode: '2930', city: 'Klampenborg', lat: 55.7755, lon: 12.5768
  },
  {
    names: ['tivoli', 'tivoli kobenhavn'],
    text: 'Tivoli Gardens',
    postcode: '1630', city: 'København V', lat: 55.6736, lon: 12.5683
  }
];

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'o')
    .replace(/å/g, 'a')
    .replace(/\s+/g, ' ')
    .trim();
}

// Returns matches with a score: 2 = exact alias match, 1 = prefix match.
export function searchCurated(q: string): { score: number; suggestion: AddressSuggestion }[] {
  const nq = normalize(q);
  if (nq.length < 3) return [];

  const results: { score: number; suggestion: AddressSuggestion }[] = [];
  for (const l of LANDMARKS) {
    for (const alias of l.names) {
      const na = normalize(alias);
      if (nq === na) {
        results.push({
          score: 2,
          suggestion: {
            id: `curated:${l.names[0]}`,
            text: l.text,
            postcode: l.postcode,
            city: l.city,
            lat: l.lat,
            lon: l.lon
          }
        });
        break;
      }
      if (nq.length >= 4 && (na.startsWith(nq) || nq.startsWith(na))) {
        results.push({
          score: 1,
          suggestion: {
            id: `curated:${l.names[0]}`,
            text: l.text,
            postcode: l.postcode,
            city: l.city,
            lat: l.lat,
            lon: l.lon
          }
        });
        break;
      }
    }
  }
  return results;
}
