"use client";

export type LeafletApi = typeof import('leaflet');
export type LatLngLike = { lat: number; lng: number };

export async function loadLeaflet(): Promise<LeafletApi> {
  return import('leaflet');
}

export function svgIcon(L: LeafletApi, svg: string, size: number, anchor?: [number, number]) {
  const url = 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  return L.divIcon({
    className: '',
    html: `<img src="${url}" width="${size}" height="${size}" alt="" style="display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,0.35))"/>`,
    iconSize: [size, size],
    iconAnchor: anchor || [size / 2, size / 2]
  });
}

// ---------------------------------------------------------------------------
// Icons (custom SVG)
// ---------------------------------------------------------------------------

// Official car marker images (provided by the client) served from /public/map-icons
const CAR_IMAGES: Record<'online' | 'busy' | 'offline', string> = {
  online: '/map-icons/car-online.png',
  busy: '/map-icons/car-busy.png',
  offline: '/map-icons/car-offline.jpg'
};

export function carImageIcon(L: LeafletApi, status: 'online' | 'busy' | 'offline', size: number) {
  return L.icon({
    iconUrl: CAR_IMAGES[status],
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
}

// Classic teardrop location pin with white border and inner dot.
export function pinIconSvg(color: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <path d="M12 1.3C7.9 1.3 4.5 4.7 4.5 8.9c0 4.9 7.5 13.3 7.5 13.3s7.5-8.4 7.5-13.3c0-4.2-3.4-7.6-7.5-7.6z" fill="${color}" stroke="#ffffff" stroke-width="1.3"/>
  <circle cx="12" cy="8.9" r="2.9" fill="#ffffff"/>
</svg>`;
}

export function pinIcon(L: LeafletApi, color: string, size: number) {
  return svgIcon(L, pinIconSvg(color), size, [size / 2, size]);
}

export function circleIcon(L: LeafletApi, fillColor: string, size: number) {
  const svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2 - 2}" fill="${fillColor}" stroke="#ffffff" stroke-width="2"/></svg>`;
  return svgIcon(L, svg, size);
}

export function personIconSvg(color: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <circle cx="12" cy="12" r="10.4" fill="#ffffff" stroke="#1f2937" stroke-width="1.1"/>
  <circle cx="12" cy="8.7" r="3.4" fill="${color}"/>
  <path d="M5.6 19.3c0-4.1 6.4-5.7 6.4-5.7s6.4 1.6 6.4 5.7c0 1-.8 1.8-1.7 1.8H7.3c-1 0-1.7-.8-1.7-1.8z" fill="${color}"/>
</svg>`;
}

export function personIcon(L: LeafletApi, color: string, size: number) {
  return svgIcon(L, personIconSvg(color), size);
}

// ---------------------------------------------------------------------------
// Dynamic markers (rotation + zoom-based scaling)
// ---------------------------------------------------------------------------

export function zoomScale(zoom: number, base = 14, step = 0.09, min = 0.7, max = 1.7): number {
  return Math.min(max, Math.max(min, 1 + (zoom - base) * step));
}

export function computeBearing(a: LatLngLike, b: LatLngLike): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dl = toRad(b.lng - a.lng);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export interface CarMarkerHandle {
  marker: any;
  setPosition(latlng: LatLngLike): void;
  setRotation(deg: number): void;
  remove(): void;
}

export function createCarMarker(
  L: LeafletApi,
  map: any,
  latlng: LatLngLike,
  opts: { status: 'online' | 'busy' | 'offline'; baseSize?: number; zoomBase?: number; zoomStep?: number; minScale?: number; maxScale?: number; popupContent?: string; title?: string }
): CarMarkerHandle {
  const { status, baseSize = 67, zoomBase = 14, zoomStep = 0.09, minScale = 0.7, maxScale = 1.7 } = opts;
  let rotation = 0;
  let size = baseSize;

  const marker = L.marker([latlng.lat, latlng.lng], {
    icon: carImageIcon(L, status, size),
    title: opts.title
  }).addTo(map);

  const apply = () => {
    const img = marker.getElement()?.querySelector('img');
    if (img) {
      img.style.width = `${size}px`;
      img.style.height = `${size}px`;
      img.style.transform = `rotate(${rotation}deg)`;
      img.style.transformOrigin = 'center center';
      img.style.transition = 'transform 0.5s ease';
    }
  };

  const onZoom = () => {
    size = Math.round(baseSize * zoomScale(map.getZoom(), zoomBase, zoomStep, minScale, maxScale));
    apply();
  };
  map.on('zoomend', onZoom);
  onZoom();

  if (opts.popupContent) marker.bindPopup(opts.popupContent);

  return {
    marker,
    setPosition(l) {
      marker.setLatLng([l.lat, l.lng]);
    },
    setRotation(deg) {
      rotation = ((deg % 360) + 360) % 360;
      apply();
    },
    remove() {
      map.off('zoomend', onZoom);
      marker.remove();
    }
  };
}

// ---------------------------------------------------------------------------
// Base tiles: OSM (same proven source) with automatic light/dark theme.
// Dark mode uses a CSS filter over the tiles — no tile-source change.
// ---------------------------------------------------------------------------

export function addAutoThemeTiles(L: LeafletApi, map: any) {
  const tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);

  const container = map.getContainer();

  const ensureCss = () => {
    if (document.getElementById('leaflet-dark-theme-css')) return;
    const style = document.createElement('style');
    style.id = 'leaflet-dark-theme-css';
    style.textContent =
      '.leaflet-dark-tiles .leaflet-tile { filter: invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.88) saturate(0.55); }' +
      '.leaflet-dark-tiles .leaflet-control-attribution { background: rgba(15,23,42,0.7) !important; color: #94a3b8 !important; }' +
      '.leaflet-dark-tiles .leaflet-control-attribution a { color: #cbd5e1 !important; }';
    document.head.appendChild(style);
  };

  const setDark = (d: boolean) => {
    ensureCss();
    if (d) container.classList.add('leaflet-dark-tiles');
    else container.classList.remove('leaflet-dark-tiles');
  };

  // Automatic: dark from 19:00 to 07:00 (Europe/Copenhagen)
  let hour = 12;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen',
      hour: '2-digit',
      hour12: false
    }).formatToParts(new Date());
    hour = Number(parts.find((p) => p.type === 'hour')?.value) || 12;
  } catch {
    // fall back to light
  }
  setDark(!(hour >= 7 && hour < 19));

  return { setDark, tiles };
}

// ---------------------------------------------------------------------------
// Route line: distinctive orange with dark casing for contrast
// ---------------------------------------------------------------------------

export function routePolyline(L: LeafletApi, path: [number, number][], opts?: { color?: string; casingColor?: string; weight?: number }) {
  const color = opts?.color ?? '#f97316';
  const casingColor = opts?.casingColor ?? '#1f2937';
  const weight = opts?.weight ?? 5;
  const group = L.layerGroup();
  L.polyline(path, {
    color: casingColor,
    weight: weight + 3,
    opacity: 0.9,
    lineCap: 'round',
    lineJoin: 'round'
  }).addTo(group);
  L.polyline(path, {
    color,
    weight,
    opacity: 1,
    lineCap: 'round',
    lineJoin: 'round'
  }).addTo(group);
  return group;
}

// ---------------------------------------------------------------------------
// "My location" button
// ---------------------------------------------------------------------------

export function addLocateButton(L: LeafletApi, map: any, onLocate: () => void) {
  const control = new L.Control({ position: 'topright' });
  control.onAdd = () => {
    const btn = L.DomUtil.create('button', 'leaflet-locate-btn');
    btn.type = 'button';
    btn.title = 'Min position';
    btn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="7" stroke="#374151" stroke-width="2"/><circle cx="12" cy="12" r="2.5" fill="#f97316"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4" stroke="#374151" stroke-width="2" stroke-linecap="round"/></svg>`;
    btn.style.cssText =
      'width:36px;height:36px;background:#ffffff;border:2px solid rgba(0,0,0,0.2);border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 4px rgba(0,0,0,0.3);padding:0;';
    L.DomEvent.disableClickPropagation(btn);
    btn.addEventListener('click', () => onLocate());
    return btn;
  };
  control.addTo(map);
  return control;
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

export async function fetchOsrmRoute(
  points: LatLngLike[],
  signal?: AbortSignal
): Promise<{ coordinates: [number, number][]; distanceKm: number; durationMin: number } | null> {
  if (points.length < 2) return null;
  const coords = points.map(p => `${p.lng},${p.lat}`).join(';');
  try {
    const res = await fetch(`/api/osrm-route?coords=${encodeURIComponent(coords)}`, { signal });
    if (!res.ok) return null;
    const j = await res.json();
    if (!j?.ok || !Array.isArray(j.coordinates) || j.coordinates.length < 2) return null;
    return {
      coordinates: j.coordinates,
      distanceKm: Number(j.distanceKm) || 0,
      durationMin: Number(j.durationMin) || 0
    };
  } catch (err) {
    console.warn('OSRM route fetch failed:', err);
    return null;
  }
}

export async function reverseGeocode(lat: number, lng: number): Promise<{ address: string; postcode: string | null; city: string | null } | null> {
  try {
    const res = await fetch(`/api/reverse-geocode?lat=${lat}&lng=${lng}`);
    if (!res.ok) return null;
    const j = await res.json();
    if (!j?.ok || !j.address) return null;
    return { address: j.address, postcode: j.postcode ?? null, city: j.city ?? null };
  } catch (err) {
    console.warn('Reverse geocoding failed:', err);
    return null;
  }
}
