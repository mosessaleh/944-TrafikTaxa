const BASE = 'http://localhost:3000';

async function quote(pickup, dropoff, pickupCoords, dropoffCoords) {
  const res = await fetch(`${BASE}/api/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      pickupAddress: pickup,
      dropoffAddress: dropoff,
      pickupLat: pickupCoords?.lat ?? null,
      pickupLon: pickupCoords?.lon ?? null,
      dropoffLat: dropoffCoords?.lat ?? null,
      dropoffLon: dropoffCoords?.lon ?? null,
      when: new Date().toISOString(),
      vehicleTypeId: 1,
    }),
  });
  return res.json().catch(() => ({}));
}

(async () => {
  // 1) بلا إحداثيات (مرجع)
  const ref = await quote('Frederiksberg Hospital', 'Københavns Lufthavn');
  console.log('reference (no coords):', ref.ok, 'price=', ref.price, 'dist=', ref.distanceKm);

  // 2) إحداثيات مزيفة بعيدة (إسبيرغ ~ 250كم غرباً) — يجب أن يُتجاهل الانحراف
  const fake = await quote('Frederiksberg Hospital', 'Københavns Lufthavn', { lat: 55.47, lon: 8.45 }, { lat: 55.41, lon: 8.40 });
  console.log('fake far coords:      ', fake.ok, 'price=', fake.price, 'dist=', fake.distanceKm);

  // 3) إحداثيات معقولة قرب العنوان (مطار فعلي) — تُقبل
  const okCoords = await quote('Frederiksberg Hospital', 'Københavns Lufthavn', { lat: 55.6857, lon: 12.5329 }, { lat: 55.6180, lon: 12.6508 });
  console.log('plausible coords:     ', okCoords.ok, 'price=', okCoords.price, 'dist=', okCoords.distanceKm);

  const pass =
    ref.ok === true &&
    fake.ok === true &&
    // المزيف لا يخفض السعر: مسافة قريبة من المرجع (ترميز العنوان)
    Math.abs(fake.distanceKm - ref.distanceKm) < 3 &&
    okCoords.ok === true &&
    // الدبوس الصادق مقبول (مسافة واقعية لا تقارب المسافة المزيفة)
    okCoords.distanceKm > 0.1 &&
    Math.abs(okCoords.distanceKm - fake.distanceKm) > 3;
  console.log(pass ? 'PASS: الإحداثيات المزيفة لم تخفض السعر والدبوس الصادق مقبول' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
