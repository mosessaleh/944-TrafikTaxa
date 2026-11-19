// =============================================================================
// test-event-flush.js — فحص الحفظ الفوري عند الأحداث المهمة عبر المسار الحقيقي
// -----------------------------------------------------------------------------
// 1) يتصل السائق عبر Socket.IO ويرسل تحديث موقع (المسار الحقيقي)
// 2) يستدعي PUT /api/driver/rides/:id/status (PICKED_UP ثم COMPLETED)
// 3) يتحقق من أن آخر موقع حي حُفظ فوراً في MySQL عند كل حدث
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const BASE = process.env.LOAD_TEST_URL || 'http://localhost:3100';
const SECRET = process.env.LOAD_TEST_SECRET;
const RIDE_ID = parseInt(process.env.LOAD_TEST_RIDE_ID || '3', 10);
const DRIVER_ID = parseInt(process.env.LOAD_TEST_DRIVER_ID || '3', 10);

if (!DB_URL || !SECRET) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL و LOAD_TEST_SECRET');
  process.exit(1);
}

const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });

async function main() {
  const driver = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { car: true, currentRideId: true } });
  const vehicle = await prisma.comVehicles.findFirst({ where: { regNumber: driver.car }, select: { lastLocationUpdate: true } });
  const before = vehicle.lastLocationUpdate;
  console.log(`قبل الحدث: lastLocationUpdate = ${before.toISOString()} (currentRideId=${driver.currentRideId})`);

  // 1) اتصال السائق وإرسال موقع حي (المسار الحقيقي)
  const token = jwt.sign({ driverId: DRIVER_ID, id: DRIVER_ID, type: 'driver' }, SECRET, { algorithm: 'HS256' });
  const socket = io(BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 10000 });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('socket timeout')), 10000);
    socket.on('connect', () => {
      socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.68, lng: 12.59 } });
      resolve();
      clearTimeout(timeout);
    });
    socket.on('connect_error', (e) => { clearTimeout(timeout); reject(new Error(e.message)); });
  });

  await new Promise((r) => setTimeout(r, 1000));
  await new Promise((resolve) => {
    socket.emit('updateLocation', { driverId: DRIVER_ID, location: { lat: 55.681, lng: 12.591 } }, () => resolve());
  });
  await new Promise((r) => setTimeout(r, 1500));
  console.log('متصل وأرسل موقعاً حياً ✓');

  async function callStatus(status) {
    const res = await fetch(`${BASE}/api/driver/rides/${RIDE_ID}/status`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    });
    const body = await res.json().catch(() => ({}));
    console.log(`PUT status=${status} → HTTP ${res.status} ok=${body.ok} error=${body.error || '-'}`);
    return res.ok;
  }

  // 2) أحداث الرحلة
  const pickedOk = await callStatus('PICKED_UP');
  await new Promise((r) => setTimeout(r, 2000));
  const mid = await prisma.comVehicles.findFirst({ where: { regNumber: driver.car }, select: { lastLocationUpdate: true } });
  const midDelta = mid.lastLocationUpdate - before;
  console.log(`بعد PICKED_UP: ${mid.lastLocationUpdate.toISOString()} → ${pickedOk && midDelta > 0 ? `حُفظ فوراً (${Math.round(midDelta / 1000)} ث) ✓` : 'لم يُحفظ ✗'}`);

  const doneOk = await callStatus('COMPLETED');
  await new Promise((r) => setTimeout(r, 2000));
  const after = await prisma.comVehicles.findFirst({ where: { regNumber: driver.car }, select: { lastLocationUpdate: true } });
  const finalDelta = after.lastLocationUpdate - mid.lastLocationUpdate;
  console.log(`بعد COMPLETED: ${after.lastLocationUpdate.toISOString()} → ${doneOk && finalDelta > 0 ? `حُفظ فوراً (${Math.round(finalDelta / 1000)} ث) ✓` : 'لم يُحفظ ✗'}`);

  const rideAfter = await prisma.ride.findUnique({ where: { id: RIDE_ID }, select: { status: true } });
  const driverAfter = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true, isBusy: true } });
  console.log(`رحلة ${RIDE_ID}: status=${rideAfter.status} | سائق ${DRIVER_ID}: currentRideId=${driverAfter.currentRideId} isBusy=${driverAfter.isBusy}`);

  socket.disconnect();
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('فشل:', err.message);
  process.exit(1);
});
