import { createHash } from 'node:crypto';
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

import type { ListeningPage } from './mobile-listening-browser.js';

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
  prepareMember?(member: string): Promise<void>;
  memberAccount?(): Promise<boolean>;
  matchLyrics?(req: import('@music-bridge/contracts').IpcCommandPayloads['lyrics.mobileMatch']): Promise<import('@music-bridge/contracts').IpcCommandResults['lyrics.mobileMatch']>;
  control?(body: Record<string, unknown>, principal: MobilePrincipal, operation: string, signal: AbortSignal): Promise<string>;
  browse?(query: ReadonlyMap<string, string>, principal: MobilePrincipal, signal: AbortSignal): Promise<ListeningPage>;
  listHearts(request: { offset?: number; limit?: number; source?: MousaHeartSourceKind | 'all'; query?: string }): Promise<MousaHeartPlaylistPage>;
  toggleHeart(request: MousaHeartToggleRequest): Promise<MousaHeartToggleResult>;
  syncHearts?(): Promise<{ synced: number; totalActive: number }>;
  getIssue(request: { timeZone?: string; refresh?: boolean; targetClient: 'mobile' }): Promise<MousaDaily35Issue>;
  submitFeedback(request: { events: readonly MousaFeedbackEventInput[]; timeZone?: string; targetClient: 'mobile' }): Promise<MousaFeedbackResult>;
  getProfileSummary(): Promise<MousaTasteProfileSummary>;
}

const HEARTS_PATH = '/mobile/v1/mousa/hearts';
const HEARTS_TOGGLE_PATH = '/mobile/v1/mousa/hearts/toggle';
const HEARTS_SET_PATH = '/mobile/v1/mousa/hearts/set';
const DAILY35_PATH = '/mobile/v1/mousa/daily-35';
const DAILY35_FEEDBACK_PATH = '/mobile/v1/mousa/daily-35/feedback';
const RENEW_PATH = DAILY35_PATH + '/renew';
const SYNC_PATH = HEARTS_PATH + '/sync';
const PROFILE_PATH = '/mobile/v1/mousa/profile';
const RESOLVE_TRACK_PATH = '/mobile/v1/mousa/resolve-track';

export function isMobileDaily35Request(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return pathname === '/mobile/v1/mousa/member' || pathname === '/mobile/v1/mousa/browse' || pathname === HEARTS_PATH || pathname === DAILY35_PATH || pathname === PROFILE_PATH || pathname === RESOLVE_TRACK_PATH;
  }
  if (method === 'POST') {
    return pathname === '/mobile/v1/mousa/member' || pathname === '/mobile/v1/mousa/lyrics-version' || pathname === '/mobile/v1/mousa/listening-action' || pathname === HEARTS_TOGGLE_PATH || pathname === HEARTS_SET_PATH || pathname === DAILY35_FEEDBACK_PATH || pathname === RENEW_PATH || pathname === SYNC_PATH;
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

import {listener,owner,type FamilyDirectory} from './family-directory.js';
export function createMobileDaily35Backend(options: {
  family?: FamilyDirectory;
  auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'>;
  port: MobileDaily35Port;
  albumTitle?(principal: MobilePrincipal, albumId: string, signal: AbortSignal): Promise<string>;
  resolveTrack?(input: {
    principal: MobilePrincipal;
    sourceKind: MousaHeartSourceKind;
    sourceEntityId: string;
    title?: string;
    signal: AbortSignal;
  }): Promise<{ track: MobileTrack; beforeSend?: () => Promise<void> } | null>;
  assertCurrent(): void;
}): MobileDaily35Backend {
  const actions = new Map<string, { body: string; at: number; result: Promise<string> }>();
  const renewals = new Map<string, { at: number; result: Promise<MousaDaily35Issue> }>();
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      options.assertCurrent();
      const identity = input.path === '/mobile/v1/mousa/member';
      const family = options.family;
      const {deviceId,deviceEpoch}=principal;
      if (identity && input.method==='POST') {
        const body=parseMobileJson(input.body,MOBILE_CODEC_LIMITS,'request');
        if (!family || !body.ok || !body.value || typeof body.value!=='object' || Array.isArray(body.value)
          || Object.keys(body.value).length!==1 || typeof body.value.handoff!=='string') throw new MobileServiceError(400,'INVALID_REQUEST');
        await options.auth.assertCurrent(principal);
        options.assertCurrent();
        try { family.confirm(deviceId,deviceEpoch,body.value.handoff); }
        catch { throw new MobileServiceError(409,'SOURCE_CHANGED'); }
      }
      if (family) family.contact(deviceId,deviceEpoch,identity && input.method==='GET' ? queryMap(input.query) : undefined);
      const profile=identity ? family?.status(deviceId,deviceEpoch) : undefined;
      const id=family ? (identity ? profile?.member : family.lookup(deviceId,deviceEpoch)) : owner;
      const beforeSend = async () => {
        options.assertCurrent();
        await options.auth.assertCurrent(principal);
        options.assertCurrent();
        if (family) {
          const fresh=family.status(deviceId,deviceEpoch);
          if (fresh?.member!==id || fresh?.handoff!==profile?.handoff) throw new MobileServiceError(409,'SOURCE_CHANGED');
        }
      };
      if (profile?.handoff) {
        return encodeJsonReply(200, {bound:true, handoff:profile.handoff, name:family!.member(profile.member).name,
          primary:id===owner,scope:createHash('sha256').update(principal.datasetId+'|'+id).digest('hex')},beforeSend);
      }
      if (!id) {
        if (identity) return encodeJsonReply(200,{bound:false},beforeSend);
        throw new MobileServiceError(403,'RESOURCE_REVOKED');
      }
      return listener.run(id, async () => {
      await options.port.prepareMember?.(id);
      if (identity) {
        const member = options.family?.member(id);
        return encodeJsonReply(200, {bound:true,scope:createHash('sha256').update(principal.datasetId+'|'+id).digest('hex'),name:member?.name ?? '主账号',primary:id===owner,
          ...(profile ? {deviceLabel:profile.label} : {}),linked:(await options.port.memberAccount?.()) ?? false},beforeSend);
      }
      const q = queryMap(input.query);
      if (input.method === 'POST' && input.path === '/mobile/v1/mousa/lyrics-version') {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value) || !options.port.matchLyrics || !options.resolveTrack) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const b = parsed.value as Record<string, unknown>;
        if ((b.action !== 'read' && b.action !== 'list' && b.action !== 'select' && b.action !== 'revoke') || typeof b.trackId !== 'string'
          || typeof b.versionId !== 'string' || typeof b.contentRevision !== 'string') throw new MobileServiceError(400, 'INVALID_REQUEST');
        const selected = await options.resolveTrack({ principal, sourceKind: 'local', sourceEntityId: b.trackId, signal: input.signal });
        const t = selected?.track;
        if (!t || t.id !== b.trackId || t.versionId !== b.versionId || t.contentRevision !== b.contentRevision || t.availability !== 'available') throw new MobileServiceError(409, 'SOURCE_CHANGED');
        const album = options.albumTitle ? await options.albumTitle(principal, t.albumId, input.signal) : '';
        await selected?.beforeSend?.(); await beforeSend();
        const req = { action: b.action, scope: createHash('sha256').update(JSON.stringify([principal.datasetId, principal.deviceId, principal.deviceEpoch, principal.accountDomain, t.versionId, t.contentRevision])).digest('hex'), track: { id: t.id.split(':')[2]!, title: t.title, artists: t.artists, album,
          ...(t.editionLabel ? { version: t.editionLabel } : {}), ...(t.durationMs === null ? {} : { durationMs: t.durationMs }) },
          ...(typeof b.sessionId === 'string' ? { sessionId: b.sessionId } : {}), ...(typeof b.candidateId === 'string' ? { candidateId: b.candidateId } : {}) } as const;
        const result = await options.port.matchLyrics(req);
        return encodeJsonReply(200, { bound: result.bound, candidates: result.candidates, sessionId: result.sessionId ?? null,
          lines: result.lyrics?.lines.slice(0, 2000).map(line => ({ text: line.text, startMs: line.startMs, translation: line.translation ?? null })) ?? [] } as unknown as MobileJsonValue, beforeSend);
      }
      if (input.method === 'POST' && input.path === '/mobile/v1/mousa/listening-action') {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        const operation = headerValue(input.headers, 'idempotency-key');
        if (!options.port.control || !parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)
          || !operation || !/^[a-f0-9-]{36}$/iu.test(operation)) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const key = JSON.stringify([principal.datasetId, principal.deviceId, principal.deviceEpoch, principal.accountDomain, id, operation]);
        const body = JSON.stringify(parsed.value), now = Date.now();
        for (const [id, old] of actions) if (now - old.at > 300_000) actions.delete(id);
        await beforeSend();
        let saved = actions.get(key);
        if (saved && saved.body !== body) throw new MobileServiceError(409, 'IDEMPOTENCY_CONFLICT');
        if (!saved) {
          if (actions.size >= 256) throw new MobileServiceError(503, 'BUSY');
          const result = options.port.control(parsed.value as Record<string, unknown>, principal, operation, input.signal);
          saved = { body, at: now, result }; actions.set(key, saved);
          void result.catch(() => { if (actions.get(key)?.result === result) actions.delete(key); });
        }
        return encodeJsonReply(200, { message: await saved.result }, beforeSend);
      }
      if (input.method === 'GET' && input.path === '/mobile/v1/mousa/browse') {
        if (!options.port.browse) throw new MobileServiceError(404, 'RESOURCE_REVOKED');
        await beforeSend();
        const result = await options.port.browse(q, principal, input.signal);
        return encodeJsonReply(200, result as unknown as MobileJsonValue, beforeSend);
      }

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

      if (input.method === 'POST' && (input.path === RENEW_PATH || input.path === SYNC_PATH)) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        if (input.path === SYNC_PATH) {
          if (!options.port.syncHearts) throw new MobileServiceError(503, 'BUSY');
          const result = await options.port.syncHearts();
          return encodeJsonReply(200, result, beforeSend);
        }
        const zone = (parsed.value as Record<string, unknown>).timeZone;
        const idem = headerValue(input.headers, 'idempotency-key');
        if (typeof zone !== 'string' || !zone || zone.length > 128 || !idem || idem.length > 128) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const key = JSON.stringify([principal.datasetId, principal.accountDomain, principal.deviceId, principal.deviceEpoch, id, zone, idem]);
        const now = Date.now();
        for (const [id, old] of renewals) if (now - old.at > 120_000) renewals.delete(id);
        let saved = renewals.get(key);
        if (!saved) {
          if (renewals.size >= 256) throw new MobileServiceError(503, 'BUSY');
          const result = options.port.getIssue({ timeZone: zone, refresh: true, targetClient: 'mobile' });
          saved = { at: now, result };
          renewals.set(key, saved);
          void result.catch(() => { if (renewals.get(key)?.result === result) renewals.delete(key); });
        }
        return encodeJsonReply(200, await saved.result as unknown as MobileJsonValue, beforeSend);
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

      if (input.method === 'POST' && (input.path === HEARTS_TOGGLE_PATH || input.path === HEARTS_SET_PATH)) {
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
            // 服务端认证主体强制覆盖设备归属，客户端不可伪造 deviceId
            deviceId: principal.deviceId,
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
      });
    },
  };
}
