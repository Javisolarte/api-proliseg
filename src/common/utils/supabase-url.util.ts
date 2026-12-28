import * as dns from 'dns';
import * as net from 'net';

try {
  dns.setDefaultResultOrder?.('ipv4first');
  (net as any).setDefaultAutoSelectFamilyAttemptTimeout?.(400);
} catch {}

/**
 * Resolves the Supabase URL for server-side requests.
 * In production inside the VPS Docker network, bypasses Cloudflare and routes directly to Kong.
 */
export function resolveInternalSupabaseUrl(
  rawUrl?: string,
  internalUrlOverride?: string,
): string {
  const override = (internalUrlOverride || process.env.INTERNAL_SUPABASE_URL || '').trim();
  if (override) {
    return override.replace(/\/+$/, '');
  }

  const baseUrl = (rawUrl || '').trim();
  if (process.env.NODE_ENV === 'production' && baseUrl.includes('supabase.proliseg.com')) {
    return 'http://supabase-kong:8000';
  }

  return baseUrl.replace(/\/+$/, '');
}
