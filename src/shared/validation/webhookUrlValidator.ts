import dns from 'node:dns/promises';
import net from 'node:net';
import { Agent } from 'undici';
import { AppError } from '../errors/AppError.js';

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / AWS IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.replace(/^[|]$/g, '').toLowerCase();
  const zoneIdx = ip.indexOf('%');
  const cleanIp = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;

  if (net.isIPv4(cleanIp)) {
    return isBlockedIpv4(cleanIp);
  }

  if (net.isIPv6(cleanIp)) {
    if (cleanIp === '::' || cleanIp === '::1') return true;
    // IPv4-mapped IPv6 (::ffff:169.254.169.254 or ::ffff:a9fe:a9fe)
    if (cleanIp.startsWith('::ffff:')) {
      const suffix = cleanIp.slice('::ffff:'.length);
      if (net.isIPv4(suffix)) {
        return isBlockedIpv4(suffix);
      }
      const hexParts = suffix.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isBlockedIpv4(ipv4);
        }
      }
      return true;
    }
    // Unique local fc00::/7 (fc.. or fd..)
    if (cleanIp.startsWith('fc') || cleanIp.startsWith('fd')) return true;
    // Link-local fe80::/10
    if (/^fe[89ab]/.test(cleanIp)) return true;
    // Multicast ff00::/8
    if (cleanIp.startsWith('ff')) return true;
    return false;
  }

  return true;
}

export function validateOutboundWebhookUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw AppError.badRequest(
      'Outbound webhook URL must be a valid URL',
      'INVALID_WEBHOOK_URL'
    );
  }

  const isProd = process.env.NODE_ENV === 'production';
  const hostname = parsed.hostname.toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, '');

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw AppError.badRequest(
      'Outbound webhook URL must use HTTPS',
      'INVALID_WEBHOOK_URL'
    );
  }

  if (isProd && parsed.protocol !== 'https:') {
    throw AppError.badRequest(
      'Outbound webhook URL must use HTTPS in production',
      'HTTPS_REQUIRED'
    );
  }

  if (
    isProd &&
    (bareHost === 'localhost' ||
      bareHost.endsWith('.local') ||
      bareHost.endsWith('.internal') ||
      (net.isIP(bareHost) !== 0 && isBlockedIpAddress(bareHost)))
  ) {
    throw AppError.badRequest(
      'Outbound webhook URL cannot target localhost or private network addresses',
      'SSRF_BLOCKED_URL'
    );
  }

  return parsed.toString();
}

export async function resolveAndPinWebhookTarget(rawUrl: string): Promise<{
  validatedUrl: string;
  dispatcher?: Agent;
}> {
  const validatedUrl = validateOutboundWebhookUrl(rawUrl);
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    return { validatedUrl };
  }

  const parsed = new URL(validatedUrl);
  const bareHost = parsed.hostname.replace(/^[|]$/g, '');

  if (net.isIP(bareHost) !== 0) {
    if (isBlockedIpAddress(bareHost)) {
      throw AppError.badRequest(
        'Outbound webhook URL cannot target private network addresses',
        'SSRF_BLOCKED_URL'
      );
    }
    return { validatedUrl };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(bareHost, { all: true });
  } catch {
    throw AppError.badRequest(
      'Outbound webhook hostname could not be resolved',
      'INVALID_WEBHOOK_URL'
    );
  }

  if (!records || records.length === 0) {
    throw AppError.badRequest(
      'Outbound webhook hostname did not resolve to any IP address',
      'INVALID_WEBHOOK_URL'
    );
  }

  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw AppError.badRequest(
        'Outbound webhook hostname resolved to a private or reserved IP address',
        'SSRF_BLOCKED_URL'
      );
    }
  }

  const pinned = records[0];
  const dispatcher = new Agent({
    connect: {
      lookup: (_hostname, _options, callback) => {
        callback(null, pinned.address, pinned.family);
      },
    },
  });

  return { validatedUrl, dispatcher };
}