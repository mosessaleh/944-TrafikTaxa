import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { calculateDistance, getDistanceAndDuration } from '@/lib/distance';
import { computePrice } from '@/lib/price';
import { getUserFromCookie } from '@/lib/auth';
import { getInternalApiKey } from '@/lib/internal-api';
import { getLiveLocationsController } from '@/lib/location-flush';

interface VehicleWithStatus {
  id: number;
  regNumber: string;
  lastLat: number | null;
  lastLon: number | null;
  lastLocationUpdate: Date | null;
  vehicleType: string | null;
  make: string;
  model: string;
  status: number;
  isBusy: boolean;
  estimatedExtraTime: number;
  etaMinutes: number | null;
  distance?: number;
}

interface OnlineDriver {
  id: number;
  car: string;
  currentRideId: number | null;
}

const INTERNAL_BASE_URL = 'http://localhost:3000';

// يستبدل مواقع MySQL (التي تُحفظ دورياً) بالمواقع الحية عند توفرها
// حتى تبقى خريطة العميل محدثة لحظياً دون لمس قاعدة البيانات.
async function hydrateWithLiveLocations(rows: any[], liveMap: Map<number, { lat: number; lng: number; ts: number }>, driverByRegNumber: Map<string, number>) {
  for (const row of rows) {
    const driverId = driverByRegNumber.get(row.regNumber);
    const live = driverId != null ? liveMap.get(driverId) : undefined;
    if (live) {
      row.lastLat = live.lat;
      row.lastLon = live.lng;
      row.lastLocationUpdate = new Date(live.ts);
    }
  }
  return rows;
}

export async function GET(request: Request) {
  try {
    // Requires an authenticated session: this endpoint exposes live driver
    // locations and license plates, so it must never be publicly accessible.
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const pickupLat = searchParams.get('pickupLat');
    const pickupLon = searchParams.get('pickupLon');
    const vehicleTypeId = searchParams.get('vehicleTypeId');
    const dropoffLat = searchParams.get('dropoffLat');
    const dropoffLon = searchParams.get('dropoffLon');

    // For testing - return empty array if no params
    if (!pickupLat && !pickupLon && !vehicleTypeId) {
      return NextResponse.json({
        ok: true,
        vehicles: [],
        strategyUsed: false
      });
    }

    // If strategy parameters are provided, use the vehicle selection strategy
    if (pickupLat && pickupLon && vehicleTypeId) {
      try {
      const strategyResponse = await fetch(
          `${INTERNAL_BASE_URL}/api/vehicle-selection`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-api-key': getInternalApiKey()
            },
            body: JSON.stringify({
              pickupLat: parseFloat(pickupLat),
              pickupLon: parseFloat(pickupLon),
              vehicleTypeId: parseInt(vehicleTypeId),
              maxVehicles: 3 // Same as booking to ensure consistency
            })
          }
        );

        if (strategyResponse.status === 403) {
          return NextResponse.json({
            ok: false,
            error: 'Vehicle selection strategy unavailable (internal authorization failed)'
          }, { status: 500 });
        }
        if (strategyResponse.ok) {
          const strategyData = await strategyResponse.json();
          if (strategyData.ok && strategyData.vehicles?.length > 0) {
            // Get full vehicle details for the selected vehicles
            const vehicles = await (prisma as any).comVehicles.findMany({
              where: {
                id: { in: strategyData.vehicles },
                lastLat: { not: null },
                lastLon: { not: null }
              },
              select: {
                id: true,
                regNumber: true,
                lastLat: true,
                lastLon: true,
                lastLocationUpdate: true,
                vehicleType: true,
                make: true,
                model: true,
                status: true
              }
            });

            const vehicleMap = new Map(vehicles.map((vehicle: any) => [Number(vehicle.id), vehicle]));
            const orderedVehicles = strategyData.vehicles
              .map((vehicleId: any) => vehicleMap.get(Number(vehicleId)))
              .filter(Boolean);

            // سائقو المركبات المختارة دفعة واحدة (بدل استعلام لكل مركبة)
            const regNumbers = orderedVehicles.map((v: any) => v.regNumber);
            const vehicleDrivers = await (prisma as any).comDriver.findMany({
              where: { car: { in: regNumbers } },
              select: { id: true, car: true, currentRideId: true }
            });
            const driverByCar = new Map<string, any>();
            for (const d of vehicleDrivers) driverByCar.set(d.car, d);

            // المواقع الحية للسائقين (ذاكرة العملية + Redis) — فورية وحديثة
            const liveLocations = getLiveLocationsController();
            const driverLiveMap = liveLocations
              ? await liveLocations.getLiveLocations(vehicleDrivers.map((d: any) => d.id))
              : new Map<number, any>();

            // Add driver information and busy status
            const vehiclesWithStatus = await Promise.all(orderedVehicles.map(async (vehicle: any) => {
              const driver = driverByCar.get(vehicle.regNumber);

              // موقع حي فوري بدلاً من آخر حفظ دوري في MySQL
              const live = driver ? driverLiveMap.get(driver.id) : undefined;
              if (live) {
                vehicle.lastLat = live.lat;
                vehicle.lastLon = live.lng;
                vehicle.lastLocationUpdate = new Date(live.ts);
              }

              // Calculate ETA from pickup location using Google Maps API
              let etaMinutes = 0;
              if (vehicle.lastLat && vehicle.lastLon && pickupLat && pickupLon) {
                const distanceResults = await getDistanceAndDuration(
                  [{ lat: vehicle.lastLat, lng: vehicle.lastLon }],
                  [{ lat: parseFloat(pickupLat), lng: parseFloat(pickupLon) }]
                );
                const distanceData = distanceResults[0];
                if (distanceData) {
                  etaMinutes = Math.ceil(distanceData.duration);
                } else {
                  // Fallback to simple calculation
                  const distance = calculateDistance(
                    vehicle.lastLat,
                    vehicle.lastLon,
                    parseFloat(pickupLat),
                    parseFloat(pickupLon)
                  );
                  const averageSpeedKmh = 30;
                  etaMinutes = Math.ceil((distance / averageSpeedKmh) * 60);
                }
              }

              return {
                ...vehicle,
                isBusy: driver ? driver.currentRideId !== null : false,
                estimatedExtraTime: 0, // Strategy already accounts for this
                etaMinutes
              };
            }));

            // Return vehicles in the order provided by the strategy (don't re-sort by distance)
            // The vehicle-selection API already provides the optimal order
            return NextResponse.json({
              ok: true,
              vehicles: vehiclesWithStatus,
              strategyUsed: true
            });
          }
        }
      } catch (strategyError) {
        console.error('Strategy API failed, cannot provide vehicles without strategy:', strategyError);
        return NextResponse.json({
          ok: false,
          error: 'Vehicle selection strategy unavailable'
        }, { status: 500 });
      }
    }

    // Fallback/Map display: Get all online drivers with their car assignments
    const onlineDrivers = await prisma.comDriver.findMany({
      where: {
        isOnline: true,
        isActive: true,
        car: { not: null }
      },
      select: {
        id: true,
        car: true,
        currentRideId: true
      }
    }) as OnlineDriver[];

    if (onlineDrivers.length === 0) {
      // Do not fabricate mock vehicles in production
      if (process.env.NODE_ENV !== 'development') {
        return NextResponse.json({ ok: true, vehicles: [], strategyUsed: false });
      }
      // Return mock vehicles for testing when no real vehicles exist (dev only)
      const mockVehicles = [
        {
          id: 1,
          regNumber: 'TEST-001',
          lastLat: 55.6761,
          lastLon: 12.5683,
          lastLocationUpdate: new Date(),
          vehicleType: 'SEDAN5',
          make: 'Test',
          model: 'Car',
          status: 1,
          isBusy: false,
          estimatedExtraTime: 0,
          etaMinutes: 5
        },
        {
          id: 2,
          regNumber: 'TEST-002',
          lastLat: 55.6861,
          lastLon: 12.5783,
          lastLocationUpdate: new Date(),
          vehicleType: 'VAN',
          make: 'Test',
          model: 'Van',
          status: 1,
          isBusy: true,
          estimatedExtraTime: 15,
          etaMinutes: 20
        }
      ];
      return NextResponse.json({
        ok: true,
        vehicles: mockVehicles,
        strategyUsed: false,
        mockData: true
      });
    }

    const carPlates = onlineDrivers.map((d: OnlineDriver) => d.car).filter((car): car is string => car !== null);

    // Get vehicles with location data
    let vehicles: any[];
    try {
      vehicles = await prisma.comVehicles.findMany({
        where: {
          regNumber: { in: carPlates },
          lastLat: { not: null },
          lastLon: { not: null }
        },
        select: {
          id: true,
          regNumber: true,
          lastLat: true,
          lastLon: true,
          lastLocationUpdate: true,
          vehicleType: true,
          make: true,
          model: true,
          status: true
        }
      });
    } catch (vehicleError) {
      console.error('Error fetching vehicles:', vehicleError);
      return NextResponse.json({ ok: true, vehicles: [] });
    }

    // المواقع الحية للسائقين المتصلين (ذاكرة العملية + Redis) لخريطة حديثة
    const liveLocations = getLiveLocationsController();
    const liveByDriverId = liveLocations
      ? await liveLocations.getLiveLocations(onlineDrivers.map((d: OnlineDriver) => d.id))
      : new Map<number, any>();
    const driverByCar = new Map<string, OnlineDriver>();
    for (const d of onlineDrivers) driverByCar.set(d.car, d);

    // Add busy status and basic ETA calculation
    const vehiclesWithStatus: VehicleWithStatus[] = vehicles.map((vehicle: any) => {
      const driver = driverByCar.get(vehicle.regNumber);
      const isBusy = driver ? driver.currentRideId !== null : false;

      // موقع حي فوري بدلاً من آخر حفظ دوري في MySQL
      const live = driver ? liveByDriverId.get(driver.id) : undefined;
      if (live) {
        vehicle.lastLat = live.lat;
        vehicle.lastLon = live.lng;
        vehicle.lastLocationUpdate = new Date(live.ts);
      }

      // Calculate basic ETA if pickup location is provided (even without strategy)
      let etaMinutes = 0;
      if (vehicle.lastLat && vehicle.lastLon && pickupLat && pickupLon) {
        const distance = calculateDistance(
          vehicle.lastLat,
          vehicle.lastLon,
          parseFloat(pickupLat),
          parseFloat(pickupLon)
        );
        // Basic calculation for map display
        const averageSpeedKmh = 30;
        etaMinutes = Math.ceil((distance / averageSpeedKmh) * 60);
      }

      return {
        ...vehicle,
        isBusy,
        estimatedExtraTime: 0, // Not calculated without strategy
        etaMinutes
      };
    });

    // Filter out busy vehicles for display
    const availableVehicles = vehiclesWithStatus.filter(v => !v.isBusy);

    return NextResponse.json({
      ok: true,
      vehicles: availableVehicles,
      strategyUsed: false // Indicate this is not using smart selection
    });
  } catch (e: any) {
    console.error('Failed to fetch available vehicles:', e?.stack || e?.message || e);
    return NextResponse.json({ ok: false, error: 'Failed to fetch available vehicles' }, { status: 500 });
  }
}
