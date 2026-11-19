'use client';

import { useEffect, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import { loadLeaflet, addAutoThemeTiles, carImageIcon } from '@/lib/leaflet-map';

interface Vehicle {
  id: number;
  regNumber: string;
  lastLat: number | null;
  lastLon: number | null;
  lastLocationUpdate: Date | null;
  vehicleType: string;
  make: string;
  model: string;
  status: string;
  isOnline: boolean;
  isBusy: boolean;
}

export default function AdminMapPage() {
  const mapRef = useRef<any>(null);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchPlate, setSearchPlate] = useState('');
  const [mapInstance, setMapInstance] = useState<any>(null);
  const vehicleMarkersRef = useRef<Map<number, any>>(new Map());
  const previousLocationsRef = useRef<Map<string, {lat: number, lon: number}>>(new Map());

  // Initialize Leaflet map
  useEffect(() => {
    const initializeMap = async () => {
      if (typeof window === 'undefined' || mapInstance) return;

      try {
        const L = await loadLeaflet();

        // Check if map container already has a map
        const mapContainer = document.getElementById('admin-map');
        if (!mapContainer) return;

        // Create map centered on Denmark
        const map = L.map(mapContainer, {
          center: [56.2639, 9.5018], // Denmark center
          zoom: 7,
          zoomControl: true
        });

        addAutoThemeTiles(L, map);

        mapRef.current = map;
        setMapInstance(map);
      } catch (err) {
        console.error('admin-map: failed to create map', err);
      }
    };

    initializeMap();
  }, [mapInstance]);

  // Load vehicles
  useEffect(() => {
    const loadVehicles = async () => {
      try {
        const response = await fetch('/api/admin/vehicles/map');
        const data = await response.json();
        if (data.ok) {
          setVehicles(data.vehicles);
        }
      } catch (error) {
      } finally {
        setLoading(false);
      }
    };

    loadVehicles();
  }, []);

  // Update map markers when vehicles change
  useEffect(() => {
    if (!mapInstance) return;

    let cancelled = false;
    let L: any = null;

    const render = async () => {
      L = await loadLeaflet();
      if (cancelled || !mapRef.current) return;

      // Clear existing markers
      vehicleMarkersRef.current.forEach(marker => {
        marker.remove();
      });
      vehicleMarkersRef.current.clear();

      // Track first vehicle movement
      const firstVehicle = vehicles.find(v => v.lastLat && v.lastLon);
      if (firstVehicle) {
        const prevLocation = previousLocationsRef.current.get(firstVehicle.regNumber);
        if (prevLocation) {
          // Movement tracking logic can be kept for future use
        }
        previousLocationsRef.current.set(firstVehicle.regNumber, {
          lat: firstVehicle.lastLat!,
          lon: firstVehicle.lastLon!
        });
      }

      // Add new markers (fixed uniform size; zooming is done via the map's zoom buttons)
      const MARKER_SIZE = 67;
      vehicles.forEach(vehicle => {
        if (vehicle.lastLat && vehicle.lastLon) {
          const status = !vehicle.isOnline ? 'offline' : vehicle.isBusy ? 'busy' : 'online';

          const statusText = vehicle.isBusy ? 'Busy' : 'Available';
          const onlineText = vehicle.isOnline ? 'Online' : 'Offline';

          const marker = L.marker([vehicle.lastLat, vehicle.lastLon], {
            icon: carImageIcon(L, status as 'online' | 'busy' | 'offline', MARKER_SIZE),
            title: `${vehicle.make} ${vehicle.model} - ${vehicle.regNumber}`
          }).addTo(mapRef.current);

          marker.bindPopup(`
            <strong>${vehicle.make} ${vehicle.model}</strong><br>
            License: ${vehicle.regNumber}<br>
            Status: ${statusText}<br>
            Connection: ${onlineText}<br>
            Type: ${vehicle.vehicleType}
          `);

          vehicleMarkersRef.current.set(vehicle.id, marker);
        }
      });
    };

    render();

    return () => {
      cancelled = true;
    };
  }, [vehicles, mapInstance]);

  // Polling for real-time updates
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const interval = setInterval(async () => {
      try {
        const response = await fetch(`/api/admin/vehicles/map?t=${Date.now()}`);
        const data = await response.json();
        if (data.ok) {
          // Force update by creating new array
          const newVehicles = [...data.vehicles];
          setVehicles(newVehicles);
        }
      } catch (error) {
      }
    }, 10000); // Update every 10 seconds

    return () => {
      clearInterval(interval);
    };
  }, []);

  // Search for vehicle by license plate
  const handleSearch = () => {
    if (!searchPlate.trim() || !mapInstance) return;

    const vehicle = vehicles.find(v => v.regNumber.toLowerCase().includes(searchPlate.toLowerCase()));
    if (vehicle && vehicle.lastLat && vehicle.lastLon) {
      const marker = vehicleMarkersRef.current.get(vehicle.id);
      if (marker) {
        // Open popup and zoom to vehicle
        marker.openPopup();
        mapRef.current.setView([vehicle.lastLat, vehicle.lastLon], 15);
      }
    } else {
      alert('Vehicle not found or no location data');
    }
  };

  return (
    <div className="p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-gray-900">Vehicle Map</h1>
        <p className="text-gray-600">Real-time view of all vehicles in Denmark</p>
        <div className="mt-4 flex gap-2">
          <input
            type="text"
            placeholder="Search by license plate..."
            value={searchPlate}
            onChange={(e) => setSearchPlate(e.target.value)}
            onKeyPress={(e) => e.key === 'Enter' && handleSearch()}
            className="flex-1 px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            onClick={handleSearch}
            className="px-4 py-2 bg-blue-500 text-white rounded-md hover:bg-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            Search
          </button>
        </div>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 shadow-sm">
        <div className="p-4 border-b border-gray-200">
          <div className="flex items-center gap-4 text-sm">
             <div className="flex items-center gap-2">
               <div className="w-4 h-4 bg-green-500 rounded-full border-2 border-white shadow-sm"></div>
               <span>Available</span>
             </div>
             <div className="flex items-center gap-2">
               <div className="w-4 h-4 bg-yellow-500 rounded-full border-2 border-white shadow-sm"></div>
               <span>Busy</span>
             </div>
             <div className="flex items-center gap-2">
               <div className="w-3 h-3 bg-red-500 rounded-full"></div>
               <span>Offline</span>
             </div>
             <div className="ml-auto text-gray-500">
               {loading ? 'Loading...' : `${vehicles.length} vehicles`}
             </div>
           </div>
        </div>

        <div className="relative">
          <div
            id="admin-map"
            className="h-[600px] w-full rounded-b-lg"
          ></div>
          {/* Map legend overlay */}
          <div className="absolute bottom-4 left-4 z-[1000] bg-white/95 backdrop-blur rounded-lg shadow-md border border-gray-200 px-3 py-2 flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-gray-700">Legend</span>
            <div className="flex items-center gap-2 text-xs text-gray-700">
              <img src="/map-icons/car-online.png" alt="Available" className="w-5 h-5 object-contain" />
              <span>Available</span>
            </div>
            <div className="flex items-center gap-2 text-xs text-gray-700">
              <img src="/map-icons/car-busy.png" alt="Busy" className="w-5 h-5 object-contain" />
              <span>Busy</span>
            </div>
            <div className="flex items-center gap-2 text-xs text-gray-700">
              <img src="/map-icons/car-offline.jpg" alt="Offline" className="w-5 h-5 object-contain" />
              <span>Offline</span>
            </div>
          </div>
          {loading && (
            <div className="absolute inset-0 flex items-center justify-center bg-white bg-opacity-75 rounded-b-lg">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500"></div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}