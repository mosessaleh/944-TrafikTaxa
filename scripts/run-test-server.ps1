# =============================================================================
# run-test-server.ps1 — تشغيل خادم اختبار معزول (بدون أسرار من .env)
# -----------------------------------------------------------------------------
# يبني DATABASE_URL الخاصة بقاعدة 944trafik_loadtest من .env المحلي دون طباعة
# أي بيانات اعتماد، ويعطل كل قنوات الإرسال الحقيقية (WhatsApp/SMTP/Push).
# الاستخدام:  powershell -File scripts/run-test-server.ps1 -Port 3100
# =============================================================================
param([int]$Port = 3100, [string]$DistDir = '', [switch]$Production)

$envFile = Join-Path (Join-Path $PSScriptRoot '..') '.env'
$dbUrl = $null
if (Test-Path $envFile) {
  $dbUrl = Get-Content $envFile |
    Where-Object { $_ -match '^DATABASE_URL=' } |
    ForEach-Object { ($_ -split '=', 2)[1] } |
    Select-Object -First 1
}
if (-not $dbUrl) { Write-Error 'DATABASE_URL not found in .env'; exit 1 }

$testDbUrl = $dbUrl -replace '/[^/?]+(\?|$)', '/944trafik_loadtest$1'

$env:DATABASE_URL = $testDbUrl
$env:PORT = "$Port"
$env:REDIS_URL = 'redis://localhost:6390'
$env:AUTH_SECRET = 'loadtest-secret-944trafik-security-tests-2026'
$env:INTERNAL_API_KEY = 'test-internal-api-key-for-sec-tests-123456'
$env:DISABLE_AUTO_DISPATCHER = '1'
$env:OFFER_EXPIRY_MS = '6000'
$env:OFFER_EXPIRY_SWEEP_INTERVAL_MS = '800'
$env:OFFER_EXPIRY_LEASE_MS = '1500'
$env:OFFER_EXPIRY_DELIVERY_MARGIN_MS = '0'
$env:OFFER_LOCK_REDIS_HEALTH_CHECK_MS = '5000'
$env:WHATSAPP_PHONE_NUMBER_ID = ''
$env:WHATSAPP_ACCESS_TOKEN = ''
$env:WHATSAPP_VERIFY_TOKEN = ''
$env:SMTP_HOST = ''
$env:EXPO_ACCESS_TOKEN = ''
# مفاتيح إيقاف صريحة: تمنع أي إرسال حقيقي (WhatsApp/بريد/إشعارات دفع)
$env:WHATSAPP_SENDING_ENABLED = '0'
$env:EMAIL_SENDING_ENABLED = '0'
$env:EXPO_SENDING_ENABLED = '0'
$env:ENABLE_INTERNAL_SHUTDOWN = '1'

# دليل بناء منفصل عند الطلب (نسخ متعددة في وضع التطوير)
if ($DistDir) { $env:NEXT_DIST_DIR = $DistDir }

if ($Production) {
  # اختبار أمر الإنتاج الحقيقي: نفس ما ينفذه `npm start`
  # (server.js يستورد ملفات TS — التشغيل عبر tsx هو الآلية المعتمدة)
  $env:NODE_ENV = 'production'
  npx tsx server.js
} else {
  npx tsx server.js
}
exit $LASTEXITCODE
