import { isIP } from 'node:net';
import { BridgeError } from '../shared/errors.js';
import {
  QUALITY_LEVELS,
  type QualityLevel,
  type TransportSecurity,
} from './types.js';
import type { PageRequest } from '@music-bridge/contracts';
import type { PlaybackQualityPreference } from '@music-bridge/contracts';

export const MAX_LIBRARY_PAGE_LIMIT = 100 as const;
export const MAX_LIBRARY_PAGE_OFFSET = 1_000_000 as const;
export const MAX_SEARCH_QUERY_LENGTH = 100 as const;

const FORBIDDEN_TRUE_ENV_VARS = [
  'ENABLE_GENERAL_UNBLOCK',
  'ENABLE_PROXY',
  'ENABLE_RANDOM_CN_IP',
] as const;

function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export function enforceNeteaseSafetyEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const variable of FORBIDDEN_TRUE_ENV_VARS) {
    if (isTruthy(env[variable])) {
      throw new BridgeError(
        'CONFIG_INVALID',
        `${variable} must remain false. Music Bridge does not permit unblock, replacement-source, proxy-unlock, or random-IP behavior.`,
        { httpStatus: 500, details: { variable } },
      );
    }
    env[variable] = 'false';
  }
}

export function parseQuality(value: unknown): QualityLevel {
  if (typeof value !== 'string') {
    throw new BridgeError('BAD_REQUEST', 'quality must be a string', {
      httpStatus: 400,
    });
  }
  if (!QUALITY_LEVELS.includes(value as QualityLevel)) {
    throw new BridgeError(
      'BAD_REQUEST',
      `Unsupported quality: ${value}. Allowed: ${QUALITY_LEVELS.join(', ')}`,
      { httpStatus: 400 },
    );
  }
  return value as QualityLevel;
}

export function parseQualityPreference(value: unknown): PlaybackQualityPreference {
  if (value === undefined || value === null || value === '') return 'auto';
  if (typeof value !== 'string') {
    throw new BridgeError('BAD_REQUEST', 'qualityPreference must be a string', {
      httpStatus: 400,
    });
  }
  if (value === 'auto' || QUALITY_LEVELS.includes(value as QualityLevel)) {
    return value as PlaybackQualityPreference;
  }
  throw new BridgeError(
    'BAD_REQUEST',
    `Unsupported quality preference: ${value}. Allowed: auto, ${QUALITY_LEVELS.join(', ')}`,
    { httpStatus: 400 },
  );
}

export function resolveQualityPreference(preference: PlaybackQualityPreference): QualityLevel {
  return preference === 'auto' ? 'hires' : preference;
}

export function normalizeActualQuality(value: unknown): QualityLevel | 'unknown' {
  return typeof value === 'string' && QUALITY_LEVELS.includes(value as QualityLevel)
    ? value as QualityLevel
    : 'unknown';
}

export function qualityRank(value: unknown): number | undefined {
  const index = QUALITY_LEVELS.indexOf(value as QualityLevel);
  return index >= 0 ? index : undefined;
}

export function isQualityDowngrade(
  requested: QualityLevel,
  actual: unknown,
): boolean {
  const requestedRank = qualityRank(requested);
  const actualRank = qualityRank(actual);
  return requestedRank !== undefined && actualRank !== undefined && actualRank < requestedRank;
}

export function normalizeTrackId(value: unknown): string {
  const trackId = typeof value === 'number' ? String(value) : value;
  if (typeof trackId !== 'string' || !/^\d+$/.test(trackId)) {
    throw new BridgeError('BAD_REQUEST', 'trackId must be a positive numeric ID', {
      httpStatus: 400,
    });
  }
  if (trackId === '0') {
    throw new BridgeError('BAD_REQUEST', 'trackId must be greater than zero', {
      httpStatus: 400,
    });
  }
  return trackId;
}

export function normalizePageRequest(value: PageRequest): PageRequest {
  if (
    !Number.isSafeInteger(value.offset) ||
    value.offset < 0 ||
    value.offset > MAX_LIBRARY_PAGE_OFFSET ||
    !Number.isSafeInteger(value.limit) ||
    value.limit < 1 ||
    value.limit > MAX_LIBRARY_PAGE_LIMIT
  ) {
    throw new BridgeError('BAD_REQUEST', 'Invalid library page request', {
      httpStatus: 400,
    });
  }
  return value;
}

export function normalizeSearchQuery(value: string): string {
  const query = value.trim();
  if (query.length === 0 || query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new BridgeError('BAD_REQUEST', 'Invalid search query', {
      httpStatus: 400,
    });
  }
  return query;
}

export function assertSafeAudioUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BridgeError('TRACK_UNAVAILABLE', 'NetEase returned no playable URL', {
      httpStatus: 409,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new BridgeError('UNSAFE_UPSTREAM', 'NetEase returned an invalid URL', {
      cause: error,
      httpStatus: 502,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new BridgeError(
      'UNSAFE_UPSTREAM',
      'Only HTTPS audio upstreams are permitted',
      { httpStatus: 502 },
    );
  }

  const rawHost = parsed.hostname.toLowerCase();
  const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '0.0.0.0' ||
    hostname === '::' ||
    hostname === '::1'
  ) {
    throw new BridgeError('UNSAFE_UPSTREAM', 'Local upstream URLs are forbidden', {
      httpStatus: 502,
    });
  }

  if (isIP(hostname) !== 0 && isObviouslyPrivateIp(hostname)) {
    throw new BridgeError('UNSAFE_UPSTREAM', 'Private upstream IPs are forbidden', {
      httpStatus: 502,
    });
  }

  return parsed.toString();
}

export function resolveNeteaseAudioUrl(value: unknown): {
  upstreamUrl: string;
  transportSecurity: TransportSecurity;
} {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BridgeError('TRACK_UNAVAILABLE', 'NetEase returned no playable URL', {
      httpStatus: 409,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new BridgeError('UNSAFE_UPSTREAM', 'NetEase returned an invalid URL', {
      cause: error,
      httpStatus: 502,
    });
  }

  if (parsed.protocol === 'https:') {
    return {
      upstreamUrl: assertSafeAudioUrl(parsed.toString()),
      transportSecurity: 'https-native',
    };
  }

  if (parsed.protocol !== 'http:') {
    throw new BridgeError(
      'UNSAFE_UPSTREAM',
      'Only HTTPS audio upstreams or approved NetEase HTTP candidates are permitted',
      { httpStatus: 502 },
    );
  }

  const trimmedValue = value.trim();
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmedValue)?.[1] ?? '';
  if (
    parsed.username ||
    parsed.password ||
    authority.includes('@') ||
    parsed.hash ||
    trimmedValue.includes('#')
  ) {
    throw new BridgeError(
      'UNSAFE_UPSTREAM',
      'NetEase HTTP upgrade candidates cannot contain userinfo or fragments',
      { httpStatus: 502 },
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const ipLiteral = isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
  const isNeteaseCdn =
    hostname === 'music.126.net' || hostname.endsWith('.music.126.net');
  if (ipLiteral || !isNeteaseCdn) {
    throw new BridgeError(
      'UNSAFE_UPSTREAM',
      'Only NetEase CDN HTTP candidates may be upgraded to HTTPS',
      { httpStatus: 502 },
    );
  }

  if (parsed.port !== '' && parsed.port !== '80') {
    throw new BridgeError(
      'UNSAFE_UPSTREAM',
      'NetEase HTTP upgrade candidates must use the default port',
      { httpStatus: 502 },
    );
  }

  if (parsed.port === '80') parsed.port = '';
  parsed.protocol = 'https:';
  return {
    upstreamUrl: assertSafeAudioUrl(parsed.toString()),
    transportSecurity: 'https-upgraded',
  };
}

function isObviouslyPrivateIp(hostname: string): boolean {
  const clean = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : hostname.toLowerCase();
  if (clean.includes(':')) {
    const mappedV4 = /^(?:0*:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(clean);
    if (mappedV4) return isObviouslyPrivateIp(mappedV4[1]!);
    const mappedHex = /^(?:0*:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(clean);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16), lo = parseInt(mappedHex[2]!, 16);
      return isObviouslyPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    return (
      clean === '::' ||
      clean === '::1' ||
      clean.startsWith('fc') ||
      clean.startsWith('fd') ||
      /^fe[89ab]/u.test(clean) ||
      clean.startsWith('ff')
    );
  }

  const parts = clean.split('.').map(Number);
  const [a, b] = parts;
  if (a === undefined || b === undefined) return true;
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 0 ||
    a >= 224
  );
}
