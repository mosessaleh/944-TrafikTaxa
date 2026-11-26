const { execSync } = require('child_process');

function docker(state) {
  try {
    execSync(`docker ${state} 944trafik-redis-test`, { stdio: 'ignore' });
  } catch {}
}

(async () => {
  // 1) أوقف Redis — محاكاة انقطاع عند الإقلاع
  docker('stop');

  const guard = require('../lib/wa-replay-guard');
  guard.init({ redisUrl: 'redis://localhost:6390' });

  // 2) استخدم الحارس وRedis منقطع — وضع الذاكرة
  const a = await guard.checkAndMark('wamid_recover_1');
  const b = await guard.checkAndMark('wamid_recover_1');
  console.log('while down — first:', a, '| repeat:', b);
  if (a !== false || b !== true) throw new Error('memory mode broken');

  // 3) أعد Redis وانتظر التعافي (حدث ready أو ping الكسول ≤ 30 ثانية)
  docker('start');
  const deadline = Date.now() + 45000;
  let recovered = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    // اختبار صحة: اكتب مفتاحاً مباشرة عبر ioredis جديد وتحقق أن الحارس يعيد
    // رسالة معالجة سابقاً عبر Redis (أي أن وضعه صار redis لا ذاكرة):
    const state = global.__944trafik_wa_replay_guard__;
    if (state && state.redisHealthy === true) {
      recovered = true;
      break;
    }
  }
  console.log('recovered (redisHealthy=true):', recovered);
  if (!recovered) throw new Error('recovery failed');

  // 4) تحقق أن المفتاح كُتب فعلياً في Redis
  const Redis = require('ioredis');
  const probe = new Redis('redis://localhost:6390', { lazyConnect: true });
  await probe.connect();
  const key = await probe.get('wa:msg:wamid_recover_1');
  console.log('redis key exists:', key !== null);
  await probe.quit();
  if (key === null) throw new Error('durability write missing after recovery');

  console.log('PASS: تعافٍ كامل بعد عودة Redis (ready/ping كسول) + متانة Redis');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
