import {
  isMobileId, mobileCanonicalJson, mobileContentRequestSnapshot, parseMobileJson, MOBILE_CODEC_LIMITS,
  type MobileHeaderPairs, type MobileJsonValue,
} from '@music-bridge/contracts';
import type { MobileAuthService } from '../../../../packages/bridge-core/src/mobile/types.js';
import type { MobilePlaylistManageInput, MobilePlaylistManageReply } from '../../../../packages/bridge-core/src/mobile/content-state.js';
import { MobileServiceError, type MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';

export interface MobilePlaylistManageBackend {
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

const UPDATE_RE = /^\/mobile\/v1\/ui\/playlists\/([^/]+)$/u;
const REMOVE_TRACK_RE = /^\/mobile\/v1\/ui\/playlists\/([^/]+)\/tracks\/remove$/u;
const REORDER_TRACKS_RE = /^\/mobile\/v1\/ui\/playlists\/([^/]+)\/tracks\/reorder$/u;

export function isMobilePlaylistManageRequest(method: string, pathname: string): boolean {
  if (method === 'PATCH' || method === 'DELETE') return UPDATE_RE.test(pathname);
  if (method === 'POST') return REMOVE_TRACK_RE.test(pathname) || REORDER_TRACKS_RE.test(pathname);
  return false;
}

function encodeJsonReply(status: number, value: MobileJsonValue): { status: number; headers: MobileHeaderPairs; body: Uint8Array } {
  const bytes = new TextEncoder().encode(mobileCanonicalJson(value));
  return {
    status,
    headers: [['Content-Type', 'application/json; charset=utf-8'], ['Content-Length', String(bytes.byteLength)]],
    body: bytes,
  };
}

function decodePlaylistId(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!isMobileId(decoded)) throw new MobileServiceError(400, 'INVALID_REQUEST');
    return decoded;
  } catch (error) {
    if (error instanceof MobileServiceError) throw error;
    throw new MobileServiceError(400, 'INVALID_REQUEST');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function createMobilePlaylistManageBackend(options: {
  auth: MobileAuthService;
  playlistManage(principal: MobilePrincipal, mutation: MobilePlaylistManageInput, signal: AbortSignal): Promise<MobilePlaylistManageReply>;
  assertCurrent(): void;
}): MobilePlaylistManageBackend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');

      let mutation: MobilePlaylistManageInput;
      let expectedAccountDomain: string;

      if (input.method === 'DELETE') {
        const match = UPDATE_RE.exec(input.path);
        if (!match) throw new MobileServiceError(404, 'INVALID_REQUEST');
        const playlistId = decodePlaylistId(match[1]!);
        const queryMap = new Map<string, string>();
        for (const [k, v] of input.query) {
          if (queryMap.has(k)) throw new MobileServiceError(400, 'INVALID_REQUEST');
          queryMap.set(k, v);
        }
        const accountDomain = queryMap.get('accountDomain');
        const expectedCollectionRevision = queryMap.get('expectedCollectionRevision');
        if (queryMap.size !== 2 || !isMobileId(accountDomain) || !isMobileId(expectedCollectionRevision)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        expectedAccountDomain = accountDomain;
        mutation = { kind: 'delete', playlistId, expectedCollectionRevision, expectedAccountDomain };
      } else if (input.method === 'PATCH') {
        const match = UPDATE_RE.exec(input.path);
        if (!match) throw new MobileServiceError(404, 'INVALID_REQUEST');
        const playlistId = decodePlaylistId(match[1]!);
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value)) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const body = parsed.value;
        if (Reflect.ownKeys(body).length !== 3 || !isMobileId(body.accountDomain) || !isMobileId(body.expectedRevision) || !isPlainRecord(body.draft)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const draft = body.draft;
        if (Reflect.ownKeys(draft).length !== 3 || typeof draft.title !== 'string' || typeof draft.icon !== 'string' || typeof draft.description !== 'string') {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        expectedAccountDomain = body.accountDomain;
        mutation = {
          kind: 'update',
          playlistId,
          expectedRevision: body.expectedRevision,
          draft: { title: draft.title, icon: draft.icon, description: draft.description },
          expectedAccountDomain,
        };
      } else if (input.method === 'POST') {
        const removeMatch = REMOVE_TRACK_RE.exec(input.path);
        const reorderMatch = REORDER_TRACKS_RE.exec(input.path);
        if (!removeMatch && !reorderMatch) throw new MobileServiceError(404, 'INVALID_REQUEST');
        const playlistId = decodePlaylistId((removeMatch ?? reorderMatch)![1]!);
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value)) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const body = parsed.value;
        if (Reflect.ownKeys(body).length !== 3 || !isMobileId(body.accountDomain) || !isMobileId(body.expectedRevision)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        expectedAccountDomain = body.accountDomain;
        if (removeMatch) {
          const sel = mobileContentRequestSnapshot('favoriteTrackSelection', body.selection);
          if (!sel.ok) throw new MobileServiceError(400, 'INVALID_REQUEST');
          mutation = { kind: 'remove-track', playlistId, expectedRevision: body.expectedRevision, selection: sel.value, expectedAccountDomain };
        } else {
          if (!Array.isArray(body.orderedSelections) || body.orderedSelections.length > 20_000) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const orderedSelections = [];
          for (const rawSel of body.orderedSelections) {
            const sel = mobileContentRequestSnapshot('favoriteTrackSelection', rawSel);
            if (!sel.ok) throw new MobileServiceError(400, 'INVALID_REQUEST');
            orderedSelections.push(sel.value);
          }
          mutation = { kind: 'reorder-tracks', playlistId, expectedRevision: body.expectedRevision, orderedSelections, expectedAccountDomain };
        }
      } else {
        throw new MobileServiceError(404, 'INVALID_REQUEST');
      }

      const reply = await options.playlistManage(principal, mutation, input.signal);
      if (reply.kind === 'deleted') {
        if (reply.accountDomain !== expectedAccountDomain) throw new MobileServiceError(409, 'SOURCE_CHANGED');
        return encodeJsonReply(200, {
          accountDomain: reply.accountDomain,
          collectionRevision: reply.collectionRevision,
          deletedPlaylistId: reply.deletedPlaylistId,
        });
      }
      if (reply.receipt.accountDomain !== expectedAccountDomain) throw new MobileServiceError(409, 'SOURCE_CHANGED');
      return encodeJsonReply(200, reply.receipt as unknown as MobileJsonValue);
    },
  };
}
