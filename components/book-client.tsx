"use client";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWR, { mutate } from 'swr';
import 'leaflet/dist/leaflet.css';
import { loadLeaflet, circleIcon, pinIcon, carImageIcon, fetchOsrmRoute, reverseGeocode, addAutoThemeTiles, addLocateButton, routePolyline } from '@/lib/leaflet-map';
import AddressAutocomplete, { Suggestion } from '@/components/address-autocomplete';
import WhatsAppQR from '@/components/whatsapp-qr';
import dkMessages from '@/messages/dk.json';
import enMessages from '@/messages/en.json';
import { calculateDistance, estimateArrivalTime, formatArrivalTime } from '@/lib/distance';
 
// Translation messages
const messages = {
  dk: dkMessages,
  en: enMessages
};

const BOOKING_SLOT_MINUTES = 15;
const MIN_SCHEDULED_LEAD_MS = 60 * 60 * 1000;

type PublicSettings = {
  minScheduledLeadMinutes?: number;
  allowImmediateBooking?: boolean;
  allowScheduledBooking?: boolean;
};

function pad2(value: number) {
  return String(value).padStart(2, '0');
}

function toLocalDateTimeInputValue(date: Date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function roundUpToNext15Minutes(date: Date) {
  const rounded = new Date(date);
  rounded.setSeconds(0, 0);
  const minutes = rounded.getMinutes();
  const remainder = minutes % BOOKING_SLOT_MINUTES;
  if (remainder !== 0) {
    rounded.setMinutes(minutes + (BOOKING_SLOT_MINUTES - remainder));
  }
  return rounded;
}

function normalizeScheduledLocalInput(rawValue?: string | null) {
  return normalizeScheduledLocalInputWithLead(rawValue, MIN_SCHEDULED_LEAD_MS);
}

function normalizeScheduledLocalInputWithLead(rawValue: string | null | undefined, leadMs: number) {
  const base = rawValue ? new Date(rawValue) : new Date();
  const safeBase = Number.isNaN(base.getTime()) ? new Date() : base;
  const rounded = roundUpToNext15Minutes(safeBase);
  const minAllowed = roundUpToNext15Minutes(new Date(Date.now() + leadMs));
  const normalized = rounded < minAllowed ? minAllowed : rounded;
  return toLocalDateTimeInputValue(normalized);
}

function getScheduledLeadMsFromSettings(settings?: PublicSettings | null) {
  const mins = Number(settings?.minScheduledLeadMinutes ?? 60);
  if (!Number.isFinite(mins) || mins < 0) return MIN_SCHEDULED_LEAD_MS;
  return Math.round(mins) * 60 * 1000;
}
 
function Field({label, children}:{label:string; children:React.ReactNode}){
  return (<div className="grid gap-1"><div className="label">{label}</div>{children}</div>);
}
function formatDKK(n:number){
  try{ return new Intl.NumberFormat('en-DK',{ style:'currency', currency:'DKK', maximumFractionDigits:0 }).format(n); }
  catch{ return `${Math.round(n)} DKK`; }
}

type Vehicle = { id:number; key:string; title:string; capacity:number; multiplier:number };
enum FavApply { Pickup='pickup', Dropoff='dropoff', Stop='stop' }
type FavItem = { id:number; label:string; address:string; lat:number|null; lon:number|null };
type Me = { id:number; firstName:string; lastName:string; email?:string; role?:string } | null;

export default function BookClient(){
    const router = useRouter();
    const [language, setLanguage] = useState('dk');

    useEffect(() => {
      const saved = localStorage.getItem('language') || 'dk';
      setLanguage(saved);
    }, []);

    const t = (key: string) => {
      const keys = key.split('.');
      let value: any = messages[language as keyof typeof messages];
      for (const k of keys) {
        value = value?.[k];
      }
      return value || key;
    };

    const { data: profileData, error: profileError } = useSWR('/api/profile', (url) =>
      fetch(url, { credentials: 'include' }).then(r => r.json()).then(j => j?.me ? {
        id: j.me.id,
        firstName: j.me.firstName,
        lastName: j.me.lastName,
        email: j.me.email,
        role: j.me.role
      } : null)
    );
    const me = profileData || null;

  // Booking form state
  const [pickup, setPickup] = useState('');
  const [dropoff, setDropoff] = useState('');
  const [pickupSel, setPickupSel] = useState<Suggestion|null>(null);
  const [dropoffSel, setDropoffSel] = useState<Suggestion|null>(null);
  const [showStop, setShowStop] = useState(false);
  const [stop, setStop] = useState('');
  const [stopSel, setStopSel] = useState<Suggestion|null>(null);
  const [riderName, setRiderName] = useState('');
  const [vehicleId, setVehicleId] = useState<number|null>(null);

  // Clear arrival message when vehicle type changes
  const handleVehicleChange = (newVehicleId: number | null) => {
    setVehicleId(newVehicleId);
    setArrivalMessage(null); // Clear arrival message to force recalculation
    setArrivalLoading(true); // Show loading state immediately

    // Vehicle type selection handled
    const selectedVehicleType = vehicleTypes.find((v: Vehicle) => v.id === newVehicleId);
  };
  const [whenType, setWhenType] = useState<'now'|'later'>('now');
  const [when, setWhen] = useState(() => normalizeScheduledLocalInput());

  // Quote state
  const [quote, setQuote] = useState<{price:number; distanceKm:number; durationMin:number; originalPrice?:number; discountAmount?:number; basePrice?:number; trafficSurcharge?:number; quoteToken?:string}|null>(null);
  const [qErr, setQErr] = useState<string|null>(null);
  const [qLoading, setQLoading] = useState(false);
  const qTimer = useRef<any>(null);

  // Booking state
  const [bookingLoading, setBookingLoading] = useState(false);
  // Map state
  const [mapInstance, setMapInstance] = useState<any>(null);
  const mapRef = useRef<any>(null);
  const markersLayerRef = useRef<any>(null);

  // Geolocation state
  const [currentLocation, setCurrentLocation] = useState<{lat: number; lng: number} | null>(null);
  const [locationLoading, setLocationLoading] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationPermission, setLocationPermission] = useState<'granted' | 'denied' | 'prompt' | null>(null);

  // Favorites state
  const [saveModal, setSaveModal] = useState<{open:boolean; target: FavApply|null; name:string; address:string}>({open:false, target:null, name:'', address:''});
  const [pickModal, setPickModal] = useState<{open:boolean; target: FavApply|null}>({open:false, target:null});

  // Vehicle arrival state
  const [arrivalMessage, setArrivalMessage] = useState<string|null>(null);
  const [arrivalLoading, setArrivalLoading] = useState(false);

  // Available vehicles for map display
  const [availableVehicles, setAvailableVehicles] = useState<any[]>([]);
  const [longWaitWarning, setLongWaitWarning] = useState<{show: boolean; message: string}>({show: false, message: ''});
  const [longWaitAccepted, setLongWaitAccepted] = useState(false);

  useEffect(() => {
    if(me) setRiderName(`${me.firstName} ${me.lastName}`.trim());
  }, [me]);

  // Load initial vehicles for map display
  useEffect(() => {
    const loadInitialVehicles = async () => {
      try {
        const response = await fetch('/api/available-vehicles');
        const data = await response.json();
        if (response.ok && data.ok && data.vehicles) {
          setAvailableVehicles(data.vehicles);
        }
      } catch (error) {
        console.error('Failed to load initial vehicles:', error);
        setAvailableVehicles([]);
      }
    };

    loadInitialVehicles();
  }, []); // Run only once on mount

  // Load available vehicles for map display
  useEffect(() => {
    const loadVehicles = async () => {
      try {
        let apiUrl = '/api/available-vehicles';
        let params = new URLSearchParams();

        // Add strategy parameters if available
        if (pickupSel?.lat && pickupSel?.lon && vehicleId) {
          params.set('pickupLat', pickupSel.lat.toString());
          params.set('pickupLon', pickupSel.lon.toString());
          params.set('vehicleTypeId', vehicleId.toString());
          apiUrl = `/api/available-vehicles?${params}`;
        }

        const response = await fetch(apiUrl);
        const data = await response.json();
        if (response.ok && data.ok && data.vehicles) {
          setAvailableVehicles(data.vehicles);

          // Only check for long wait warning when using strategy (optimized selection)
          if (data.strategyUsed && !pickupSel?.lat && !pickupSel?.lon && !vehicleId) {
            // Reset long wait warning for basic map display
            setLongWaitWarning({show: false, message: ''});
            setLongWaitAccepted(false);
          } else if (data.strategyUsed && pickupSel?.lat && pickupSel?.lon && dropoffSel?.lat && dropoffSel?.lon) {
            // Check for long wait warning when using strategy
            const hasNearbyVehicles = data.vehicles.some((v: any) => v.etaMinutes <= 30);

            if (!hasNearbyVehicles) {
              // Show long wait warning when no vehicles within 30 minutes
              setLongWaitWarning({
                show: true,
                message: t('book.long_wait_message')
              });
              setLongWaitAccepted(false);
            } else {
              // Reset long wait warning when vehicles are available
              setLongWaitWarning({show: false, message: ''});
              setLongWaitAccepted(false);
            }
          }
        }
      } catch (error) {
        console.error('Failed to load vehicles:', error);
        setAvailableVehicles([]);
      }
    };

    loadVehicles();
  }, [pickupSel?.lat, pickupSel?.lon, dropoffSel?.lat, dropoffSel?.lon, stopSel?.lat, stopSel?.lon, vehicleId]);

  const { data: vehicleData } = useSWR('/api/vehicle-types', (url) =>
    fetch(url).then(r => r.json()).then(j => j?.ok ? j.items || [] : [])
  );

  const { data: settingsData } = useSWR('/api/settings', (url) =>
    fetch(url).then(r => r.json()).then(j => j?.ok ? j.settings || null : null)
  );
  const publicSettings: PublicSettings | null = settingsData || null;
  const allowImmediateBooking = publicSettings?.allowImmediateBooking !== false;
  const allowScheduledBooking = publicSettings?.allowScheduledBooking !== false;
  const selectedBookingModeEnabled = whenType === 'now' ? allowImmediateBooking : allowScheduledBooking;

  useEffect(() => {
    if (whenType === 'now' && !allowImmediateBooking && allowScheduledBooking) {
      setWhenType('later');
      return;
    }
    if (whenType === 'later' && !allowScheduledBooking && allowImmediateBooking) {
      setWhenType('now');
    }
  }, [whenType, allowImmediateBooking, allowScheduledBooking]);

  useEffect(() => {
    if (whenType !== 'later') return;
    const leadMs = getScheduledLeadMsFromSettings(publicSettings);
    setWhen((prev) => {
      const rounded = roundUpToNext15Minutes(new Date(prev || new Date()));
      const minAllowed = roundUpToNext15Minutes(new Date(Date.now() + leadMs));
      const normalized = rounded < minAllowed ? minAllowed : rounded;
      return toLocalDateTimeInputValue(normalized);
    });
  }, [whenType, publicSettings?.minScheduledLeadMinutes]);

  const vehicleTypes = vehicleData || [];
  useEffect(() => {
    if (vehicleTypes.length && vehicleId == null) setVehicleId(vehicleTypes[0].id);
  }, [vehicleTypes, vehicleId]);

  const { data: favoritesData, error: favoritesError, mutate: mutateFavorites } = useSWR(me ? '/api/favorites' : null, (url) =>
    fetch(url, { credentials: 'include' }).then(r => r.status === 200 ? r.json().then(j => j?.ok ? j.favorites || [] : []) : [])
  );
  const favorites = favoritesData || [];


  const bothSelected = !!(pickupSel && dropoffSel) && (!showStop || !!stopSel);
  const quotePayload = useMemo(() => ({
    pickupAddress: pickupSel?.text || '',
    dropoffAddress: dropoffSel?.text || '',
    stopAddress: showStop && stopSel ? stopSel.text : null,
    pickupLat: pickupSel?.lat ?? null,
    pickupLon: pickupSel?.lon ?? null,
    stopLat: showStop && stopSel ? stopSel.lat ?? null : null,
    stopLon: showStop && stopSel ? stopSel.lon ?? null : null,
    dropoffLat: dropoffSel?.lat ?? null,
    dropoffLon: dropoffSel?.lon ?? null,
    when: whenType === 'now' ? new Date().toISOString() : new Date(when).toISOString(),
    passengers: 1,
    vehicleTypeId: vehicleId || undefined,
    scheduled: whenType === 'later'
  }), [pickupSel, dropoffSel, stopSel, showStop, whenType, when, vehicleId]);

  const minScheduledDateTime = useMemo(() => {
    const leadMs = getScheduledLeadMsFromSettings(publicSettings);
    const minAllowed = roundUpToNext15Minutes(new Date(Date.now() + leadMs));
    return toLocalDateTimeInputValue(minAllowed);
  }, [whenType, publicSettings?.minScheduledLeadMinutes]);

    // Initialize Leaflet map
    const initializeMap = async () => {
      if (typeof window === 'undefined') return null;
      if (!document.getElementById('trip-map')) return null;

      // If we've already created a map instance, reuse it
      if (mapRef.current) {
        return { map: mapRef.current };
      }

      const L = await loadLeaflet();

      // After Leaflet is loaded, check again if a map was already created
      if (mapRef.current) {
        return { map: mapRef.current };
      }

      const mapDiv = document.getElementById('trip-map');
      if (!mapDiv) return null;

      // Create the map only once for this container
      const map = L.map(mapDiv, {
        center: [55.6761, 12.5683], // Default to Copenhagen
        zoom: 12,
        zoomControl: true
      });

      addAutoThemeTiles(L, map);

      mapRef.current = map;

      // "My location" button — uses the page's existing geolocation flow
      addLocateButton(L, map, () => {
        getCurrentLocation();
      });

      // Add click handler for location selection
      map.on('click', async (e: any) => {
        const lat = e.latlng.lat;
        const lng = e.latlng.lng;

        // Reverse geocode the clicked location via our own API
        const result = await reverseGeocode(lat, lng);

        if (result && result.address) {
          const suggestion: Suggestion = {
            id: null,
            text: result.address,
            lat: lat,
            lon: lng,
            postcode: result.postcode,
            city: result.city
          };

          // Determine if this should be pickup or dropoff based on current state
          if (!pickupSel) {
            setPickupSel(suggestion);
            setPickup(result.address);
          } else if (showStop && !stopSel) {
            setStopSel(suggestion);
            setStop(result.address);
          } else if (!dropoffSel) {
            setDropoffSel(suggestion);
            setDropoff(result.address);
          } else {
            // Both are set, ask user or default to pickup
            setPickupSel(suggestion);
            setPickup(result.address);
          }
        } else {
          alert('Unable to determine address for this location. Please enter address manually.');
        }
      });

      return { map };
    };
 
  // Initialize base map once so the map container is always populated
  useEffect(() => {
    let cancelled = false;
 
    const setup = async () => {
      if (mapInstance) return;
      const initialized = await initializeMap();
      if (!cancelled && initialized) {
        setMapInstance(initialized);
      }
    };
 
    setup();
 
    return () => {
      cancelled = true;
    };
  }, [mapInstance]);
 
  // Update map with any available markers and detailed route when both addresses are selected
  const updateMapWithLocations = async () => {
    try {
      // Ensure we always have a usable map instance in this call
      let instance = mapInstance;
      if (!instance) {
        const initialized = await initializeMap();
        if (!initialized) return;
        instance = initialized;
        setMapInstance(initialized);
      }

      const { map } = instance;
      const L = await loadLeaflet();

      const hasPickup = !!(pickupSel && pickupSel.lat && pickupSel.lon);
      const hasDropoff = !!(dropoffSel && dropoffSel.lat && dropoffSel.lon);
      const hasStop = !!(stopSel && stopSel.lat && stopSel.lon);

      // Clear existing markers and polylines
      if (markersLayerRef.current) {
        markersLayerRef.current.remove();
      }
      markersLayerRef.current = L.layerGroup().addTo(map);

      const bounds = L.latLngBounds([]);
      const markers: any[] = [];

      // Add current location marker (blue) if available
      if (currentLocation) {
        const currentLocationMarker = L.marker([currentLocation.lat, currentLocation.lng], {
          icon: circleIcon(L, '#3b82f6', 16)
        }).addTo(markersLayerRef.current);
        currentLocationMarker.bindPopup('<strong>Your Location</strong><br><em>Click map to select pickup/dropoff</em>');
        markers.push(currentLocationMarker);
        bounds.extend([currentLocation.lat, currentLocation.lng]);
      }

      // Add pickup marker (green pin) if available
      if (pickupSel && pickupSel.lat != null && pickupSel.lon != null) {
        const pickupMarker = L.marker([pickupSel.lat, pickupSel.lon], {
          icon: pinIcon(L, '#22c55e', 30)
        }).addTo(markersLayerRef.current);
        pickupMarker.bindPopup(`<strong>Pickup:</strong><br>${pickupSel.text}`);
        markers.push(pickupMarker);
        bounds.extend([pickupSel.lat, pickupSel.lon]);
      }

      // Add stop marker (amber pin) if available
      if (stopSel && stopSel.lat != null && stopSel.lon != null) {
        const stopMarker = L.marker([stopSel.lat, stopSel.lon], {
          icon: pinIcon(L, '#f59e0b', 30)
        }).addTo(markersLayerRef.current);
        stopMarker.bindPopup(`<strong>Stop:</strong><br>${stopSel.text}`);
        markers.push(stopMarker);
        bounds.extend([stopSel.lat, stopSel.lon]);
      }

      // Add dropoff marker (red pin) if available
      if (dropoffSel && dropoffSel.lat != null && dropoffSel.lon != null) {
        const dropoffMarker = L.marker([dropoffSel.lat, dropoffSel.lon], {
          icon: pinIcon(L, '#ef4444', 30)
        }).addTo(markersLayerRef.current);
        dropoffMarker.bindPopup(`<strong>Destination:</strong><br>${dropoffSel.text}`);
        markers.push(dropoffMarker);
        bounds.extend([dropoffSel.lat, dropoffSel.lon]);
      }

      // Add available vehicle markers (car images)
      if (availableVehicles.length > 0) {
        availableVehicles.forEach(vehicle => {
          if (vehicle.lastLat && vehicle.lastLon) {
            const vehicleMarker = L.marker([vehicle.lastLat, vehicle.lastLon], {
              icon: carImageIcon(L, 'online', 45)
            }).addTo(markersLayerRef.current);
            const statusText = vehicle.isBusy ? 'Busy' : 'Available';
            vehicleMarker.bindPopup(`<strong>${vehicle.make} ${vehicle.model}</strong><br>License: ${vehicle.regNumber}<br>Status: ${statusText}`);
          }
        });
      }

      // Adjust map view based on available markers
      if (markers.length === 1) {
        const pos = markers[0].getLatLng();
        map.setView(pos, 14);
      } else if (markers.length >= 2) {
        map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
      } else if (!hasPickup && !hasDropoff) {
        // No locations selected, center on current location if available, otherwise default
        if (currentLocation) {
          map.setView([currentLocation.lat, currentLocation.lng], 14);
        } else {
          map.setView([55.6761, 12.5683], 12);
        }
      }

      // If both pickup and dropoff are available, draw route between them
      if (pickupSel && dropoffSel && pickupSel.lat != null && pickupSel.lon != null && dropoffSel.lat != null && dropoffSel.lon != null) {
        const routePoints: { lat: number; lng: number }[] = [{ lat: pickupSel.lat, lng: pickupSel.lon }];
        if (stopSel && stopSel.lat != null && stopSel.lon != null) {
          routePoints.push({ lat: stopSel.lat, lng: stopSel.lon });
        }
        routePoints.push({ lat: dropoffSel.lat, lng: dropoffSel.lon });

        const route = await fetchOsrmRoute(routePoints);
        const path = route
          ? route.coordinates.map(([lat, lng]) => [lat, lng] as [number, number])
          : routePoints.map(p => [p.lat, p.lng] as [number, number]);

        routePolyline(L, path).addTo(markersLayerRef.current);
      }
    } catch (error) {
      console.error('Error updating map:', error);
    }
  };
 
  // Update map when locations are selected or vehicles are loaded
  useEffect(() => {
    updateMapWithLocations();
  }, [pickupSel, dropoffSel, stopSel, availableVehicles, currentLocation]);

  // Check location permission on mount
  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'permissions' in navigator) {
      navigator.permissions.query({ name: 'geolocation' }).then((result) => {
        setLocationPermission(result.state as 'granted' | 'denied' | 'prompt');
        result.addEventListener('change', () => {
          setLocationPermission(result.state as 'granted' | 'denied' | 'prompt');
        });
      }).catch(() => {
        // Permissions API not supported, fallback to trying geolocation
        setLocationPermission('prompt');
      });
    }
  }, []);

  // Automatically get current location if permission is granted
  useEffect(() => {
    if (locationPermission === 'granted' && !currentLocation) {
      getCurrentLocation();
    }
  }, [locationPermission]);

  // Get current location
  const getCurrentLocation = async () => {
    if (!navigator.geolocation) {
      setLocationError('Geolocation is not supported by this browser');
      return;
    }

    setLocationLoading(true);
    setLocationError(null);

    try {
      const position = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 300000 // 5 minutes
        });
      });

      const { latitude, longitude } = position.coords;
      const location = { lat: latitude, lng: longitude };

      setCurrentLocation(location);
      setLocationPermission('granted');

      // Reverse geocode to get address via our own API
      try {
        const result = await reverseGeocode(latitude, longitude);

        if (result && result.address) {
          const suggestion: Suggestion = {
            id: null,
            text: result.address,
            lat: latitude,
            lon: longitude,
            postcode: result.postcode,
            city: result.city
          };

          setPickupSel(suggestion);
          setPickup(result.address);
        } else {
          alert('Unable to determine address for your location. Please enter address manually.');
        }
      } catch (geocodeError) {
        console.warn('Reverse geocoding failed:', geocodeError);
        alert('Unable to determine address for your location. Please enter address manually.');
      }

    } catch (error: any) {
      console.error('Geolocation error:', error);

      let errorMessage = 'Unable to get your location';

      if (error.code === 1) {
        errorMessage = 'Location access denied. Please enable location permissions.';
        setLocationPermission('denied');
      } else if (error.code === 2) {
        errorMessage = 'Location unavailable. Please check your GPS settings.';
      } else if (error.code === 3) {
        errorMessage = 'Location request timed out. Please try again.';
      }

      setLocationError(errorMessage);
    } finally {
      setLocationLoading(false);
    }
  };

  useEffect(() => {
    if(qTimer.current) clearTimeout(qTimer.current);
    const hasEnoughDataForPricing = bothSelected && !!vehicleId;
    const ready = hasEnoughDataForPricing && selectedBookingModeEnabled;
    if(!ready){
      setQuote(null);
      if (hasEnoughDataForPricing && !selectedBookingModeEnabled) {
        setQErr(
          whenType === 'now'
            ? 'Immediate booking is currently disabled by admin.'
            : 'Scheduled booking is currently disabled by admin.'
        );
      } else {
        setQErr(null);
      }
      return;
    }

    qTimer.current = setTimeout(async() => {
      try{
        setQLoading(true);
        setQErr(null);
        const r = await fetch('/api/quote', {
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body: JSON.stringify(quotePayload)
        });
        const j = await r.json();
        if(!r.ok || !j?.ok) throw new Error(j?.error||'Failed to get quote');
        setQuote({
          price: j.price,
          distanceKm: j.distanceKm,
          durationMin: j.durationMin,
          originalPrice: j.originalPrice,
          discountAmount: j.discountAmount,
          basePrice: j.basePrice,
          trafficSurcharge: j.trafficSurcharge || 0,
          quoteToken: j.quoteToken || undefined
        });
      }catch(e:any){
        setQuote(null);
        setQErr(e?.message||'Failed to get quote');
      } finally{
        setQLoading(false);
      }
    }, 200);
    return () => { if(qTimer.current) clearTimeout(qTimer.current); };
  }, [bothSelected, quotePayload, vehicleId, selectedBookingModeEnabled, whenType]);

  // Calculate nearest vehicle arrival time when pickup is selected
  useEffect(() => {
    if (!pickupSel || !pickupSel.lat || !pickupSel.lon) {
      setArrivalMessage(null);
      return;
    }

    const calculateArrival = async () => {
      try {
        setArrivalLoading(true);
        setArrivalMessage(null);

        // Use strategy parameters for arrival calculation (required for accurate ETA)
        if (!pickupSel?.lat || !pickupSel?.lon || !vehicleId) {
          setArrivalMessage(null);
          setAvailableVehicles([]);
          return;
        }

        const params = new URLSearchParams({
          pickupLat: pickupSel.lat.toString(),
          pickupLon: pickupSel.lon.toString(),
          vehicleTypeId: vehicleId.toString()
        });
        const apiUrl = `/api/available-vehicles?${params}`;

        const response = await fetch(apiUrl);
        const data = await response.json();

        if (!response.ok || !data.ok || !data.vehicles?.length) {
          setArrivalMessage(null);
          setAvailableVehicles([]);
          return;
        }

        const vehicles = data.vehicles as any[];
        setAvailableVehicles(vehicles);

        // Get selected vehicle type for smart filtering
        const selectedVehicleType = vehicleTypes?.find((v: Vehicle) => v.id === vehicleId);
        const selectedVehicleKey = selectedVehicleType?.key;

        // Separate available and busy vehicles
        const availableVehicles = vehicles.filter((v: any) => !v.isBusy);
        const busyVehicles = vehicles.filter((v: any) => v.isBusy);

        let closestVehicle = null;
        let minTotalTime = Infinity;

        // Smart vehicle selection with priority rules
        const getVehiclesByPriority = (vehicleList: any[], isBusy: boolean = false) => {
          if (!selectedVehicleKey) return { vehicles: vehicleList, compatibleTypes: [], exactType: [] };

          let exactType: string[] = [];
          let compatibleTypes: string[] = [];

          switch (selectedVehicleKey) {
            case 'SEDAN5': // سيارة عادية (Regular Car)
              exactType = ['SEDAN5', '1'];
              compatibleTypes = ['SEVEN_NO_BAG', '2', 'VAN', '3'];
              break;
            case 'SEVEN_NO_BAG': // سيارة 7 ركاب (7-seater car)
              exactType = ['SEVEN_NO_BAG', '2'];
              compatibleTypes = ['VAN', '3'];
              break;
            case 'VAN': // فان (Van)
              exactType = ['VAN', '3'];
              compatibleTypes = []; // No compatible types
              break;
            case 'LIMO': // ليموزين (Limousine)
              exactType = ['LIMO', '4'];
              compatibleTypes = []; // Only limousines can take limo rides
              break;
            default:
              return { vehicles: vehicleList, compatibleTypes: [], exactType: [] };
          }

          // First, check if any exact type vehicles are within 15 minutes
          const exactVehicles = vehicleList.filter((v: any) =>
            exactType.includes(v.vehicleType)
          );

          const exactWithin15 = exactVehicles.filter((v: any) => {
            if (v.lastLat && v.lastLon && pickupSel.lat && pickupSel.lon) {
              const distance = calculateDistance(
                pickupSel.lat,
                pickupSel.lon,
                v.lastLat,
                v.lastLon
              );
              const arrivalMinutes = isBusy ? estimateArrivalTime(distance) + (v.estimatedExtraTime || 0) : estimateArrivalTime(distance);
              return arrivalMinutes <= 15;
            }
            return false;
          });

          let filteredVehicles;
          if (exactWithin15.length > 0) {
            // Use only exact type vehicles within 15 min
            filteredVehicles = exactWithin15;
          } else {
            // Use exact type + compatible types
            filteredVehicles = vehicleList.filter((v: any) =>
              exactType.includes(v.vehicleType) || compatibleTypes.includes(v.vehicleType)
            );
          }

          return { vehicles: filteredVehicles, compatibleTypes, exactType };
        };

        const { vehicles: filteredAvailableVehicles, compatibleTypes: availableCompatibleTypes, exactType: availableExactType } = getVehiclesByPriority(availableVehicles);
        const { vehicles: filteredBusyVehicles, compatibleTypes: busyCompatibleTypes, exactType: busyExactType } = getVehiclesByPriority(busyVehicles, true);

        // Position freshness guard: ignore vehicles whose last location update
        // is stale (otherwise the ETA is computed from an outdated position)
        const isPositionFresh = (vehicle: any) => {
          if (!vehicle.lastLocationUpdate) return false;
          const ts = new Date(vehicle.lastLocationUpdate).getTime();
          return Number.isFinite(ts) && Date.now() - ts <= 10 * 60 * 1000;
        };

        // Find top 3 closest vehicles using real routing
        const findClosestVehicles = async (vehicleList: any[], isBusy: boolean = false, limit: number = 3) => {
          const vehiclesWithTimes: { vehicle: any; time: number }[] = [];

          for (const vehicle of vehicleList) {
            if (vehicle.lastLat && vehicle.lastLon && pickupSel.lat && pickupSel.lon && isPositionFresh(vehicle)) {
              try {
                // Call route API for real driving time
                const routeResponse = await fetch(`/api/route?startLat=${vehicle.lastLat}&startLon=${vehicle.lastLon}&endLat=${pickupSel.lat}&endLon=${pickupSel.lon}`);
                if (routeResponse.ok) {
                  const routeData = await routeResponse.json();
                  if (routeData.ok && routeData.route?.duration) {
                    const durationMinutes = Math.ceil(routeData.route.duration / 60); // Convert seconds to minutes
                    const totalTime = isBusy ? durationMinutes + (vehicle.estimatedExtraTime || 0) : durationMinutes;
                    vehiclesWithTimes.push({ vehicle, time: totalTime });
                  } else {
                    // Fallback to simple calculation
                    const distance = calculateDistance(
                      pickupSel.lat,
                      pickupSel.lon,
                      vehicle.lastLat,
                      vehicle.lastLon
                    );
                    const arrivalMinutes = estimateArrivalTime(distance);
                    const totalTime = isBusy ? arrivalMinutes + (vehicle.estimatedExtraTime || 0) : arrivalMinutes;
                    vehiclesWithTimes.push({ vehicle, time: totalTime });
                  }
                } else {
                  // Fallback
                  const distance = calculateDistance(
                    pickupSel.lat,
                    pickupSel.lon,
                    vehicle.lastLat,
                    vehicle.lastLon
                  );
                  const arrivalMinutes = estimateArrivalTime(distance);
                  const totalTime = isBusy ? arrivalMinutes + (vehicle.estimatedExtraTime || 0) : arrivalMinutes;
                  vehiclesWithTimes.push({ vehicle, time: totalTime });
                }
              } catch (error) {
                // Fallback
                const distance = calculateDistance(
                  pickupSel.lat,
                  pickupSel.lon,
                  vehicle.lastLat,
                  vehicle.lastLon
                );
                const arrivalMinutes = estimateArrivalTime(distance);
                const totalTime = isBusy ? arrivalMinutes + (vehicle.estimatedExtraTime || 0) : arrivalMinutes;
                vehiclesWithTimes.push({ vehicle, time: totalTime });
              }
            }
          }

          // Sort by time and take top limit
          vehiclesWithTimes.sort((a, b) => a.time - b.time);
          return vehiclesWithTimes.slice(0, limit);
        };

        // Find top 3 closest available vehicles
        let availableResults = await findClosestVehicles(filteredAvailableVehicles);

        // If less than 3 vehicles after priority filtering, fill with closest from remaining compatible vehicles (using dropoff location if available)
        if (availableResults.length < 3) {
          const remainingVehicles = availableVehicles.filter(v => !filteredAvailableVehicles.some(fv => fv.id === v.id) && (availableCompatibleTypes.includes(v.vehicleType) || availableExactType.includes(v.vehicleType)));
          const fillResults: { vehicle: any; time: number }[] = [];
          const targetLat = dropoffSel?.lat || pickupSel.lat;
          const targetLon = dropoffSel?.lon || pickupSel.lon;

          for (const vehicle of remainingVehicles) {
            if (vehicle.lastLat && vehicle.lastLon && targetLat && targetLon && isPositionFresh(vehicle)) {
              try {
                const routeResponse = await fetch(`/api/route?startLat=${vehicle.lastLat}&startLon=${vehicle.lastLon}&endLat=${targetLat}&endLon=${targetLon}`);
                if (routeResponse.ok) {
                  const routeData = await routeResponse.json();
                  if (routeData.ok && routeData.route?.duration) {
                    const durationMinutes = Math.ceil(routeData.route.duration / 60);
                    const totalTime = durationMinutes; // not busy
                    fillResults.push({ vehicle, time: totalTime });
                  } else {
                    const distance = calculateDistance(targetLat, targetLon, vehicle.lastLat, vehicle.lastLon);
                    const arrivalMinutes = estimateArrivalTime(distance);
                    const totalTime = arrivalMinutes;
                    fillResults.push({ vehicle, time: totalTime });
                  }
                } else {
                  const distance = calculateDistance(targetLat, targetLon, vehicle.lastLat, vehicle.lastLon);
                  const arrivalMinutes = estimateArrivalTime(distance);
                  const totalTime = arrivalMinutes;
                  fillResults.push({ vehicle, time: totalTime });
                }
              } catch (error) {
                const distance = calculateDistance(targetLat, targetLon, vehicle.lastLat, vehicle.lastLon);
                const arrivalMinutes = estimateArrivalTime(distance);
                const totalTime = arrivalMinutes;
                fillResults.push({ vehicle, time: totalTime });
              }
            }
          }

          // Sort fillResults by time and take needed amount
          fillResults.sort((a, b) => a.time - b.time);
          const needed = 3 - availableResults.length;
          availableResults.push(...fillResults.slice(0, needed));
          // Sort again by time to prioritize filtered vehicles
          availableResults.sort((a, b) => a.time - b.time);
          // Take top 3
          availableResults.splice(3);
        }

        console.log('Top 3 closest available vehicles:', availableResults.map(r => ({ id: r.vehicle.id, time: r.time })));
        if (availableResults.length > 0) {
          closestVehicle = availableResults[0].vehicle;
          minTotalTime = availableResults[0].time;
        } else if (filteredBusyVehicles.length > 0) {
          // Check busy vehicles if no available
          const busyResults = await findClosestVehicles(filteredBusyVehicles, true);
          console.log('Top 3 closest busy vehicles:', busyResults.map(r => ({ id: r.vehicle.id, time: r.time })));
          if (busyResults.length > 0) {
            closestVehicle = busyResults[0].vehicle;
            minTotalTime = busyResults[0].time;
          }
        }

        if (closestVehicle && minTotalTime < Infinity) {
            // Only show arrival time if total time is within 45 minutes (including busy vehicle time)
            if (minTotalTime <= 45) {
              const timeText = formatArrivalTime(minTotalTime);
              const busyText = closestVehicle.isBusy ? " (currently busy, will finish current ride first)" : "";
              setArrivalMessage(`The closest car to you arrives in ${timeText}${busyText}`);
            } else {
              setArrivalMessage("No cars available within 45 minutes");
            }
          } else {
            // Provide more specific message based on available vehicles
            if (vehicles.length === 0) {
              setArrivalMessage("No cars found in your area");
            } else if (availableVehicles.length === 0) {
              setArrivalMessage("All cars in your area are currently busy");
            } else if (filteredAvailableVehicles.length === 0) {
              setArrivalMessage("No cars of selected type available. Try selecting a different vehicle type");
            } else {
              setArrivalMessage("No suitable cars available currently");
            }
          }
      } catch (error) {
        console.error('Failed to calculate vehicle arrival:', error);
        setArrivalMessage(null);
      } finally {
        setArrivalLoading(false);
      }
    };

    calculateArrival();
  }, [pickupSel, vehicleId]);

  async function handleBookAndConfirm(){
    if(!quote || !me) return;

    if ((whenType === 'now' && !allowImmediateBooking) || (whenType === 'later' && !allowScheduledBooking)) {
      alert(
        whenType === 'now'
          ? 'Immediate booking is currently disabled by admin.'
          : 'Scheduled booking is currently disabled by admin.'
      );
      return;
    }

    setBookingLoading(true);
    try{
      const bookingData = {
        riderName,
        passengers: 1,
        pickupAddress: quotePayload.pickupAddress,
        dropoffAddress: quotePayload.dropoffAddress,
        stopAddress: showStop && stopSel ? stopSel.text : null,
        pickupLat: quotePayload.pickupLat,
        pickupLon: quotePayload.pickupLon,
        stopLat: showStop && stopSel ? stopSel.lat ?? null : null,
        stopLon: showStop && stopSel ? stopSel.lon ?? null : null,
        dropoffLat: quotePayload.dropoffLat,
        dropoffLon: quotePayload.dropoffLon,
        vehicleTypeId: vehicleId!,
        scheduled: whenType === 'later',
        pickupTime: whenType === 'later'
          ? (() => {
              const leadMs = getScheduledLeadMsFromSettings(publicSettings);
              const rounded = roundUpToNext15Minutes(new Date(when));
              const minAllowed = roundUpToNext15Minutes(new Date(Date.now() + leadMs));
              const normalized = rounded < minAllowed ? minAllowed : rounded;
              return normalized.toISOString();
            })()
          : new Date(Date.now() + 5 * 60 * 1000).toISOString(), // 5 minutes from now
        longWaitAccepted: longWaitWarning.show ? longWaitAccepted : undefined,
        // قفل السعر: توكن العرض الموقّع — الحجز خلال الصلاحية يعتمده بلا إعادة حساب
        quoteToken: quote?.quoteToken || undefined
        // paymentMethod will be selected on payment page
      };

      const response = await fetch('/api/bookings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': await fetch('/api/csrf', { credentials: 'include' })
            .then(r => r.json())
            .then(d => d.csrfToken || '')
            .catch(() => '')
        },
        credentials: 'include',
        body: JSON.stringify(bookingData)
      });

      const data = await response.json();
      if (!response.ok || !data.ok) {
        throw new Error(data.error || 'Failed to create booking');
      }

      // Redirect to payment method selection page
      router.push(`/pay?booking_id=${data.ride.id}&amount_dkk=${data.ride.price}`);

    }catch(e:any){
      console.error("BookClient: Booking failed", e);
      alert(e?.message||'Failed to create booking');
    } finally {
      setBookingLoading(false);
    }
  }

  // Favorites functions
  async function saveFavorite(){
    try{
      if(!saveModal.target) return;
      const addr = saveModal.address?.trim();
      if(!addr) return;
      const targetSelection =
        saveModal.target === FavApply.Pickup
          ? pickupSel
          : saveModal.target === FavApply.Dropoff
            ? dropoffSel
            : stopSel;
      const csrfToken = await fetch('/api/csrf', { credentials: 'include' })
        .then(r => r.json())
        .then(d => d.csrfToken || '')
        .catch(() => '');
      const r = await fetch('/api/favorites',{
        method:'POST',
        headers:{'Content-Type':'application/json', 'x-csrf-token': csrfToken},
        credentials: 'include',
        body: JSON.stringify({
          label: saveModal.name||'Favorite',
          address: addr,
          lat: targetSelection?.lat ?? null,
          lon: targetSelection?.lon ?? null
        })
      });
      const j = await r.json();
      if(j?.ok){
        mutateFavorites();
        setSaveModal({open:false,target:null,name:'',address:''});
        alert('Address saved to favorites successfully!');
      } else {
        alert('Failed to save favorite: ' + (j?.error || 'Unknown error'));
      }
    }catch(e){
      console.error('Save favorite error:', e);
      alert('Failed to save favorite. Please try again.');
    }
  }

  function applyFav(f:FavItem, to:FavApply){
    const s: Suggestion = { id: null, text: f.address, lat: f.lat, lon: f.lon, postcode:null, city:null };
    if(to===FavApply.Pickup){
      setPickupSel(s);
      setPickup(s.text);
    } else if(to===FavApply.Dropoff) {
      setDropoffSel(s);
      setDropoff(s.text);
    } else {
      setShowStop(true);
      setStopSel(s);
      setStop(s.text);
    }
    setPickModal({ open:false, target:null });
  }

  const Star = ({onClick}:{onClick:()=>void}) => (
    <button type="button" onClick={onClick} title="Save to favorites" aria-label="Save to favorites" className="shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-xl border bg-white hover:bg-gray-50 active:scale-[.98] transition">
      <svg viewBox="0 0 24 24" className="w-5 h-5" fill="currentColor">
        <path d="M11.48 3.499a.75.75 0 0 1 1.04 0l2.644 2.58 3.532.514a.75.75 0 0 1 .416 1.279l-2.556 2.49.604 3.52a.75.75 0 0 1-1.088.79L12 13.97l-3.172 1.673a.75.75 0 0 1-1.088-.79l.604-3.52-2.556-2.49a.75.75 0 0 1 .416-1.279l3.532-.514 2.644-2.58Z"/>
      </svg>
    </button>
  );

  const currentVehicle = vehicleTypes.find((v: Vehicle) => v.id === vehicleId);
  const vehicleEmoji =
    currentVehicle && currentVehicle.capacity >= 6
      ? "🚐"
      : "🚕";
 
  return (
    <>
      <div className="max-w-6xl mx-auto px-4 py-8 lg:py-10">
        {/* Header */}
        <div className="mb-8 flex flex-col md:flex-row md:items-end md:justify-between gap-4">
          <div>
            <h1 className="text-2xl md:text-3xl font-bold text-slate-900">
              {t('book.title')}
            </h1>
            <p className="mt-2 text-sm md:text-base text-slate-600">
              {t('book.subtitle')}
            </p>
          </div>
          {quote && (
            <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
              <div>
                <div className="text-xs uppercase tracking-wide text-slate-500 font-semibold">
                  {t('book.current_estimate')}
                </div>
                <div className="flex items-center gap-2">
                  {quote.discountAmount && quote.discountAmount > 0 ? (
                    <>
                      <span className="text-sm text-slate-500 line-through">
                        {formatDKK(quote.originalPrice || quote.price)}
                      </span>
                      <span className="text-lg md:text-xl font-bold text-green-600">
                        {formatDKK(quote.price)}
                      </span>
                      <span className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded-full">
                        -{formatDKK(quote.discountAmount)}
                      </span>
                    </>
                  ) : (
                    <span className="text-lg md:text-xl font-bold text-slate-900">
                      {formatDKK(quote.price)}
                    </span>
                  )}
                </div>
                {(quote.trafficSurcharge ?? 0) > 0 && (
                  <div className="text-[11px] text-slate-500">
                    {t('book.base_price')}: {formatDKK(quote.basePrice ?? 0)} + {t('book.traffic_surcharge')}: {formatDKK(quote.trafficSurcharge ?? 0)}
                  </div>
                )}
              </div>
              <div className="hidden sm:flex flex-col text-xs text-slate-600">
                <span className="inline-flex items-center gap-1">
                  <span>📍</span>
                  ~{quote.distanceKm?.toFixed?.(2)} km
                </span>
                <span className="inline-flex items-center gap-1">
                  <span>⏱️</span>
                  ~{quote.durationMin} min
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Auth banners */}
        <div className="space-y-3 mb-6">
          {!me && !profileError && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-3">
              <div className="text-2xl leading-none">🔐</div>
              <div>
                <h3 className="text-sm font-semibold text-amber-800">{t('book.login_required')}</h3>
                <p className="text-xs sm:text-sm text-amber-700 mt-1">
                  {t('book.login_required_desc')}
                </p>
              </div>
            </div>
          )}

          {profileError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex items-start gap-3">
              <div className="text-2xl leading-none">⚠️</div>
              <div>
                <h3 className="text-sm font-semibold text-rose-800">{t('book.auth_error')}</h3>
                <p className="text-xs sm:text-sm text-rose-700 mt-1">
                  {t('book.auth_error_desc')}
                </p>
              </div>
            </div>
          )}

          {!allowImmediateBooking && !allowScheduledBooking && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex items-start gap-3">
              <div className="text-2xl leading-none">🛑</div>
              <div>
                <h3 className="text-sm font-semibold text-rose-800">Bookings are temporarily unavailable</h3>
                <p className="text-xs sm:text-sm text-rose-700 mt-1">
                  Immediate and scheduled bookings are currently disabled by admin.
                </p>
              </div>
            </div>
          )}

          {allowImmediateBooking && !allowScheduledBooking && whenType === 'later' && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-3">
              <div className="text-2xl leading-none">⚠️</div>
              <div>
                <h3 className="text-sm font-semibold text-amber-800">Scheduled booking is disabled</h3>
                <p className="text-xs sm:text-sm text-amber-700 mt-1">
                  Please switch to immediate booking.
                </p>
              </div>
            </div>
          )}

          {!allowImmediateBooking && allowScheduledBooking && whenType === 'now' && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-3">
              <div className="text-2xl leading-none">⚠️</div>
              <div>
                <h3 className="text-sm font-semibold text-amber-800">Immediate booking is disabled</h3>
                <p className="text-xs sm:text-sm text-amber-700 mt-1">
                  Please switch to scheduled booking.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Main layout */}
        <div className="grid gap-6 lg:gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] items-start">
          {/* Booking form card */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm">
            <div className="px-4 sm:px-6 py-5 sm:py-6">
              <div className="mb-5">
                <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
                  <span className="text-amber-600 text-xl">📍</span>
                  {t('book.trip_details')}
                </h2>
              </div>

              <div className="grid gap-5 md:gap-6">
                {/* Pickup Address */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                      <span className="text-green-600">🚀</span>
                      {t('book.pickup_address')}
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={getCurrentLocation}
                        disabled={locationLoading}
                        className={`text-xs font-medium inline-flex items-center gap-1 px-2 py-1 rounded-md transition-colors text-blue-600 hover:text-blue-700 hover:bg-blue-50 ${locationLoading ? 'opacity-50 cursor-not-allowed' : ''}`}
                        title="Use my current location"
                      >
                        {locationLoading ? (
                          <div className="animate-spin rounded-full h-3 w-3 border border-current border-t-transparent"></div>
                        ) : (
                          <span>📍</span>
                        )}
                        {t('book.use_my_location')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPickModal({ open: true, target: FavApply.Pickup })}
                        className="text-xs text-amber-600 hover:text-amber-700 font-medium inline-flex items-center gap-1"
                      >
                        <span>⭐</span>
                        {t('book.favorites')}
                      </button>
                    </div>
                  </div>
                  <div className="flex gap-3">
                    <div className="flex-1">
                      <AddressAutocomplete
                        label=""
                        name="pickup"
                        value={pickup}
                        onChange={v => {
                          setPickup(v);
                          setPickupSel(null);
                        }}
                        onSelect={s => {
                          setPickupSel(s);
                          setPickup(s.text);
                        }}
                      />
                    </div>
                    {pickupSel && (
                      <Star
                        onClick={() =>
                          setSaveModal({
                            open: true,
                            target: FavApply.Pickup,
                            name: '',
                            address: pickupSel?.text || ''
                          })
                        }
                      />
                    )}
                  </div>
                  {arrivalLoading && (
                    <div className="text-xs text-blue-600 bg-blue-50 px-3 py-2 rounded-lg border border-blue-200 flex items-center gap-2">
                      <div className="animate-spin rounded-full h-3 w-3 border border-current border-t-transparent"></div>
                      Finding nearest vehicle...
                    </div>
                  )}
                  {arrivalMessage && !arrivalLoading && (
                    <div className={`text-xs px-3 py-2 rounded-lg border ${
                      arrivalMessage.includes("No cars available")
                        ? "text-orange-600 bg-orange-50 border-orange-200"
                        : "text-green-600 bg-green-50 border-green-200"
                    }`}>
                      {arrivalMessage.includes("No cars available") ? "⚠️" : "🚗"} {arrivalMessage}
                    </div>
                  )}
                  {locationError && (
                    <div className="text-xs text-red-600 bg-red-50 px-3 py-2 rounded-lg border border-red-200">
                      ⚠️ {locationError}
                    </div>
                  )}
                </div>

                {/* Optional Stop */}
                <div className="space-y-2">
                  {!showStop ? (
                    <button
                      type="button"
                      onClick={() => setShowStop(true)}
                      className="text-xs text-amber-600 hover:text-amber-700 font-medium inline-flex items-center gap-1"
                    >
                      <span>➕</span>
                      {t('book.add_stop')}
                    </button>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                          <span className="text-amber-600">🛑</span>
                          {t('book.stop_address')}
                        </label>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setPickModal({ open: true, target: FavApply.Stop })}
                            className="text-xs text-amber-600 hover:text-amber-700 font-medium inline-flex items-center gap-1"
                          >
                            <span>⭐</span>
                            {t('book.favorites')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setShowStop(false);
                              setStop('');
                              setStopSel(null);
                            }}
                            className="text-xs text-slate-500 hover:text-slate-700 font-medium inline-flex items-center gap-1"
                          >
                            ✕ {t('book.remove_stop')}
                          </button>
                        </div>
                      </div>
                      <div className="flex gap-3">
                        <div className="flex-1">
                          <AddressAutocomplete
                            label=""
                            name="stop"
                            value={stop}
                            onChange={v => {
                              setStop(v);
                              setStopSel(null);
                            }}
                            onSelect={s => {
                              setStopSel(s);
                              setStop(s.text);
                            }}
                          />
                        </div>
                        {stopSel && (
                          <Star
                            onClick={() =>
                              setSaveModal({
                                open: true,
                                target: FavApply.Stop,
                                name: '',
                                address: stopSel?.text || ''
                              })
                            }
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Dropoff Address */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                      <span className="text-red-600">🎯</span>
                      {t('book.dropoff_address')}
                    </label>
                    <button
                      type="button"
                      onClick={() => setPickModal({ open: true, target: FavApply.Dropoff })}
                      className="text-xs text-amber-600 hover:text-amber-700 font-medium inline-flex items-center gap-1"
                    >
                      <span>⭐</span>
                      {t('book.favorites')}
                    </button>
                  </div>
                  <div className="flex gap-3">
                    <div className="flex-1">
                      <AddressAutocomplete
                        label=""
                        name="dropoff"
                        value={dropoff}
                        onChange={v => {
                          setDropoff(v);
                          setDropoffSel(null);
                        }}
                        onSelect={s => {
                          setDropoffSel(s);
                          setDropoff(s.text);
                        }}
                      />
                    </div>
                    {dropoffSel && (
                      <Star
                        onClick={() =>
                          setSaveModal({
                            open: true,
                            target: FavApply.Dropoff,
                            name: '',
                            address: dropoffSel?.text || ''
                          })
                        }
                      />
                    )}
                  </div>
                </div>

                {/* Vehicle & passenger */}
                <div className="grid gap-4 md:gap-6">
                  <div className="grid sm:grid-cols-2 gap-4 md:gap-6">
                    <div className="space-y-2">
                      <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                        <span className="text-purple-600">🚙</span>
                        {t('book.vehicle_type')}
                      </label>
                      <select
                        value={vehicleId ?? ''}
                        onChange={e => handleVehicleChange(e.target.value ? Number(e.target.value) : null)}
                        className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-amber-400/50 transition-all duration-150 hover:shadow-md text-sm"
                      >
                        {vehicleTypes.map((v: Vehicle) => (
                          <option key={v.id} value={v.id}>
                            {v.title}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                        <span className="text-blue-600">👤</span>
                        {t('book.passenger_name')}
                      </label>
                      <input
                        value={riderName}
                        onChange={e => setRiderName(e.target.value)}
                        placeholder={t('book.passenger_placeholder')}
                        className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-amber-400/50 transition-all duration-150 hover:shadow-md text-sm"
                      />
                    </div>
                  </div>

                  {/* Time */}
                  <div className="grid sm:grid-cols-2 gap-4 md:gap-6">
                    <div className="space-y-2">
                      <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                        <span className="text-indigo-600">🕐</span>
                        {t('book.schedule_pickup')}
                      </label>
                      <select
                        value={whenType}
                        onChange={e => setWhenType(e.target.value as 'now' | 'later')}
                        className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-amber-400/50 transition-all duration-150 hover:shadow-md text-sm"
                      >
                        <option value="now" disabled={!allowImmediateBooking}>🕐 {language === 'dk' ? 'Nu' : 'Now'}</option>
                        <option value="later" disabled={!allowScheduledBooking}>📅 {t('book.schedule_later')}</option>
                      </select>
                    </div>
                    {whenType === 'later' && (
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-slate-700 flex items-center gap-2">
                          <span className="text-emerald-600">📆</span>
                          {t('book.pickup_datetime')}
                        </label>
                        <input
                          type="datetime-local"
                          value={when}
                          min={minScheduledDateTime}
                          step={BOOKING_SLOT_MINUTES * 60}
                          onChange={e => {
                            const leadMs = getScheduledLeadMsFromSettings(publicSettings);
                            setWhen(normalizeScheduledLocalInputWithLead(e.target.value, leadMs));
                          }}
                          onBlur={() => {
                            const leadMs = getScheduledLeadMsFromSettings(publicSettings);
                            setWhen((previous) => normalizeScheduledLocalInputWithLead(previous, leadMs));
                          }}
                          className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white shadow-sm focus:outline-none focus:ring-2 focus:ring-amber-400/50 transition-all duration-150 hover:shadow-md text-sm"
                        />
                      </div>
                    )}
                  </div>
                </div>


                {/* Long Wait Warning */}
                {longWaitWarning.show && (
                  <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
                    <div className="flex items-start">
                      <div className="text-2xl leading-none mr-3">⚠️</div>
                      <div className="flex-1">
                        <h3 className="text-sm font-medium text-yellow-900 mb-2">{t('book.long_wait_title')}</h3>
                        <p className="text-sm text-yellow-800 mb-3">{longWaitWarning.message}</p>
                        <label className="flex items-center">
                          <input
                            type="checkbox"
                            checked={longWaitAccepted}
                            onChange={(e) => setLongWaitAccepted(e.target.checked)}
                            className="mr-2"
                          />
                          <span className="text-sm text-yellow-800">{t('book.long_wait_accept')}</span>
                        </label>
                      </div>
                    </div>
                  </div>
                )}
 
                {/* CTA */}
                <div className="pt-4 border-t border-slate-200">
                  <div className="flex flex-col gap-3">
                    <div className="text-xs sm:text-sm text-slate-600">
                      {!me && !profileError && (
                        <span className="flex items-center gap-1 text-amber-600">
                          <span>⚠️</span>
                          {t('book.login_required_booking')}
                        </span>
                      )}
                      {profileError && (
                        <span className="flex items-center gap-1 text-red-600">
                          <span>❌</span>
                          {t('book.session_problem')}
                        </span>
                      )}
                      {me && quote && whenType === 'now' && (
                        <span className="flex items-center gap-1 text-emerald-600">
                          <span>✅</span>
                          {t('book.ready_to_book')}
                        </span>
                      )}
                    </div>

                    <button
                      onClick={handleBookAndConfirm}
                      disabled={
                        !me ||
                        profileError ||
                        !quote ||
                        qLoading ||
                        !bothSelected ||
                        !vehicleId ||
                        !selectedBookingModeEnabled ||
                        (!allowImmediateBooking && !allowScheduledBooking) ||
                        bookingLoading ||
                        (longWaitWarning.show && !longWaitAccepted) ||
                        !pickupSel?.lat ||
                        !pickupSel?.lon ||
                        !dropoffSel?.lat ||
                        !dropoffSel?.lon ||
                        (showStop && (!stopSel?.lat || !stopSel?.lon)) ||
                        !riderName.trim()
                      }
                      className={`w-full px-5 py-3.5 rounded-2xl font-semibold text-sm sm:text-base transition-all duration-150 flex items-center justify-center gap-2 min-h-[48px] ${
                        !me ||
                        profileError ||
                        !quote ||
                        qLoading ||
                        !bothSelected ||
                        !vehicleId ||
                        !selectedBookingModeEnabled ||
                        (!allowImmediateBooking && !allowScheduledBooking) ||
                        bookingLoading
                          ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                          : 'bg-amber-400 text-slate-950 shadow-md hover:shadow-lg hover:bg-amber-300'
                      }`}
                    >
                      {bookingLoading ? (
                        <>
                          <div className="animate-spin rounded-full h-5 w-5 border-2 border-white border-t-transparent"></div>
                          {t('book.creating_booking')}
                        </>
                      ) : (
                        <>
                          <span>✅</span>
                          {t('book.confirm_booking')}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Price & map card */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm lg:sticky lg:top-24">
            <div className="px-4 sm:px-6 py-5 sm:py-6">
              <div className="flex items-center justify-between gap-3 mb-4">
                <div>
                  <div className="text-xs uppercase tracking-wide text-slate-500 font-semibold">
                    {t('book.estimated_price')}
                  </div>
                  <div className="mt-2">
                    {quote && quote.discountAmount && quote.discountAmount > 0 ? (
                      <div className="flex flex-col gap-1">
                        <div className="text-slate-500 line-through text-lg">
                          {formatDKK(quote.originalPrice || quote.price)}
                        </div>
                        <div className="text-3xl md:text-4xl font-extrabold text-green-600">
                          {formatDKK(quote.price)}
                        </div>
                        <div className="text-xs bg-green-100 text-green-700 px-2 py-1 rounded-full inline-block w-fit">
                          Save {formatDKK(quote.discountAmount)}
                        </div>
                      </div>
                    ) : (
                      <div className="text-3xl md:text-4xl font-extrabold text-slate-900">
                        {quote ? formatDKK(quote.price) : formatDKK(0)}
                      </div>
                    )}
                    {quote && (quote.trafficSurcharge ?? 0) > 0 && (
                      <div className="text-[11px] text-slate-500 mt-1">
                        {t('book.base_price')}: {formatDKK(quote.basePrice ?? 0)} + {t('book.traffic_surcharge')}: {formatDKK(quote.trafficSurcharge ?? 0)}
                      </div>
                    )}
                  </div>
                </div>
                <div className="hidden sm:flex items-center justify-center w-12 h-12 rounded-2xl bg-amber-400 text-slate-950 shadow-md">
                  <span className="text-xl">{vehicleEmoji}</span>
                </div>
              </div>

              <div className="text-xs sm:text-sm text-slate-600">
                {quote ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-slate-100 text-slate-700">
                      <span>📍</span>
                      ~{quote.distanceKm?.toFixed?.(2)} km
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-slate-100 text-slate-700">
                      <span>⏱️</span>
                      ~{quote.durationMin} min
                    </span>
                  </div>
                ) : (
                  <p className="text-slate-500">
                    {t('book.select_addresses')}
                  </p>
                )}
              </div>

              {/* WhatsApp booking */}
              <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 p-5 text-center">
                <div className="mb-4 flex items-center justify-center gap-3">
                  <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#25D366]/15 text-[#25D366]">
                    <WhatsAppIcon className="h-5 w-5" />
                  </span>
                  <div className="text-left">
                    <p className="text-sm font-bold text-slate-900">{t('book.wa_title')}</p>
                    <p className="text-xs text-slate-500">{t('book.wa_subtitle')}</p>
                  </div>
                </div>
                <div className="mx-auto w-fit rounded-xl bg-white p-2.5 shadow-sm">
                  <WhatsAppQR value="https://wa.me/4522264449" size={140} />
                </div>
                <p className="mt-3 text-xs text-slate-500">{t('book.wa_desc')}</p>
                <a
                  href="https://wa.me/4522264449"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-4 flex items-center justify-center gap-2 rounded-xl bg-[#25D366] px-5 py-3 text-sm font-bold text-white shadow-sm transition-all duration-300 hover:-translate-y-0.5 hover:bg-[#1ebe5d]"
                >
                  <WhatsAppIcon className="h-4 w-4" />
                  {t('book.wa_open')}
                </a>
              </div>

              {qLoading && (
                <div className="flex items-center justify-center gap-2 mt-3 text-amber-700 text-sm">
                  <div className="animate-spin rounded-full h-4 w-4 border-2 border-amber-400 border-t-transparent"></div>
                  {t('book.calculating_price')}
                </div>
              )}

              {qErr && (
                <div className="mt-3 px-3 py-2 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs sm:text-sm">
                  ⚠️ {qErr}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Save Favorite Modal */}
      {saveModal.open && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4">
          <div
            className="w-full max-w-md rounded-2xl border bg-white p-4 md:p-6 max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="grid gap-3">
              <h3 className="text-lg font-semibold text-slate-900">{t('book.save_favorite')}</h3>
              <Field label={t('book.favorite_label_placeholder')}>
                <input
                  value={saveModal.name}
                  onChange={e => setSaveModal(s => ({ ...s, name: e.target.value }))}
                  placeholder={t('book.favorite_label_placeholder')}
                  className="input"
                />
              </Field>
              <Field label={t('book.address')}>
                <input
                  value={saveModal.address}
                  onChange={e => setSaveModal(s => ({ ...s, address: e.target.value }))}
                  className="input"
                />
              </Field>
              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setSaveModal({ open: false, target: null, name: '', address: '' })}
                  className="btn-ghost"
                >
                  {t('book.cancel')}
                </button>
                <button onClick={saveFavorite} className="btn-primary">
                  {t('book.save')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pick Favorite Modal */}
      {pickModal.open && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4">
          <div
            className="w-full max-w-md rounded-2xl border bg-white p-4 md:p-6 max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="grid gap-3">
              <h3 className="text-lg font-semibold text-slate-900">{t('book.choose_favorite')}</h3>
              <div className="max-h-80 overflow-y-auto">
                {favorites.length === 0 && (
                  <div className="text-sm text-gray-600">
                    {t('book.no_favorites')}
                  </div>
                )}
                {favorites.length > 0 && (
                  <ul className="divide-y">
                    {favorites.map((f: FavItem) => (
                      <li key={f.id}>
                        <button
                          type="button"
                          onClick={() => applyFav(f, pickModal.target as FavApply)}
                          className="w-full text-left px-3 py-2 hover:bg-gray-50"
                        >
                          <div className="font-medium text-sm">{f.label}</div>
                          <div className="text-xs text-gray-600">{f.address}</div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex justify-end">
                <button
                  onClick={() => setPickModal({ open: false, target: null })}
                  className="btn-ghost"
                >
                  {t('book.close')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function WhatsAppIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
    </svg>
  );
}
