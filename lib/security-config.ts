import { resolveAuthSecret } from './auth-secret';

const motorApiToken = process.env.MOTORAPI_TOKEN?.trim() || '';
const expoAccessToken = process.env.EXPO_ACCESS_TOKEN?.trim() || '';

const authSecret = resolveAuthSecret();

export function requireAuthSecret(context: string): string {
  if (!authSecret || authSecret.length < 32) {
    throw new Error(`Missing or invalid AUTH secret in ${context}`);
  }
  return authSecret;
}

export function requireMotorApiToken(context: string): string {
  if (!motorApiToken) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `Missing MOTORAPI_TOKEN environment variable. Required in ${context}.`
      );
    }
    return '';
  }

  return motorApiToken;
}

export function getExpoAccessToken(): string | undefined {
  return expoAccessToken || undefined;
}

export function hasExpoAccessToken(): boolean {
  return Boolean(expoAccessToken);
}
