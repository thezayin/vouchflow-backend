import { Request } from 'express';

export interface RequestForensics {
  ip: string;
  country: string | null;
  city: string | null;
  userAgent: string;
  deviceLabel: string;
  requestId: string | null;
}

export function summarizeUserAgent(ua: string): string {
  if (!ua || ua === 'unknown') return 'Unknown Device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua) && !/Chromium\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua) && !/Chrome\//.test(ua)
          ? 'Safari'
          : 'Client';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad|iOS/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'OS';
  return `${browser} on ${os}`;
}

function firstHeader(req: Request, names: string[]): string | null {
  for (const name of names) {
    const raw = req.header(name);
    if (raw && raw.trim()) {
      return raw.trim();
    }
  }
  return null;
}

export function extractRequestForensics(req: Request): RequestForensics {
  const rawCountry = firstHeader(req, [
    'cf-ipcountry',
    'cloudfront-viewer-country',
    'x-vercel-ip-country',
    'x-geo-country',
  ]);
  const country =
    rawCountry && rawCountry.toUpperCase() !== 'XX'
      ? rawCountry.toUpperCase()
      : null;

  const rawCity = firstHeader(req, [
    'cf-ipcity',
    'cloudfront-viewer-city',
    'x-vercel-ip-city',
    'x-geo-city',
  ]);
  const city = rawCity ? decodeURIComponent(rawCity) : null;

  const userAgent = req.header('user-agent') || 'unknown';

  return {
    ip: req.ip || 'unknown',
    country,
    city,
    userAgent,
    deviceLabel: summarizeUserAgent(userAgent),
    requestId: req.header('x-request-id') || null,
  };
}
