# =============================================================================
# run-security-tests.ps1 — تشغيل اختبارات الأمان مقابل خوادم الاختبار
# -----------------------------------------------------------------------------
# يبني LOAD_TEST_DB_URL من .env المحلي دون طباعة بيانات الاعتماد ثم يشغل
# scripts/test-security-fixes.js.
# الاستخدام:
#   powershell -File scripts/run-security-tests.ps1                  (بدون اختبار انقطاع Redis)
#   powershell -File scripts/run-security-tests.ps1 -WithRedisOutage (يشمل إيقاف/تشغيل حاوية Redis)
# =============================================================================
param([switch]$WithRedisOutage)

$envFile = Join-Path (Join-Path $PSScriptRoot '..') '.env'
$dbUrl = $null
if (Test-Path $envFile) {
  $dbUrl = Get-Content $envFile |
    Where-Object { $_ -match '^DATABASE_URL=' } |
    ForEach-Object { ($_ -split '=', 2)[1] } |
    Select-Object -First 1
}
if (-not $dbUrl) { Write-Error 'DATABASE_URL not found in .env'; exit 1 }

$env:LOAD_TEST_DB_URL = $dbUrl -replace '/[^/?]+(\?|$)', '/944trafik_loadtest$1'
$env:LOAD_TEST_URL = 'http://localhost:3100'
$env:LOAD_TEST_SECRET = 'loadtest-secret-944trafik-security-tests-2026'
$env:REDIS_URL = 'redis://localhost:6390'
$env:INTERNAL_API_KEY = 'test-internal-api-key-for-sec-tests-123456'
$env:REDIS_CONTAINER = '944trafik-redis-test'
if ($WithRedisOutage) { $env:ENABLE_REDIS_OUTAGE_TEST = '1' }

node scripts/test-security-fixes.js
exit $LASTEXITCODE
