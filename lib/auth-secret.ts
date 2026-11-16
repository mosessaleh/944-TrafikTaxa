import { randomBytes } from 'crypto';

const GLOBAL_SECRET_KEY = '__944trafik_auth_secret__';

export function resolveAuthSecret(): string {
  const g = globalThis as any;

  if (typeof g[GLOBAL_SECRET_KEY] === 'string' && g[GLOBAL_SECRET_KEY].length >= 32) {
    return g[GLOBAL_SECRET_KEY];
  }

  const configuredSecret = (process.env.AUTH_SECRET || process.env.JWT_SECRET || '').trim();
  if (configuredSecret.length >= 32) {
    g[GLOBAL_SECRET_KEY] = configuredSecret;
    return configuredSecret;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'AUTH_SECRET/JWT_SECRET env var is required in production and must be at least 32 characters'
    );
  }

  const ephemeralSecret = randomBytes(48).toString('hex');
  g[GLOBAL_SECRET_KEY] = ephemeralSecret;
  console.warn(
    '⚠️ AUTH_SECRET/JWT_SECRET is missing or too short. Using an ephemeral development secret for this process only.'
  );
  return ephemeralSecret;
}

export function getAuthSecret(): string {
  return resolveAuthSecret();
}
