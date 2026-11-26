// =============================================================================
// DriverStatusMonitor — مراقبة حالة السائقين المتصلين
// -----------------------------------------------------------------------------
// - يقرأ حالة السائقين المتصلين فقط (بدلاً من كل السائقين في قاعدة البيانات).
// - يرسل تحديث driverStatusUpdate فقط عند تغيّر الحالة (كما يصل اليوم للعميل).
// - يحدّث سياق السائق في connectedDrivers/liveLocations (سيارة، رحلة حالية،
//   بيانات العرض) حتى لا يقرأ معالج updateLocation قاعدة البيانات كل مرة.
// =============================================================================

class DriverStatusMonitor {
  constructor(io, prisma, connectedDrivers, liveLocations) {
    this.io = io;
    this.prisma = prisma;
    this.connectedDrivers = connectedDrivers;
    this.liveLocations = liveLocations;
    this.isRunning = false;
    this.intervalId = null;
    // driverId -> بصمة الحالة السابقة (لمقارنة التغييرات)
    this.previousStates = new Map();
  }

  getPollIntervalMs() {
    const raw = Number(process.env.DRIVER_STATUS_POLL_INTERVAL_MS);
    if (Number.isFinite(raw) && raw >= 1000) return raw;
    return 5000;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    console.log(`Driver status monitor started (every ${this.getPollIntervalMs()}ms)`);

    this.intervalId = setInterval(() => this.checkForChanges(), this.getPollIntervalMs());
  }

  stop() {
    if (!this.isRunning) return;
    this.isRunning = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    console.log('Driver status monitor stopped');
  }

  stateFingerprint(driver) {
    return JSON.stringify({
      online: Boolean(driver.isOnline),
      busy: Boolean(driver.isBusy),
      ride: driver.currentRideId ?? null,
      accepted: driver.rideAccepted ?? null,
    });
  }

  async checkForChanges() {
    try {
      // السائقون المتصلون فقط — لا حاجة لقراءة قاعدة البيانات كاملة
      const connectedIds = Array.from(this.connectedDrivers.keys())
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0);

      if (connectedIds.length === 0) return;

      const drivers = await this.prisma.comDriver.findMany({
        where: { id: { in: connectedIds } },
        select: {
          id: true,
          isOnline: true,
          isBusy: true,
          currentRideId: true,
          rideAccepted: true,
          isActive: true,
          car: true,
          drFname: true,
          drLname: true,
          company: {
            select: { comStatus: true }
          }
        }
      });

      for (const driver of drivers) {
        // حساب معطل أو شركة معطلة: فصل الاتصالات القائمة فوراً حتى لا يستمر
        // سائق أُلغيت جلسته أو عُطّل حسابه في استقبال عروض أو أحداث.
        if (!driver.isActive || !driver.company?.comStatus) {
          if (this.io) {
            try {
              this.io.in(`driver_${driver.id}`).disconnectSockets(true);
            } catch (err) {
              console.error(`Failed to disconnect inactive driver ${driver.id}:`, err.message);
            }
          }
          continue;
        }

        // تحديث سياق السائق في الذاكرة (تجنب قراءات MySQL في updateLocation)
        const connEntry = this.connectedDrivers.get(driver.id);
        if (connEntry) {
          connEntry.car = driver.car ?? null;
          connEntry.currentRideId = driver.currentRideId ?? null;
          connEntry.driverInfo = {
            id: driver.id,
            drFname: driver.drFname ?? null,
            drLname: driver.drLname ?? null,
            car: driver.car ?? null
          };
          if (this.liveLocations) {
            this.liveLocations.setDriverContext(driver.id, {
              car: driver.car ?? null,
              currentRideId: driver.currentRideId ?? null,
              driverInfo: connEntry.driverInfo
            });
          }
        }

        // الإرسال فقط عند تغيّر الحالة (أو أول قراءة) — نفس الحمولة السابقة
        const fingerprint = this.stateFingerprint(driver);
        const shouldEmit = this.previousStates.get(driver.id) !== fingerprint;
        this.previousStates.set(driver.id, fingerprint);

        if (shouldEmit && this.io) {
          this.io.to(`driver_${driver.id}`).emit('driverStatusUpdate', {
            isOnline: driver.isOnline,
            currentRideId: driver.currentRideId,
            isBusy: driver.isBusy,
            rideAccepted: driver.rideAccepted,
            timestamp: Date.now()
          });
        }
      }

      // تنظيف بصمات السائقين المنقطعين
      for (const id of Array.from(this.previousStates.keys())) {
        if (!this.connectedDrivers.has(id)) {
          this.previousStates.delete(id);
        }
      }
    } catch (error) {
      console.error('Error checking driver status changes:', error);
    }
  }
}

module.exports = DriverStatusMonitor;
