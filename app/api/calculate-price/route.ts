import { NextRequest, NextResponse } from 'next/server';
import { computePrice } from '@/lib/price';
import { safeEstimateDistance } from '@/lib/geocode-safe';

interface CalculatePriceRequest {
  pickupLat: number;
  pickupLon: number;
  dropoffLat: number;
  dropoffLon: number;
  vehicleTypeId: number;
  pickupTime?: string;
}

export async function POST(request: NextRequest) {
  try {
    const body: CalculatePriceRequest = await request.json();
    const { pickupLat, pickupLon, dropoffLat, dropoffLon, vehicleTypeId, pickupTime } = body;

    if (!pickupLat || !pickupLon || !dropoffLat || !dropoffLon || !vehicleTypeId) {
      return NextResponse.json({
        ok: false,
        error: 'Missing required parameters: pickupLat, pickupLon, dropoffLat, dropoffLon, vehicleTypeId'
      }, { status: 400 });
    }

    // Get precise distance and duration using Google Distance Matrix with traffic.
    // For scheduled rides the future pickup time is passed so Google returns its
    // predicted traffic; for immediate rides it resolves to live traffic ("now").
    const departureTime = pickupTime ? new Date(pickupTime) : new Date();
    const result = await safeEstimateDistance(
      { lat: pickupLat, lon: pickupLon },
      { lat: dropoffLat, lon: dropoffLon },
      departureTime
    );

    if (!result) {
      return NextResponse.json({
        ok: false,
        error: 'Unable to calculate route distance and duration'
      }, { status: 400 });
    }

    const distanceKm = result.distanceKm;
    const durationMin = result.durationMin;

    // Calculate price using the pricing algorithm
    const pickupDateTime = pickupTime ? new Date(pickupTime) : new Date();
    const estimatedPrice = await computePrice(distanceKm, durationMin, pickupDateTime, vehicleTypeId);

    return NextResponse.json({
      ok: true,
      price: estimatedPrice,
      distanceKm: Math.round(distanceKm * 10) / 10,
      durationMin: Math.round(durationMin),
      currency: 'DKK'
    });

  } catch (error) {
    console.error('Error calculating price:', error);
    return NextResponse.json({
      ok: false,
      error: 'Internal server error during price calculation'
    }, { status: 500 });
  }
}