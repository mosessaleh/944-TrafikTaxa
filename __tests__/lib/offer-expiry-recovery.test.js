// =============================================================================
// offer-expiry-recovery.test.js — اختبارات تثبت أخطاء انتهاء العرض
// (تُكتب بحيث تفشل على النسخة الحالية ثم تنجح بعد الإصلاح)
// =============================================================================

process.env.OFFER_LOCK_REDIS_HEALTH_CHECK_MS = '100';
process.env.OFFER_EXPIRY_MS = '1000';
process.env.OFFER_EXPIRY_DELIVERY_MARGIN_MS = '200';
process.env.OFFER_EXPIRY_SWEEP_INTERVAL_MS = '100';
process.env.OFFER_EXPIRY_LEASE_MS = '300'; // عقد قصير لاختبار إعادة المحاولة

jest.mock('ioredis', () => {
  class FakePipeline {
    constructor(client) {
      this.client = client;
      this.cmds = [];
    }
    set(key, value, mode, ttl) { this.cmds.push(['set', key, value, mode, ttl]); return this; }
    zadd(key, score, member) { this.cmds.push(['zadd', key, score, member]); return this; }
    zrem(key, member) { this.cmds.push(['zrem', key, member]); return this; }
    del(key) { this.cmds.push(['del', key]); return this; }
    async exec() {
      if (this.client.failPipe) throw new Error('redis write failed');
      for (const cmd of this.cmds) {
        if (cmd[0] === 'set') this.client._set(cmd[1], cmd[2], cmd[4] ? Number(cmd[4]) * 1000 : null);
        else if (cmd[0] === 'zadd') this.client._zadd(cmd[1], Number(cmd[2]), cmd[3]);
        else if (cmd[0] === 'zrem') this.client._zrem(cmd[1], cmd[2]);
        else if (cmd[0] === 'del') this.client.store.delete(cmd[1]);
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
      this.failPipe = false;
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
    async get(key) { return this._live(key); }
    async del(key) { this.store.delete(key); return 1; }
    async zadd(key, score, member) { this._zadd(key, score, member); return 1; }
    async zrem(key, member) { this._zrem(key, member); return 1; }
    async zrangebyscore(key, min, max) { return this._zrangebyscore(key, min, max); }
    async eval(script, numKeys, ...args) {
      if (this.failEval) throw new Error('redis down');
      const keys = args.slice(0, numKeys);
      const argv = args.slice(numKeys);
      // الإصدار الذري الجديد: اكتساب القفل + سجل العرض + الجدولة في Lua واحدة
      if (script.includes('ACQUIRE_LUA_V2')) {
        if (this.failPipe) throw new Error('redis write failed');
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
          this._zadd(zk, 0, member); // مستحق فوراً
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
      if (script.includes('NX')) {
        // الإصدار القديم (قبل الإصلاح)
        const [dk, rk] = keys;
        const [driverVal, rideVal, ttlSec] = argv;
        if (this._live(dk) !== null) return 1;
        if (this._live(rk) !== null) return 2;
        const expiresAt = Date.now() + Number(ttlSec) * 1000;
        this.store.set(dk, { value: driverVal, expiresAt });
        this.store.set(rk, { value: rideVal, expiresAt });
        return 0;
      }
      // RELEASE_LUA
      const [dk, rk] = keys;
      const [driverVal, rideVal] = argv;
      if (driverVal !== '' && this._live(dk) === driverVal) this.store.delete(dk);
      if (rideVal !== '' && this._live(rk) === rideVal) this.store.delete(rk);
      return 1;
    }
    multi() { return new FakePipeline(this); }
  }
  FakeRedis.instances = [];
  FakeRedis.connectFails = false;
  return FakeRedis;
});

let offerLocks;

describe('أخطاء انتهاء العرض (تثبت قبل الإصلاح)', () => {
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

  test('BUG-3: فشل تسجيل حالة العرض يجعل acquireOffer يفشل (لا يُرسل عرض بلا سجل)', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const FakeRedis = require('ioredis');
    FakeRedis.instances[0].failPipe = true; // فشل كتابة السجل فقط

    const res = await offerLocks.acquireOffer(100, 7);
    expect(res.ok).toBe(false);
  });

  test('BUG-2a: فشل المعالج يُعاد محاولته (لا تُعلَّم المهمة مكتملة قبل نجاحها)', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const calls = [];
    offerLocks.registerExpiryHandler(async (rideId, driverId) => {
      calls.push({ rideId, driverId });
      if (calls.length === 1) throw new Error('temporary failure');
    });

    await offerLocks.acquireOffer(100, 7);
    await new Promise((r) => setTimeout(r, 3000));

    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  test('BUG-2b: قفل محرر وسجل موجود غير معالج → يُعاد تشغيل المعالج (تعافٍ بعد انقطاع > TTL)', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const calls = [];
    offerLocks.registerExpiryHandler(async (rideId, driverId) => {
      calls.push({ rideId, driverId });
    });

    // قفل TTL قصير: ينتهي القفل قبل انتهاء العرض (محاكاة Redis متوقف > TTL)
    await offerLocks.acquireOffer(100, 7, 700);
    await new Promise((r) => setTimeout(r, 3000));

    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  test('BUG-3b: القبول بلا سجل في الوضع الصارم يُرفض (no_active_offer)', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const res = await offerLocks.checkPendingOffer(999, 7, { strictMissing: true });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('no_active_offer');
  });

  test('الجدولة: عرض مستقبلي لا يُسحب قبل موعده ولا يدخل قائمة المعالجة', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const res = await offerLocks.acquireOffer(100, 7); // ينتهي عند ~1.2 ثانية
    expect(res.ok).toBe(true);

    // بعد 600ms (قبل الانتهاء): القفل قائم وعضو الجدولة في ZSET الانتهاء فقط
    await new Promise((r) => setTimeout(r, 600));
    const FakeRedis = require('ioredis');
    const client = FakeRedis.instances[0];
    const expiryMembers = [...(client.zsets.get('offerl:expiry') || new Map()).keys()];
    const inflightMembers = [...(client.zsets.get('offerl:inflight') || new Map()).keys()];
    expect(expiryMembers.length).toBe(1);
    expect(inflightMembers.length).toBe(0);
    expect(await offerLocks.hasPendingOfferForRide(100)).toBe(true);
  });

  test('الاستعادة: مهمة يتيمة في قائمة المعالجة تُعاد جدولتها وتُعالج', async () => {
    offerLocks.init({ redisUrl: 'redis://localhost:6379' });
    await new Promise((r) => setTimeout(r, 10));

    const calls = [];
    offerLocks.registerExpiryHandler(async (rideId, driverId) => {
      calls.push({ rideId, driverId });
    });

    const res = await offerLocks.acquireOffer(100, 7);
    expect(res.ok).toBe(true);

    // محاكاة "قتل الخادم بعد حجز المهمة وقبل معالجتها":
    // العضو في inflight بعقد منتهٍ، وفي expiry لا شيء
    const FakeRedis = require('ioredis');
    const client = FakeRedis.instances[0];
    const member = `${100}:${res.token}`;
    client.zsets.set('offerl:expiry', new Map());
    client.zsets.set('offerl:inflight', new Map([[member, Date.now() - 1000]]));

    // مجدول الاستعادة يعيده إلى expiry ثم يعالجه في الجولة التالية
    await new Promise((r) => setTimeout(r, 2000));

    expect(calls.length).toBeGreaterThanOrEqual(1);
  });
});
