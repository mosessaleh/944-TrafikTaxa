// =============================================================================
// اختبارات وحدة لوحدة أقفال العروض lib/offer-locks.js
// (الـ tokens + الوضع الصارم fail-closed عند انقطاع Redis)
// =============================================================================

process.env.OFFER_LOCK_REDIS_HEALTH_CHECK_MS = '100';
process.env.OFFER_EXPIRY_MS = '2000';
process.env.OFFER_EXPIRY_DELIVERY_MARGIN_MS = '200';
process.env.OFFER_EXPIRY_SWEEP_INTERVAL_MS = '100';
process.env.OFFER_EXPIRY_LEASE_MS = '300';

jest.mock('ioredis', () => {
  class FakePipeline {
    constructor(client) {
      this.client = client;
      this.cmds = [];
    }
    set(key, value, mode, ttl) {
      this.cmds.push(['set', key, value, mode, ttl]);
      return this;
    }
    zadd(key, score, member) {
      this.cmds.push(['zadd', key, score, member]);
      return this;
    }
    zrem(key, member) {
      this.cmds.push(['zrem', key, member]);
      return this;
    }
    del(key) {
      this.cmds.push(['del', key]);
      return this;
    }
    async exec() {
      if (this.client.failEval) throw new Error('redis down');
      for (const cmd of this.cmds) {
        if (cmd[0] === 'set') {
          const [_, key, value, mode, ttl] = cmd;
          this.client._set(key, value, ttl ? Number(ttl) * 1000 : null);
        } else if (cmd[0] === 'zadd') {
          this.client._zadd(cmd[1], Number(cmd[2]), cmd[3]);
        } else if (cmd[0] === 'zrem') {
          this.client._zrem(cmd[1], cmd[2]);
        } else if (cmd[0] === 'del') {
          this.client.store.delete(cmd[1]);
        }
      }
      return this.cmds.map(() => [null, 1]);
    }
  }
  class FakeRedis {
    constructor(url, options) {
      this.url = url;
      this.status = 'wait';
      this.store = new Map(); // key -> { value, expiresAt }
      this.zsets = new Map(); // key -> Map(member -> score)
      this.failEval = false;
      this.failPing = false;
      FakeRedis.instances.push(this);
    }
    on() { return this; }
    async connect() {
      if (FakeRedis.connectFails) throw new Error('connect failed');
      this.status = 'ready';
      return this;
    }
    async ping() {
      if (this.failPing) throw new Error('ping failed');
      return 'PONG';
    }
    _live(key) {
      const entry = this.store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt <= Date.now()) {
        this.store.delete(key);
        return null;
      }
      return entry.value;
    }
    _set(key, value, ttlMs) {
      this.store.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : null });
    }
    _zadd(key, score, member) {
      if (!this.zsets.has(key)) this.zsets.set(key, new Map());
      this.zsets.get(key).set(member, Number(score));
    }
    _zrem(key, member) {
      const z = this.zsets.get(key);
      if (z) z.delete(member);
    }
    _zrangebyscore(key, min, max) {
      const z = this.zsets.get(key) || new Map();
      return Array.from(z.entries())
        .filter(([, score]) => score >= Number(min) && score <= Number(max))
        .sort((a, b) => a[1] - b[1])
        .map(([member]) => member);
    }
    async get(key) {
      return this._live(key);
    }
    async del(key) {
      this.store.delete(key);
      return 1;
    }
    async zadd(key, score, member) {
      this._zadd(key, score, member);
      return 1;
    }
    async zrem(key, member) {
      this._zrem(key, member);
      return 1;
    }
    async zrangebyscore(key, min, max) {
      return this._zrangebyscore(key, min, max);
    }
    async eval(script, numKeys, ...args) {
      if (this.failEval) throw new Error('redis down');
      const keys = args.slice(0, numKeys);
      const argv = args.slice(numKeys);
      if (script.includes('ACQUIRE_LUA_V2')) {
        const [dk, rk, pk, zk] = keys;
        const [driverVal, rideVal, pendVal, member, expiresAt, lockTtl, pendTtl] = argv;
        if (this._live(dk) !== null) return 1;
        if (this._live(rk) !== null) return 2;
        this._set(dk, driverVal, Number(lockTtl) * 1000);
        this._set(rk, rideVal, Number(lockTtl) * 1000);
        this._set(pk, pendVal, Number(pendTtl) * 1000);
        this._zadd(zk, Number(expiresAt), member);
        return 0;
      }
      if (script.includes('CLAIM_DUE')) {
        const [zk, inflightKey] = keys;
        const [now, lease, limit] = argv;
        const due = this._zrangebyscore(zk, 0, Number(now)).slice(0, Number(limit));
        for (const member of due) {
          this._zrem(zk, member);
          this._zadd(inflightKey, Number(now) + Number(lease), member);
        }
        return due;
      }
      if (script.includes('RECOVER_INFLIGHT')) {
        const [inflightKey, zk] = keys;
        const [now] = argv;
        const expired = this._zrangebyscore(inflightKey, 0, Number(now));
        for (const member of expired) {
          this._zrem(inflightKey, member);
          this._zadd(zk, 0, member);
        }
        return expired;
      }
      if (script.includes('MARK_PROCESSED_CAS')) {
        const [pk] = keys;
        const [token, value, ttl] = argv;
        const current = this._live(pk);
        if (current && current.includes(`"t":"${token}"`)) {
          this._set(pk, value, Number(ttl) * 1000);
          return 1;
        }
        return 0;
      }
      // RELEASE_LUA
      const [dk, rk] = keys;
      const [driverVal, rideVal] = argv;
      if (driverVal !== '' && this._live(dk) === driverVal) this.store.delete(dk);
      if (rideVal !== '' && this._live(rk) === rideVal) this.store.delete(rk);
      return 1;
    }
    multi() {
      return new FakePipeline(this);
    }
  }
  FakeRedis.instances = [];
  FakeRedis.connectFails = false;
  return FakeRedis;
});

let offerLocks;

describe('lib/offer-locks', () => {
  beforeEach(() => {
    jest.resetModules();
    const FakeRedis = require('ioredis');
    FakeRedis.instances = [];
    FakeRedis.connectFails = false;
    offerLocks = require('../../lib/offer-locks.js');
  });

  afterEach(() => {
    delete global.__944trafik_offer_locks__;
    jest.clearAllTimers();
  });

  describe('اكتساب القفل مع token', () => {
    test('يقبل العرض الأول ويرفض الثاني لنفس السائق', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const first = await offerLocks.acquireOffer(100, 7);
      expect(first.ok).toBe(true);
      expect(first.token).toBeTruthy();

      const second = await offerLocks.acquireOffer(101, 7);
      expect(second.ok).toBe(false);
      expect(second.reason).toBe('driver_has_pending_offer');
    });

    test('يرفض عرضين لنفس الرحلة', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      expect((await offerLocks.acquireOffer(100, 7)).ok).toBe(true);
      const second = await offerLocks.acquireOffer(100, 8);
      expect(second.ok).toBe(false);
      expect(second.reason).toBe('ride_already_offered');
    });

    test('التحرير بالـ token الصحيح يسمح بعرض جديد', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const first = await offerLocks.acquireOffer(100, 7);
      await offerLocks.releaseOffer(100, 7, first.token);
      expect((await offerLocks.acquireOffer(100, 7)).ok).toBe(true);
    });

    test('تحرير قديم بـ token قديم لا يمس قفلاً أحدث (سيناريو TTL)', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      // عرض قديم
      const old = await offerLocks.acquireOffer(100, 7, 1000); // TTL 1 ثانية
      expect(old.ok).toBe(true);

      // انتهاء TTL القديم
      await new Promise((r) => setTimeout(r, 1200));

      // عرض جديد لنفس السائق والرحلة
      const fresh = await offerLocks.acquireOffer(100, 7);
      expect(fresh.ok).toBe(true);
      expect(fresh.token).not.toBe(old.token);

      // حدث تحرير متأخر من العرض القديم
      await offerLocks.releaseOffer(100, 7, old.token);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(true);
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(true);

      // التحرير الصحيح (الـ token الجديد) يمس القفل
      await offerLocks.releaseOffer(100, 7, fresh.token);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(false);
    });

    test('التحرير بدون token يقرأ القفل الحالي ويتحقق من السائق', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      await offerLocks.acquireOffer(100, 7);
      // سائق مختلف لا يحرر
      await offerLocks.releaseOffer(100, 8);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(true);
      // السائق الصحيح يحرر
      await offerLocks.releaseOffer(100, 7);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(false);
    });
  });

  describe('الوضع الصارم fail-closed عند انقطاع Redis', () => {
    test('يرفض إنشاء عروض جديدة عند انقطاع Redis (redis_unavailable)', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      expect((await offerLocks.acquireOffer(100, 7)).ok).toBe(true);

      // انقطاع
      const FakeRedis = require('ioredis');
      const client = FakeRedis.instances[0];
      client.failEval = true;
      client.failPing = true;

      const res = await offerLocks.acquireOffer(101, 7);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('redis_unavailable');
      expect(offerLocks.canOfferSafely()).toBe(false);
      expect(offerLocks.getStatus().mode).toBe('redis-down');
    });

    test('عودة Redis تعيد القدرة على إنشاء العروض', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const FakeRedis = require('ioredis');
      const client = FakeRedis.instances[0];
      client.failEval = true;
      client.failPing = true;

      expect((await offerLocks.acquireOffer(100, 7)).ok).toBe(false);

      // التعافي: فحص الصحة الدوري (كل 100ms في هذا الاختبار) يعيد الوضع
      client.failEval = false;
      client.failPing = false;
      await new Promise((r) => setTimeout(r, 300));

      expect(offerLocks.canOfferSafely()).toBe(true);
      expect((await offerLocks.acquireOffer(101, 7)).ok).toBe(true);
    });

    test('بدون Redis مُهيأ أصلاً: وضع النسخة الواحدة يعمل بالذاكرة', async () => {
      offerLocks.init({}); // لا redisUrl
      const res = await offerLocks.acquireOffer(100, 7);
      expect(res.ok).toBe(true);
      expect(res.token).toBeTruthy();
      expect(offerLocks.getStatus().mode).toBe('memory-single-instance');
      expect(offerLocks.canOfferSafely()).toBe(true);

      const second = await offerLocks.acquireOffer(101, 7);
      expect(second.ok).toBe(false);

      // تحرير بtoken خاطئ لا يمس القفل، وبالصحيح يمسه
      await offerLocks.releaseOffer(100, 7, 'wrong-token');
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(true);
      await offerLocks.releaseOffer(100, 7, res.token);
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(false);
    });

    test('فشل الاتصال الأولي: strictMode يفشل مغلقاً ولا يرسل عروضاً', async () => {
      const FakeRedis = require('ioredis');
      FakeRedis.connectFails = true;
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const res = await offerLocks.acquireOffer(100, 7);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('redis_unavailable');
    });
  });

  describe('releaseOfferByRide', () => {
    test('يقرأ الـ token الحالي ويحرر القفلين معاً ويزيل السجل', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      await offerLocks.acquireOffer(100, 7);
      await offerLocks.releaseOfferByRide(100);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(false);
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(false);
    });
  });

  describe('انتهاء العرض من جهة الخادم', () => {
    test('acquireOffer ينشئ سجل عرض معلق مع وقت انتهاء', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const res = await offerLocks.acquireOffer(100, 7);
      expect(res.ok).toBe(true);
      const FakeRedis = require('ioredis');
      const client = FakeRedis.instances[0];
      const record = JSON.parse(await client.get('offerl:pend:100'));
      expect(record.d).toBe(7);
      expect(record.t).toBe(res.token);
      // انتهاء = الآن + 2000 + 200 هامش
      const expiresIn = record.expiresAt - Date.now();
      expect(expiresIn).toBeGreaterThan(1900);
      expect(expiresIn).toBeLessThanOrEqual(2300);
    });

    test('checkPendingOffer: صالح / منتهٍ / لسائق آخر / بلا سجل', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      await offerLocks.acquireOffer(100, 7);
      const valid = await offerLocks.checkPendingOffer(100, 7);
      expect(valid.ok).toBe(true);

      const other = await offerLocks.checkPendingOffer(100, 8);
      expect(other.ok).toBe(false);
      expect(other.reason).toBe('offered_to_another_driver');

      const missing = await offerLocks.checkPendingOffer(999, 7);
      expect(missing.ok).toBe(true);
      expect(missing.noRecord).toBe(true);

      // انتهاء الصلاحية (expiry=2200ms)
      await new Promise((r) => setTimeout(r, 2500));
      const expired = await offerLocks.checkPendingOffer(100, 7);
      expect(expired.ok).toBe(false);
      expect(expired.reason).toBe('offer_expired');
    });

    test('المجدول يحرر القفل عند الانتهاء ويستدعي المعالج — لا عرض عالق', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const expiredCalls = [];
      offerLocks.registerExpiryHandler(async (rideId, driverId, token) => {
        expiredCalls.push({ rideId, driverId, token });
      });

      const res = await offerLocks.acquireOffer(100, 7);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(true);

      // انتظار مجدول الانتهاء (يفحص كل 100ms، الانتهاء عند 1200ms)
      await new Promise((r) => setTimeout(r, 2600));

      expect(expiredCalls.length).toBe(1);
      expect(expiredCalls[0]).toMatchObject({ rideId: 100, driverId: 7, token: res.token });
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(false);
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(false);
      // سجل الانتهاء يبقى لمهلة سماح → القبول المتأخر يُرفض بـ offer_expired
      const late = await offerLocks.checkPendingOffer(100, 7);
      expect(late.ok).toBe(false);
      expect(late.reason).toBe('offer_expired');
    });

    test('انتهاء لا يمس قفلاً أحدث لنفس الرحلة والسائق (token مختلف)', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const expiredCalls = [];
      offerLocks.registerExpiryHandler(async () => {
        expiredCalls.push(1);
      });

      // عرض قديم بقفل TTL قصير (Redis TTL بالثواني الكاملة → ثانية واحدة)
      const old = await offerLocks.acquireOffer(100, 7, 700);
      // قفل قديم ينتهي بـ TTL ثم عرض جديد (سجل جديد يحل محل القديم في ZSET)
      await new Promise((r) => setTimeout(r, 1200));
      const fresh = await offerLocks.acquireOffer(100, 7);
      expect(fresh.ok).toBe(true);

      // الانتظار حتى ما بعد انتهاء العرض القديم (1210ms من القديم) —
      // لكن العرض الجديد ما زال سارياً (ينتهي عند 1200+1200=2400ms)
      await new Promise((r) => setTimeout(r, 400));

      // المعالج لا يُستدعى والقفل الجديد سليم
      expect(expiredCalls.length).toBe(0);
      expect(await offerLocks.hasPendingOfferForRide(100)).toBe(true);
      const check = await offerLocks.checkPendingOffer(100, 7);
      expect(check.ok).toBe(true);
    });

    test('إزالة السجل عند القبول تمنع أي معالجة انتهاء لاحقة', async () => {
      offerLocks.init({ redisUrl: 'redis://localhost:6379' });
      await new Promise((r) => setTimeout(r, 10));

      const expiredCalls = [];
      offerLocks.registerExpiryHandler(async () => {
        expiredCalls.push(1);
      });

      const res = await offerLocks.acquireOffer(100, 7);
      // قبول: تحرير + إزالة سجل
      await offerLocks.releaseOffer(100, 7, res.token);
      await offerLocks.removeOfferRecord(100);

      await new Promise((r) => setTimeout(r, 2600));
      expect(expiredCalls.length).toBe(0);
    });

    test('وضع النسخة الواحدة (بدون Redis): المجدول يعالج الانتهاء بالذاكرة', async () => {
      offerLocks.init({});

      const expiredCalls = [];
      offerLocks.registerExpiryHandler(async (rideId, driverId) => {
        expiredCalls.push({ rideId, driverId });
      });

      const res = await offerLocks.acquireOffer(100, 7);
      expect(res.ok).toBe(true);
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(true);

      await new Promise((r) => setTimeout(r, 2600));

      expect(expiredCalls.length).toBe(1);
      expect(expiredCalls[0]).toMatchObject({ rideId: 100, driverId: 7 });
      expect(await offerLocks.hasPendingOfferForDriver(7)).toBe(false);
      const late = await offerLocks.checkPendingOffer(100, 7);
      expect(late.ok).toBe(false);
      expect(late.reason).toBe('offer_expired');
    });
  });
});
