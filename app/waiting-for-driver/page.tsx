"use client";
import { Suspense, useEffect, useRef, useState, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import io, { Socket } from "socket.io-client";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type LatLng = { lat: number; lng: number };

interface BookingData {
  id: number | string;
  userId: number | string;
  driverId?: number | string | null;
  status: string;
  pickupAddress: string;
  dropoffAddress: string;
  stopAddress?: string | null;
  pickupTime: string;
  price: number;
  scheduled?: boolean;
  createdAt?: string;
  paymentMethod?: string | null;
  startLatLon?: [number, number] | LatLng | null;
  stopLatLon?: [number, number] | LatLng | null;
  driver?: DriverData | null;
}

interface DriverData {
  id?: number | string;
  firstName?: string;
  lastName?: string;
  name?: string;
  drFname?: string;
  drLname?: string;
  car?: string | null;
  drPhone?: string | null;
  rating?: number | null;
  lastLocation?: [number, number] | LatLng | null;
}

interface BookingUpdatePayload {
  bookingId: number | string;
  status: string;
  driverId?: number | string | null;
  driver?: DriverData | null;
  timestamp?: string;
}

interface DriverInfoUpdatePayload {
  bookingId: number | string;
  driverId?: number | string | null;
  driver?: DriverData | null;
  location?: LatLng | null;
  eta?: { timeMinutes?: number | null; distanceKm?: number | null } | null;
  timestamp?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function toLatLng(raw: [number, number] | LatLng | null | undefined): LatLng | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const lat = Number(raw[0]);
    const lng = Number(raw[1]);
    if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
    return { lat, lng };
  }
  const lat = Number(raw.lat);
  const lng = Number(raw.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return { lat, lng };
}

function normalizeDriver(d: DriverData | null | undefined): DriverData | null {
  if (!d) return null;
  return {
    ...d,
    name:
      d.name ||
      [d.firstName, d.lastName].filter(Boolean).join(" ") ||
      [d.drFname, d.drLname].filter(Boolean).join(" ") ||
      undefined,
    firstName: d.firstName || d.drFname,
    lastName: d.lastName || d.drLname,
    car: d.car || undefined,
  };
}

function statusLabel(status: string, hasDriver: boolean): string {
  switch (status) {
    case "PENDING":
      return "Booking received — searching for a driver...";
    case "PROGRESSING":
      return "Processing your booking...";
    case "CONFIRMED":
      return hasDriver ? "Driver assigned — waiting for acceptance..." : "Searching for a driver...";
    case "DISPATCHED":
    case "ACCEPTED":
      return "Driver is on the way!";
    case "ONGOING":
    case "IN_PROGRESS":
      return "Driver is arriving at your pickup location...";
    case "COMPLETED":
      return "Ride completed";
    case "CANCELED":
      return "Ride canceled";
    case "REFUNDING":
      return "Processing your refund...";
    case "REFUNDED":
      return "Ride refunded";
    default:
      return "Updating booking...";
  }
}

// ---------------------------------------------------------------------------
// Page content
// ---------------------------------------------------------------------------
function WaitingForDriverContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const bookingId = searchParams.get("bookingId");

  const [booking, setBooking] = useState<BookingData | null>(null);
  const [driver, setDriver] = useState<DriverData | null>(null);
  const [driverLocation, setDriverLocation] = useState<LatLng | null>(null);
  const [eta, setEta] = useState<{ timeMinutes?: number | null; distanceKm?: number | null } | null>(null);
  const [status, setStatus] = useState<string>("PENDING");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [mapError, setMapError] = useState(false);
  const [connected, setConnected] = useState(false);
  const [now, setNow] = useState<number>(Date.now());
  const [canceling, setCanceling] = useState(false);

  // Refs (mutable state mirrors, to avoid stale closures inside socket callbacks)
  const mapRef = useRef<any>(null);
  const driverMarkerRef = useRef<any>(null);
  const passengerMarkerRef = useRef<any>(null);
  const stopMarkerRef = useRef<any>(null);
  const routeRendererRef = useRef<any>(null);
  const socketRef = useRef<Socket | null>(null);
  const bookingRef = useRef<BookingData | null>(null);
  const driverRef = useRef<DriverData | null>(null);
  const driverLocationRef = useRef<LatLng | null>(null);
  const etaRef = useRef<any>(null);
  const mapInitPromiseRef = useRef<Promise<void> | null>(null);
  const hasFitBoundsRef = useRef(false);

  useEffect(() => { bookingRef.current = booking; }, [booking]);
  useEffect(() => { driverRef.current = driver; }, [driver]);
  useEffect(() => { driverLocationRef.current = driverLocation; }, [driverLocation]);
  useEffect(() => { etaRef.current = eta; }, [eta]);

  // 1-second tick (used for the immediate-cancel countdown window)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // -------------------------------------------------------------------------
  // Google Maps
  // -------------------------------------------------------------------------
  const ensureMap = useCallback((): Promise<void> => {
    if (mapInitPromiseRef.current) return mapInitPromiseRef.current;

    mapInitPromiseRef.current = new Promise<void>((resolve) => {
      const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
      const container = document.getElementById("waiting-map");
      if (!apiKey || !container) {
        setMapError(true);
        resolve();
        return;
      }

      const onReady = () => {
        const google = (window as any).google;
        if (!google?.maps || mapRef.current) {
          resolve();
          return;
        }
        try {
          const map = new google.maps.Map(container, {
            center: { lat: 56.2639, lng: 9.5018 },
            zoom: 7,
            mapTypeControl: false,
            streetViewControl: false,
            fullscreenControl: false,
          });
          mapRef.current = map;
        } catch (err) {
          console.error("waiting-for-driver: failed to create map", err);
          setMapError(true);
        }
        resolve();
      };

      if ((window as any).google?.maps) {
        onReady();
      } else {
        const script = document.createElement("script");
        script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&libraries=places&language=da`;
        script.async = true;
        script.onload = () => onReady();
        script.onerror = () => {
          console.error("waiting-for-driver: failed to load Google Maps");
          setMapError(true);
          resolve();
        };
        document.head.appendChild(script);
      }
    });

    return mapInitPromiseRef.current;
  }, []);
  const drawRoute = useCallback((from: LatLng) => {
    const google = (window as any).google;
    const map = mapRef.current;
    const b = bookingRef.current;
    if (!google?.maps || !map) return;

    const pickup = toLatLng(b?.startLatLon as any);
    if (!pickup) return;

    const stop = toLatLng(b?.stopLatLon as any);

    // Draw driver marker
    if (!driverMarkerRef.current) {
      driverMarkerRef.current = new google.maps.Marker({
        position: from,
        map,
        icon: {
          url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
            `<svg width="40" height="40" viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="18" fill="white" stroke="black" stroke-width="2"/><path d="M8 15l4-8h16l4 8v12a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2v-2H12v2a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V15z" fill="#22c55e"/><circle cx="12" cy="22" r="2" fill="white"/><circle cx="28" cy="22" r="2" fill="white"/></svg>`
          ),
          scaledSize: new google.maps.Size(40, 40),
          anchor: new google.maps.Point(20, 20),
        },
        title: "Driver",
      });
    } else {
      driverMarkerRef.current.setPosition(from);
    }

    // Draw pickup marker
    if (!passengerMarkerRef.current) {
      passengerMarkerRef.current = new google.maps.Marker({
        position: pickup,
        map,
        icon: {
          url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
            `<svg width="30" height="30" viewBox="0 0 30 30" xmlns="http://www.w3.org/2000/svg"><circle cx="15" cy="15" r="14" fill="white" stroke="black" stroke-width="2"/><circle cx="15" cy="10" r="4" fill="#3b82f6"/><path d="M8 25c0-5 7-8 7-8s7 3 7 8" fill="#3b82f6"/></svg>`
          ),
          scaledSize: new google.maps.Size(30, 30),
          anchor: new google.maps.Point(15, 15),
        },
        title: "Pickup location",
      });
    }

    // Draw stop marker
    if (stop && !stopMarkerRef.current) {
      stopMarkerRef.current = new google.maps.Marker({
        position: stop,
        map,
        icon: {
          url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(
            `<svg width="28" height="28" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg"><circle cx="14" cy="14" r="13" fill="white" stroke="black" stroke-width="2"/><circle cx="14" cy="14" r="5" fill="#f59e0b"/></svg>`
          ),
          scaledSize: new google.maps.Size(28, 28),
          anchor: new google.maps.Point(14, 14),
        },
        title: "Stop location",
      });
    }

    // Draw route (driver -> pickup, via stop if present)
    if (!routeRendererRef.current) {
      routeRendererRef.current = new google.maps.DirectionsRenderer({
        map,
        suppressMarkers: true,
        polylineOptions: { strokeColor: "#3b82f6", strokeWeight: 4 },
      });
    }

    const directionsService = new google.maps.DirectionsService();
    const request: any = {
      origin: from,
      destination: pickup,
      travelMode: google.maps.TravelMode.DRIVING,
    };
    if (stop) request.waypoints = [{ location: stop, stopover: true }];

    directionsService.route(request, (result: any, dirStatus: any) => {
      if (dirStatus === google.maps.DirectionsStatus.OK && routeRendererRef.current) {
        routeRendererRef.current.setDirections(result);
      }
    });

    // Fit bounds only on the first draw so live updates don't keep re-zooming the map.
    if (!hasFitBoundsRef.current) {
      const bounds = new google.maps.LatLngBounds();
      bounds.extend(from);
      bounds.extend(pickup);
      if (stop) bounds.extend(stop);
      map.fitBounds(bounds);
      hasFitBoundsRef.current = true;
    }
  }, []);

  const refreshMap = useCallback(async () => {
    const loc = driverLocationRef.current;
    if (!loc) return;
    await ensureMap();
    drawRoute(loc);
  }, [ensureMap, drawRoute]);

  // -------------------------------------------------------------------------
  // Booking loading + socket
  // -------------------------------------------------------------------------
  const applyBooking = useCallback((data: any) => {
    const b: BookingData = data.ride || data;
    if (!b || !b.id) return;
    setBooking(b);
    setStatus(b.status || "PENDING");

    const d = normalizeDriver(b.driver);
    if (d) {
      setDriver(d);
      const loc = toLatLng(d.lastLocation as any);
      if (loc) setDriverLocation(loc);
    }

    if (["COMPLETED", "CANCELED", "REFUNDED"].includes(b.status)) {
      setTimeout(() => router.push("/bookings"), 1500);
    }
  }, [router]);

  const loadBooking = useCallback(async () => {
    if (!bookingId) return;
    try {
      const res = await fetch(`/api/bookings/${bookingId}`, { credentials: "include" });
      if (res.status === 401) {
        router.push("/login?redirect=" + encodeURIComponent(window.location.pathname + window.location.search));
        return;
      }
      if (res.status === 404) {
        router.push("/404");
        return;
      }
      if (!res.ok) throw new Error("Failed to load booking");
      const data = await res.json();
      applyBooking(data);
    } catch (err) {
      console.error("waiting-for-driver: failed to load booking", err);
      setError("Failed to load booking details. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [bookingId, router, applyBooking]);

  const handleBookingUpdate = useCallback((payload: BookingUpdatePayload) => {
    if (String(payload.bookingId) !== String(bookingId)) return;
    const s = payload.status;

    if (s === "COMPLETED") {
      setStatus(s);
      setTimeout(() => router.push("/bookings"), 1500);
      return;
    }
    if (s === "CANCELED" || s === "REFUNDED") {
      setStatus(s);
      setTimeout(() => router.push("/bookings"), 1500);
      return;
    }

    setStatus(s);

    // A driver was assigned or the status changed meaningfully -> refetch full booking.
    if (s === "DISPATCHED" || s === "ACCEPTED" || s === "ONGOING" || s === "IN_PROGRESS" || s === "CONFIRMED") {
      loadBooking();
    }
  }, [bookingId, router, loadBooking]);

  const handleDriverInfoUpdate = useCallback((payload: DriverInfoUpdatePayload) => {
    if (String(payload.bookingId) !== String(bookingId)) return;

    if (payload.driver) {
      const d = normalizeDriver(payload.driver);
      if (d) setDriver((prev) => ({ ...prev, ...d }));
    }
    if (payload.location) {
      const loc = toLatLng(payload.location);
      if (loc) {
        setDriverLocation(loc);
      }
    }
    if (payload.eta) {
      setEta(payload.eta);
    }
  }, [bookingId]);

  const connectSocket = useCallback(async () => {
    if (!bookingId) return;
    try {
      const tokenRes = await fetch("/api/socket-token", { credentials: "include" });
      if (!tokenRes.ok) {
        console.warn("waiting-for-driver: could not get socket token");
        return;
      }
      const { token } = await tokenRes.json();
      if (!token) return;

      const socketUrl = process.env.NEXT_PUBLIC_SOCKET_URL || window.location.origin;
      const socket = io(socketUrl, { auth: { token } });
      socketRef.current = socket;

      socket.on("connect", () => {
        setConnected(true);
        socket.emit("joinBooking", { bookingId });
      });

      socket.on("bookingUpdate", handleBookingUpdate);
      socket.on("driverInfoUpdate", handleDriverInfoUpdate);

      socket.on("connect_error", (err) => {
        console.error("waiting-for-driver: socket connection error", err);
        setConnected(false);
      });

      socket.on("disconnect", () => setConnected(false));
    } catch (err) {
      console.error("waiting-for-driver: failed to connect socket", err);
    }
  }, [bookingId, handleBookingUpdate, handleDriverInfoUpdate]);

  // Initial load
  useEffect(() => {
    if (!bookingId) {
      router.replace("/");
      return;
    }
    loadBooking();
    connectSocket();
  }, [bookingId, router, loadBooking, connectSocket]);

  // Polling fallback (in case the socket drops)
  useEffect(() => {
    if (!bookingId) return;
    const t = setInterval(() => {
      loadBooking();
    }, 15000);
    return () => clearInterval(t);
  }, [bookingId, loadBooking]);

  // Initialize map when a driver location becomes available
  useEffect(() => {
    if (driverLocation) {
      refreshMap().catch((err) => console.error("waiting-for-driver: map refresh failed", err));
    }
  }, [driverLocation?.lat, driverLocation?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cleanup
  useEffect(() => {
    return () => {
      if (socketRef.current) socketRef.current.disconnect();
    };
  }, []);

  // -------------------------------------------------------------------------
  // Cancel
  // -------------------------------------------------------------------------
  const cancelInfo = (() => {
    if (!booking) return { canCancel: false, remainingSeconds: null, note: null as string | null };
    const st = booking.status;
    if (["COMPLETED", "CANCELED", "REFUNDED", "REFUNDING"].includes(st)) {
      return { canCancel: false, remainingSeconds: null, note: null };
    }
    if (st === "DISPATCHED" || st === "ONGOING" || st === "IN_PROGRESS" || st === "ACCEPTED") {
      return { canCancel: false, remainingSeconds: null, note: "Driver already assigned — contact support to cancel." };
    }

    if (booking.scheduled) {
      const pickup = new Date(booking.pickupTime).getTime();
      const diffMin = (pickup - now) / 60000;
      if (diffMin <= 0) {
        return { canCancel: false, remainingSeconds: null, note: "Pickup time has passed." };
      }
      if (diffMin <= 30) {
        return { canCancel: true, remainingSeconds: null, note: "Canceling within 30 minutes of pickup incurs a 50 DKK fee." };
      }
      return { canCancel: true, remainingSeconds: null, note: "Free cancellation before pickup." };
    }

    // Immediate ride: cancel only within the first 3 minutes of booking.
    const createdAt = booking.createdAt ? new Date(booking.createdAt).getTime() : null;
    if (!createdAt) return { canCancel: false, remainingSeconds: null, note: null };
    const remaining = Math.floor((createdAt + 180000 - now) / 1000);
    if (remaining > 0) {
      return { canCancel: true, remainingSeconds: remaining, note: null };
    }
    return { canCancel: false, remainingSeconds: null, note: "More than 3 minutes have passed — please contact support to cancel." };
  })();

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  const handleCancelBooking = async () => {
    if (!bookingId || canceling) return;
    setCanceling(true);
    setError(null);
    try {
      let csrfToken = "";
      try {
        const csrfRes = await fetch("/api/csrf", { credentials: "include" });
        const csrfData = await csrfRes.json();
        csrfToken = csrfData.csrfToken || "";
      } catch (e) { /* ignore */ }

      const res = await fetch(`/api/bookings/${bookingId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrfToken },
        credentials: "include",
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        router.push("/bookings");
      } else {
        setError(data.error || "Failed to cancel booking. Please contact support.");
      }
    } catch (err) {
      console.error("waiting-for-driver: cancel failed", err);
      setError("Error canceling booking. Please contact support.");
    } finally {
      setCanceling(false);
    }
  };

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
      </div>
    );
  }

  if (error && !booking) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-2xl shadow-lg p-6 text-center">
          <div className="text-red-500 text-lg font-semibold mb-4">Error</div>
          <p className="text-gray-600">{error}</p>
          <button onClick={() => router.push("/")} className="mt-4 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600">
            Go Home
          </button>
        </div>
      </div>
    );
  }

  if (!booking) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-2xl shadow-lg p-6 text-center">
          <p className="text-gray-600">Booking not found.</p>
          <button onClick={() => router.push("/")} className="mt-4 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600">
            Go Home
          </button>
        </div>
      </div>
    );
  }

  const hasDriver = Boolean(driver);
  const showMap = hasDriver || Boolean(driverLocation);

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-white rounded-2xl shadow-lg overflow-hidden">
        {/* Booking details */}
        <div className="p-6 border-b border-gray-200">
          <div className="flex items-center justify-between mb-4">
            <h1 className="text-xl font-bold text-gray-900">Booking #{booking.id}</h1>
            <span className={`text-xs px-2 py-1 rounded-full ${connected ? "bg-green-50 text-green-600" : "bg-gray-100 text-gray-500"}`}>
              {connected ? "● Live" : "○ Reconnecting..."}
            </span>
          </div>
          <div className="space-y-2 text-sm text-gray-600">
            <div className="flex justify-between">
              <span className="text-gray-400">From:</span>
              <span className="font-medium text-right">{booking.pickupAddress}</span>
            </div>
            {booking.stopAddress && (
              <div className="flex justify-between">
                <span className="text-gray-400">Stop:</span>
                <span className="font-medium text-right">{booking.stopAddress}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-gray-400">To:</span>
              <span className="font-medium text-right">{booking.dropoffAddress}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Time:</span>
              <span className="font-medium">{new Date(booking.pickupTime).toLocaleString()}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Price:</span>
              <span className="font-medium">{booking.price} DKK</span>
            </div>
          </div>
        </div>

        {/* Driver info + map */}
        {hasDriver && (
          <>
            <div className="border-t border-gray-200 p-4 flex items-center gap-4">
              <div className="w-14 h-14 bg-gray-200 rounded-full flex items-center justify-center text-2xl shrink-0">
                👤
              </div>
              <div className="min-w-0">
                <h3 className="text-lg font-semibold text-gray-900 truncate">{driver?.name || "Your driver"}</h3>
                {driver?.car && <p className="text-sm text-gray-600">Vehicle: {driver.car}</p>}
                {driver?.drPhone && <p className="text-sm text-gray-600">Phone: {driver.drPhone}</p>}
              </div>
              {eta?.timeMinutes != null && (
                <div className="ml-auto text-right shrink-0">
                  <div className="text-2xl font-bold text-blue-600">{eta.timeMinutes} min</div>
                  {eta.distanceKm != null && <div className="text-xs text-gray-500">{eta.distanceKm} km away</div>}
                </div>
              )}
            </div>

            {showMap && (
              <div className="border-t border-gray-200">
                {mapError ? (
                  <div className="h-56 w-full bg-gray-100 flex items-center justify-center text-gray-500">
                    Map unavailable — driver tracking still active
                  </div>
                ) : (
                  <div id="waiting-map" className="h-56 w-full bg-gray-100" />
                )}
              </div>
            )}
          </>
        )}

        {/* Status + actions */}
        <div className="p-6 text-center border-t border-gray-200">
          <div className="mb-4">
            {!hasDriver && (
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500 mx-auto mb-4"></div>
            )}
            <p className="text-lg font-medium text-gray-900">{statusLabel(status, hasDriver)}</p>
            {connected && <p className="text-xs text-gray-400 mt-1">You will be notified automatically of any update.</p>}
          </div>

          {error && (
            <div className="mb-4 p-3 bg-red-50 text-red-700 text-sm rounded-lg">{error}</div>
          )}

          <div className="mt-6">
            {cancelInfo.canCancel ? (
              <>
                <button
                  onClick={handleCancelBooking}
                  disabled={canceling}
                  className="w-full py-3 px-6 rounded-xl font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors"
                >
                  {canceling ? "Canceling..." : "Cancel booking"}
                </button>
                {cancelInfo.remainingSeconds != null && cancelInfo.remainingSeconds > 0 && (
                  <p className="text-sm text-gray-500 mt-2">You can cancel within the next {formatTime(cancelInfo.remainingSeconds)}.</p>
                )}
              </>
            ) : (
              <button
                disabled
                className="w-full py-3 px-6 rounded-xl font-semibold bg-gray-200 text-gray-400 cursor-not-allowed"
              >
                Cancel unavailable
              </button>
            )}
            {cancelInfo.note && <p className="text-sm text-gray-500 mt-2">{cancelInfo.note}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}

function WaitingForDriverFallback() {
  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
    </div>
  );
}

export default function WaitingForDriverPage() {
  return (
    <Suspense fallback={<WaitingForDriverFallback />}>
      <WaitingForDriverContent />
    </Suspense>
  );
}
