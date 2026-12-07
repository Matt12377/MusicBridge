import {
  isMousaFeedbackEventInput,
  isMousaHeartSourceKind,
  isMousaHeartToggleRequest,
  MOBILE_CODEC_LIMITS,
  parseMobileJson,
  type MobileHeaderPairs,
  type MobileJsonValue,
  type MobileTrack,
  type MousaDaily35Issue,
  type MousaFeedbackEventInput,
  type MousaFeedbackResult,
  type MousaHeartPlaylistPage,
  type MousaHeartSourceKind,
  type MousaHeartToggleRequest,
  type MousaHeartToggleResult,
  type MousaTasteProfileSummary,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';

export interface MobileDaily35Backend {
  dispatch(input: {
    method: string;
    path: string;
    query: MobileHeaderPairs;
    headers: MobileHeaderPairs;
    body: Uint8Array;
    accessToken: string | null;
    signal: AbortSignal;
  }): Promise<{ status: number; headers: MobileHeaderPairs; body: Uint8Array; beforeSend?: () => Promise<void> }>;
}

export interface MobileDaily35Port {
  listHearts(request: { offset?: number; limit?: number; source?: MousaHeartSourceKind | 'all'; query?: string }): Promise<MousaHeartPlaylistPage>;
  toggleHeart(request: MousaHeartToggleRequest): Promise<MousaHeartToggleResult>;
  getIssue(request: { timeZone?: string; targetClient: 'mobile' }): Promise<MousaDaily35Issue>;
  submitFeedback(request: { events: readonly MousaFeedbackEventInput[]; timeZone?: string; targetClient: 'mobile' }): Promise<MousaFeedbackResult>;
  getProfileSummary(): Promise<MousaTasteProfileSummary>;
}

const HEARTS_PATH = '/mobile/v1/mousa/hearts';
const HEARTS_TOGGLE_PATH = '/mobile/v1/mousa/hearts/toggle';
const DAILY35_PATH = '/mobile/v1/mousa/daily-35';
const DAILY35_FEEDBACK_PATH = '/mobile/v1/mousa/daily-35/feedback';
const PROFILE_PATH = '/mobile/v1/mousa/profile';
const RESOLVE_TRACK_PATH = '/mobile/v1/mousa/resolve-track';

export function isMobileDaily35Request(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return pathname === HEARTS_PATH || pathname === DAILY35_PATH || pathname === PROFILE_PATH || pathname === RESOLVE_TRACK_PATH;
  }
  if (method === 'POST') {
    return pathname === HEARTS_TOGGLE_PATH || pathname === DAILY35_FEEDBACK_PATH;
  }
  return false;
}

function encodeJsonReply(
  status: number,
  value: MobileJsonValue,
  beforeSend: () => Promise<void>,
): { status: number; headers: MobileHeaderPairs; body: Uint8Array; beforeSend: () => Promise<void> } {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return {
    status,
    headers: [
      ['Content-Type', 'application/json; charset=utf-8'],
      ['Content-Length', String(bytes.byteLength)],
      ['Cache-Control', 'private, no-store'],
    ],
    body: bytes,
    beforeSend,
  };
}

function queryMap(pairs: MobileHeaderPairs): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of pairs) {
    if (!map.has(k)) map.set(k, v);
  }
  return map;
}

function headerValue(headers: MobileHeaderPairs, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === lower) return v.trim() || undefined;
  }
  return undefined;
}

export function createMobileDaily35Backend(options: {
  auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'>;
  port: MobileDaily35Port;
  resolveTrack?(input: {
    principal: MobilePrincipal;
    sourceKind: MousaHeartSourceKind;
    sourceEntityId: string;
    title?: string;
    signal: AbortSignal;
  }): Promise<{ track: MobileTrack; beforeSend?: () => Promise<void> } | null>;
  assertCurrent(): void;
}): MobileDaily35Backend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      const beforeSend = async () => {
        options.assertCurrent();
        await options.auth.assertCurrent(principal);
      };

      const q = queryMap(input.query);

      if (input.method === 'GET' && input.path === HEARTS_PATH) {
        const rawOffset = Number(q.get('offset') ?? 0);
        const rawLimit = Number(q.get('limit') ?? 50);
        const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
        const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 200) : 50;
        const rawSource = q.get('source');
        const source: MousaHeartSourceKind | 'all' =
          rawSource && isMousaHeartSourceKind(rawSource) ? rawSource : 'all';
        const queryText = (q.get('query') ?? q.get('q'))?.trim().slice(0, 200) || undefined;
        const page = await options.port.listHearts({
          offset,
          limit,
          source,
          ...(queryText ? { query: queryText } : {}),
        });
        return encodeJsonReply(200, page as unknown as MobileJsonValue, beforeSend);
      }

      if (input.method === 'GET' && input.path === DAILY35_PATH) {
        const timeZone = q.get('timeZone')?.trim().slice(0, 128) || undefined;
        const issue = await options.port.getIssue({
          ...(timeZone ? { timeZone } : {}),
          targetClient: 'mobile',
        });
        return encodeJsonReply(200, issue as unknown as MobileJsonValue, beforeSend);
      }

      if (input.method === 'GET' && input.path === PROFILE_PATH) {
        const summary = await options.port.getProfileSummary();
        return encodeJsonReply(200, summary as unknown as MobileJsonValue, beforeSend);
      }

      if (input.method === 'GET' && input.path === RESOLVE_TRACK_PATH) {
        if (!options.resolveTrack) throw new MobileServiceError(404, 'RESOURCE_REVOKED');
        const rawKind = q.get('sourceKind');
        const rawEntityId = q.get('sourceEntityId')?.trim() ?? '';
        const title = q.get('title')?.trim().slice(0, 200) || undefined;
        if (!rawKind || !isMousaHeartSourceKind(rawKind) || !rawEntityId || rawEntityId.length > 256) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const resolved = await options.resolveTrack({
          principal,
          sourceKind: rawKind,
          sourceEntityId: rawEntityId,
          ...(title ? { title } : {}),
          signal: input.signal,
        });
        if (!resolved) throw new MobileServiceError(404, 'RESOURCE_REVOKED');
        const combinedBeforeSend = async () => {
          if (resolved.beforeSend) await resolved.beforeSend();
          await beforeSend();
        };
        return encodeJsonReply(200, resolved.track as unknown as MobileJsonValue, combinedBeforeSend);
      }

      if (input.method === 'POST' && input.path === HEARTS_TOGGLE_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS);
        if (!parsed.ok) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const toggleValue: unknown = parsed.value;
        if (!isMousaHeartToggleRequest(toggleValue)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const idem = headerValue(input.headers, 'idempotency-key') ?? toggleValue.idempotencyKey;
        const result = await options.port.toggleHeart({
          ...toggleValue,
          ...(idem ? { idempotencyKey: idem } : {}),
        });
        return encodeJsonReply(200, result as unknown as MobileJsonValue, beforeSend);
      }

      if (input.method === 'POST' && input.path === DAILY35_FEEDBACK_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const payload = parsed.value as Record<string, unknown>;
        if (!Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > 100) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const idemHeader = headerValue(input.headers, 'idempotency-key');
        const events: MousaFeedbackEventInput[] = [];
        for (let idx = 0; idx < payload.events.length; idx += 1) {
          const ev = payload.events[idx];
          if (!isMousaFeedbackEventInput(ev)) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          events.push({
            ...ev,
            deviceId: ev.deviceId ?? principal.deviceId,
            ...(ev.idempotencyKey ? {} : idemHeader ? { idempotencyKey: `${idemHeader}:${idx}` } : {}),
          });
        }
        const timeZone = typeof payload.timeZone === 'string' && payload.timeZone.trim()
          ? payload.timeZone.trim().slice(0, 128)
          : undefined;
        const result = await options.port.submitFeedback({
          events,
          ...(timeZone ? { timeZone } : {}),
          targetClient: 'mobile',
        });
        return encodeJsonReply(200, result as unknown as MobileJsonValue, beforeSend);
      }

      throw new MobileServiceError(404, 'INVALID_REQUEST');
    },
  };
}
