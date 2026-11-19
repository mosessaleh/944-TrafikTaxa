// =============================================================================
// اختبارات وحدة لوحدة المواقع الحية lib/live-locations.js
// =============================================================================

jest.mock('ioredis', () => {
  class FakePipeline {
    constructor(cmds) {
      this.cmds = cmds;
    }
    geoadd() { this.cmds.push(['geoadd']); return this; }
    hset() { this.cmds.push(['hset']); return this; }
    expire() { this.cmds.push(['expire']); return this; }
    zrem() { this.cmds.push(['zrem']); return this; }
    hdel() { this.cmds.push(['hdel']); return this; }
    async exec() {
      const client = this.client;
      if (client.failCommands) throw new Error('redis down');
      client.executed.push(...this.cmds);
      return this.cmds.map(() => [null, 1]);
    }
  }
  class FakeRedis {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.status = 'wait';
      this.executed = [];
      this.failCommands = false;
      this.failPing = false;
      FakeRedis.instances.push(this);
    }
    on() { return this; }
    async connect() {
      if (FakeRedis.connectFails) throw new Error('connect failed');
      this.status = 'ready';
      return this;
    }
    multi() {
      const p = new FakePipeline([]);
      p.client = this;
      return p;
    }
    async ping() {
      if (this.failPing) throw new Error('ping failed');
      return 'PONG';
    }
    async hmget(key, ...fields) {
      const out = [];
      for (const f of fields) out.push(this.metaStore?.[key]?.[f] || null);
      return out;
    }
    async geoadd() { return 1; }
    async hset(key, field, value) {
      this.metaStore = this.metaStore || {};
      this.metaStore[key] = this.metaStore[key] || {};
      this.metaStore[key][field] = value;
      return 1;
    }
    async zrem() { return 1; }
    async hdel() { return 1; }
    async expire() { return 1; }
  }
  FakeRedis.instances = [];
  FakeRedis.connectFails = false;
  return FakeRedis;
});

let liveLocations;

function makePrisma() {
  return {
    comDriver: {
      findUnique: jest.fn(async ({ where }) => ({ id: where.id, car: 'AB12345' })),
      update: jest.fn(async () => ({})),
    },
    comVehicles: {
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
}

const BASE_URL = 'redis://localhost:6379';

describe('lib/live-locations', () => {
  beforeEach(() => {
    jest.resetModules();
    process.env.LOCATION_FLUSH_INTERVAL_MS = '300000';
    process.env.LOCATION_FLUSH_SWEEP_INTERVAL_MS = '30000';
    process.env.LOCATION_FLUSH_BATCH_SIZE = '2';
    process.env.LOCATION_FRESH_MS = '180000';
    const FakeRedis = require('ioredis');
    FakeRedis.instances = [];
    FakeRedis.connectFails = false;
    liveLocations = require('../../lib/live-locations.js');
  });

  afterEach(() => {
    delete global.__944trafik_live_locations__;
    jest.clearAllTimers();
  });

  describe('recordLiveLocation — التحقق من الصحة', () => {
    test('يقبل موقعاً صحيحاً', async () => {
      liveLocations.init({ prisma: makePrisma() });
      const res = await liveLocations.recordLiveLocation(42, { lat: 55.67, lng: 12.56 }, { ts: Date.now() });
      expect(res.accepted).toBe(true);
      const live = await liveLocations.getLiveLocation(42);
      expect(live).toMatchObject({ lat: 55.67, lng: 12.56 });
    });

    test('يرفض هوية سائق غير صالحة', async () => {
      liveLocations.init({ prisma: makePrisma() });
      for (const bad of [0, -1, 1.5, 'abc', null, undefined]) {
        const res = await liveLocations.recordLiveLocation(bad, { lat: 1, lng: 1 });
        expect(res.accepted).toBe(false);
      }
    });

    test('يرفض إحداثيات غير صالحة', async () => {
      liveLocations.init({ prisma: makePrisma() });
      const bad = [
        { lat: 91, lng: 0 },
        { lat: -91, lng: 0 },
        { lat: 0, lng: 181 },
        { lat: 0, lng: -181 },
        { lat: 0, lng: 0 }, // جزيرة العدم
        { lat: 'x', lng: 1 },
        { lat: 1 },
        null,
      ];
      for (const loc of bad) {
        const res = await liveLocations.recordLiveLocation(1, loc);
        expect(res.accepted).toBe(false);
      }
    });

    test('يتجاهل التحديثات المتأخرة (ترتيب خاطئ)', async () => {
      liveLocations.init({ prisma: makePrisma() });
      const now = Date.now();
      await liveLocations.recordLiveLocation(1, { lat: 55.1, lng: 12.1 }, { ts: now });
      const res = await liveLocations.recordLiveLocation(1, { lat: 55.2, lng: 12.2 }, { ts: now - 5000 });
      expect(res.accepted).toBe(false);
      expect(res.reason).toBe('out_of_order');
      const live = await liveLocations.getLiveLocation(1);
      expect(live.lat).toBe(55.1);
    });
  });

  describe('الصلاحية (freshness)', () => {
    test('لا يعيد موقعاً قديماً من الذاكرة', async () => {
      liveLocations.init({ prisma: makePrisma() });
      await liveLocations.recordLiveLocation(1, { lat: 55.1, lng: 12.1 }, { ts: Date.now() - 10 * 60 * 1000 });
      const live = await liveLocations.getLiveLocation(1);
      expect(live).toBeNull();
    });

    test('isLocationFresh يفرّق بين القديم والحديث', () => {
      const now = Date.now();
      expect(liveLocations.isLocationFresh(now - 1000, now)).toBe(true);
      expect(liveLocations.isLocationFresh(now - 4 * 60 * 1000, now)).toBe(false);
      expect(liveLocations.isLocationFresh(NaN, now)).toBe(false);
    });
  });

  describe('الحفظ الدوري في MySQL', () => {
    test('flushDriverLocation يكتب المركبة والسائق معاً', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma });
      await liveLocations.recordLiveLocation(7, { lat: 55.6, lng: 12.5 }, { ts: Date.now(), car: 'AB12345' });
      const ok = await liveLocations.flushDriverLocation(7, { force: true });
      expect(ok).toBe(true);
      expect(prisma.comVehicles.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { regNumber: 'AB12345' } })
      );
      expect(prisma.comDriver.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7 }, data: { lastLocation: [55.6, 12.5] } })
      );
    });

    test('لا يعيد الكتابة قبل انقضاء الفاصل الزمني دون force', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma });
      await liveLocations.recordLiveLocation(7, { lat: 55.6, lng: 12.5 }, { ts: Date.now() });
      await liveLocations.flushDriverLocation(7);
      const second = await liveLocations.flushDriverLocation(7);
      expect(second).toBe(false);
      expect(prisma.comDriver.update).toHaveBeenCalledTimes(1);
    });

    test('flushDueDrivers يوزع الكتابات بدفعات (batch size)', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma });
      for (let i = 1; i <= 5; i++) {
        await liveLocations.recordLiveLocation(i, { lat: 55 + i / 100, lng: 12.5 }, { ts: Date.now() });
      }
      const flushed = await liveLocations.flushDueDrivers();
      // دفعة واحدة بحجم 2 (LOCATION_FLUSH_BATCH_SIZE)
      expect(flushed).toBe(2);
      expect(prisma.comDriver.update).toHaveBeenCalledTimes(2);
    });

    test('markDriverOffline يحفظ فورياً ويزيل السائق من الذاكرة', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma });
      await liveLocations.recordLiveLocation(3, { lat: 55.1, lng: 12.1 }, { ts: Date.now() });
      await liveLocations.markDriverOffline(3);
      expect(prisma.comDriver.update).toHaveBeenCalled();
      expect(await liveLocations.getLiveLocation(3)).toBeNull();
      expect(liveLocations.getStats().liveCount).toBe(0);
    });
  });

  describe('التعامل مع Redis', () => {
    test('يكتب إلى Redis (GEO + meta) عند توفره', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma, redisUrl: BASE_URL });
      const FakeRedis = require('ioredis');
      // انتظار اكتمال connect
      await new Promise((r) => setTimeout(r, 10));
      await liveLocations.recordLiveLocation(9, { lat: 55.6, lng: 12.5 }, { ts: Date.now() });
      await new Promise((r) => setTimeout(r, 20));
      const client = FakeRedis.instances[0];
      expect(client.status).toBe('ready');
      expect(client.executed.length).toBeGreaterThan(0);
      const kinds = client.executed.map((cmd) => cmd[0]);
      expect(kinds).toContain('geoadd');
      expect(kinds).toContain('hset');
    });

    test('يبقى يعمل بالذاكرة عند فشل اتصال Redis', async () => {
      const prisma = makePrisma();
      const FakeRedis = require('ioredis');
      FakeRedis.connectFails = true;
      liveLocations.init({ prisma, redisUrl: BASE_URL });
      await new Promise((r) => setTimeout(r, 10));
      const res = await liveLocations.recordLiveLocation(9, { lat: 55.6, lng: 12.5 }, { ts: Date.now() });
      expect(res.accepted).toBe(true);
      const live = await liveLocations.getLiveLocation(9);
      expect(live).toMatchObject({ lat: 55.6, lng: 12.5 });
      expect(liveLocations.getStats().redisHealthy).toBe(false);
    });

    test('getLiveLocations يدمج الذاكرة مع Redis', async () => {
      const prisma = makePrisma();
      liveLocations.init({ prisma, redisUrl: BASE_URL });
      await new Promise((r) => setTimeout(r, 10));
      // في الذاكرة
      await liveLocations.recordLiveLocation(1, { lat: 55.1, lng: 12.1 }, { ts: Date.now() });
      // في Redis فقط (محاكاة سائق من نسخة خادم أخرى)
      const FakeRedis = require('ioredis');
      const client = FakeRedis.instances[0];
      client.metaStore = {
        'driver:location:meta': {
          '2': JSON.stringify({ lat: 55.2, lng: 12.2, ts: Date.now(), vehicleTypeId: 1 })
        }
      };
      const result = await liveLocations.getLiveLocations([1, 2, 99]);
      expect(result.get(1)?.source).toBe('memory');
      expect(result.get(2)).toMatchObject({ lat: 55.2, lng: 12.2 });
      expect(result.has(99)).toBe(false);
    });
  });
});
