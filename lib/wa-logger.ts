import * as Sentry from '@sentry/nextjs';

const PII_KEYS = new Set([
  'phone',
  'email',
  'address',
  'fullName',
  'firstName',
  'lastName',
  'content',
  'message',
  'token',
  'accessToken',
  'apiKey',
  'authorization',
  'text',
  'body',
  'to',
]);

function scrubString(value: string): string {
  let out = value;
  const secrets = [
    process.env.WHATSAPP_ACCESS_TOKEN,
    process.env.WHATSAPP_WEBHOOK_SECRET,
    process.env.AUTH_SECRET,
    process.env.JWT_SECRET,
    process.env.ADMIN_TOKEN,
    process.env.INTERNAL_API_KEY,
  ].filter((s): s is string => !!s);

  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function filterPII(data?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (PII_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      safe[key] = scrubString(value);
    } else if (value && typeof value === 'object') {
      // Redact nested objects conservatively
      safe[key] = '[redacted object]';
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

function scrubError(error: Error | unknown): Error {
  if (!(error instanceof Error)) return new Error(scrubString(String(error)));
  const err = new Error(scrubString(error.message));
  err.stack = error.stack ? scrubString(error.stack) : undefined;
  err.name = error.name;
  return err;
}

export function logWAEvent(event: string, data?: Record<string, unknown>) {
  console.log(`[WhatsApp] ${event}`, data || '');
  Sentry.captureMessage(`[WhatsApp] ${event}`, {
    level: 'info',
    tags: { component: 'whatsapp' },
    extra: filterPII(data),
  });
}

export function logWAError(event: string, error: Error | unknown, data?: Record<string, unknown>) {
  console.error(`[WhatsApp] ${event}`, error, data || '');
  Sentry.captureException(scrubError(error), {
    tags: { component: 'whatsapp', event },
    extra: filterPII(data),
  });
}

export function logWAWarning(event: string, data?: Record<string, unknown>) {
  console.warn(`[WhatsApp] ${event}`, data || '');
  Sentry.captureMessage(`[WhatsApp] ${event}`, {
    level: 'warning',
    tags: { component: 'whatsapp' },
    extra: filterPII(data),
  });
}
