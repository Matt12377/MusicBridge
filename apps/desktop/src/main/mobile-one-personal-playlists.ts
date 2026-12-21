import type {
  MobileOnePlaylistFollowItemInput,
  MobilePersonalPlaylistRecord,
  MobileTrack,
} from '@music-bridge/contracts';
import type { MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';
import type { DesktopContentContext } from './desktop-personal-content.js';
import { listener } from './family-directory.js';

export type MobileOnePersonalPlaylistSnapshotResult =
  | {
      readonly status: 'unchanged';
      readonly playlistId: string;
      readonly sourceRevision: string;
    }
  | {
      readonly status: 'ready';
      readonly playlistId: string;
      readonly playlistTitle: string;
      readonly sourceRevision: string;
      readonly items: readonly MobileOnePlaylistFollowItemInput[];
    }
  | {
      /** Confirmed absent from an authoritative, healthy live playlist directory. */
      readonly status: 'deleted';
      readonly playlistId: string;
    }
  | {
      /** Source returned a known-older / stale snapshot; caller MUST retain existing state! */
      readonly status: 'stale';
      readonly reason: string;
    }
  | {
      /** Content service offline, unready, timed out, or incomplete page; caller MUST NEVER clear existing state! */
      readonly status: 'unavailable';
      readonly reason: string;
    };

export interface MobileOnePersonalPlaylistProvider {
  readAuthoritativePlaylist(
    input: {
      readonly datasetId: string;
      readonly memberId: string;
      readonly playlistId: string;
      readonly knownSourceRevision: string | null;
    },
    signal: AbortSignal,
  ): Promise<MobileOnePersonalPlaylistSnapshotResult>;
}

function makeInternalMemberPrincipal(ctx: DesktopContentContext, memberId: string): MobilePrincipal {
  return {
    serverId: ctx.serverId,
    datasetId: ctx.datasetId,
    deviceId: `mousa-one-autofollow-${memberId}`,
    accountDomain: 'local-only',
    deviceEpoch: 1,
    generation: 1,
    accessTokenHash: '0'.repeat(64),
    accessExpiresAt: '2099-01-01T00:00:00.000Z',
  };
}

/**
 * Authoritative read-only bridge from Mac's personal playlists (`contentPort`) into Mousa One auto-follow.
 *
 * Safety invariants:
 * - Any unavailable context, RPC failure, cursor loop, or count mismatch returns `{ status: 'unavailable' }`
 *   so followed playlists are NEVER wiped on transient errors!
 * - Returns `{ status: 'unchanged' }` when `playlistRevision === knownSourceRevision` (zero empty-list ambiguity).
 * - Preserves exact 0-based track order, duplicates, and non-local items for ordered slot sync.
 */
export function createDesktopPersonalPlaylistProvider(options: {
  getContext(): DesktopContentContext | null;
}): MobileOnePersonalPlaylistProvider {
  return {
    async readAuthoritativePlaylist(input, signal): Promise<MobileOnePersonalPlaylistSnapshotResult> {
      const ctx = options.getContext();
      if (!ctx) {
        return { status: 'unavailable', reason: 'content_context_not_ready' };
      }
      if (ctx.datasetId !== input.datasetId) {
        return { status: 'unavailable', reason: 'dataset_mismatch' };
      }
      return await listener.run(input.memberId, async () => {
        try {
          const principal = makeInternalMemberPrincipal(ctx, input.memberId);
          const scope = await ctx.contentPort.resolveScope(principal, signal);
          if (!scope) {
            return { status: 'unavailable', reason: 'scope_unavailable' };
          }

          // 1. Page through authoritative personal playlist directory to locate target playlist.
          // Fail-closed: ONLY treat the playlist as `deleted` if we reached the definitive final page
          // (`!body.nextCursor`) without pagination cap, cursor loop, or collectionRevision drift!
          const MAX_DIRECTORY_PAGES = 50;
          const MAX_TRACK_PAGES = 50;
          let found: MobilePersonalPlaylistRecord | null = null;
          let directoryExhausted = false;
          let expectedCollectionRevision: string | null = null;
          let listCursor: string | undefined;
          const seenListCursors = new Set<string>();
          for (let page = 0; page < MAX_DIRECTORY_PAGES; page += 1) {
            const snap = await ctx.contentPort.content.dispatch({
              operation: 'listPersonalPlaylists',
              scope,
              request: {
                path: '/mobile/v1/ui/playlists',
                pathParameters: {},
                query: {
                  accountDomain: scope.accountDomain,
                  limit: 100,
                  ...(listCursor ? { cursor: listCursor } : {}),
                },
                body: null,
              },
              signal,
            });
            await snap.beforeSend();
            const body = snap.reply.body;
            if (!body || !Array.isArray(body.items)) {
              return { status: 'unavailable', reason: 'playlist_directory_invalid_payload' };
            }
            if (typeof body.collectionRevision === 'string' && body.collectionRevision.length > 0) {
              if (expectedCollectionRevision === null) {
                expectedCollectionRevision = body.collectionRevision;
              } else if (body.collectionRevision !== expectedCollectionRevision) {
                return { status: 'unavailable', reason: 'playlist_directory_revision_drifted' };
              }
            }
            const match = body.items.find((p) => p && typeof p.playlistId === 'string' && p.playlistId === input.playlistId) ?? null;
            if (match) {
              found = match;
              break;
            }
            if (!body.nextCursor) {
              directoryExhausted = true;
              break;
            }
            if (typeof body.nextCursor !== 'string' || !body.items.length || seenListCursors.has(body.nextCursor)) {
              return { status: 'unavailable', reason: 'playlist_directory_cursor_unstable' };
            }
            seenListCursors.add(body.nextCursor);
            listCursor = body.nextCursor;
          }

          if (!found) {
            if (!directoryExhausted) {
              return { status: 'unavailable', reason: 'playlist_directory_pagination_incomplete' };
            }
            return { status: 'deleted', playlistId: input.playlistId };
          }

          if (
            found.playlistId !== input.playlistId ||
            typeof found.playlistRevision !== 'string' ||
            found.playlistRevision.length === 0 ||
            typeof found.trackCount !== 'number' ||
            !Number.isSafeInteger(found.trackCount) ||
            found.trackCount < 0
          ) {
            return { status: 'unavailable', reason: 'playlist_record_invalid' };
          }

          if (input.knownSourceRevision && found.playlistRevision === input.knownSourceRevision) {
            return {
              status: 'unchanged',
              playlistId: found.playlistId,
              sourceRevision: found.playlistRevision,
            };
          }

          // 2. Load ALL ordered tracks pinned to `found.playlistRevision`.
          // Fail-closed on playlistId mismatch, revision drift, trackCount drift, cap overflow, or incomplete pages.
          const tracks: MobileTrack[] = [];
          let tracksExhausted = false;
          let trackCursor: string | undefined;
          const seenTrackCursors = new Set<string>();
          let latestPlaylist: MobilePersonalPlaylistRecord = found;
          for (let page = 0; page < MAX_TRACK_PAGES; page += 1) {
            const snap = await ctx.contentPort.content.dispatch({
              operation: 'listPersonalPlaylistTracks',
              scope,
              request: {
                path: `/mobile/v1/ui/playlists/${encodeURIComponent(found.playlistId)}/tracks`,
                pathParameters: { playlistId: found.playlistId },
                query: {
                  accountDomain: scope.accountDomain,
                  playlistRevision: found.playlistRevision,
                  limit: 100,
                  ...(trackCursor ? { cursor: trackCursor } : {}),
                },
                body: null,
              },
              signal,
            });
            await snap.beforeSend();
            const body = snap.reply.body;
            if (!body || !body.playlist || !Array.isArray(body.items)) {
              return { status: 'unavailable', reason: 'playlist_tracks_invalid_payload' };
            }
            latestPlaylist = body.playlist;
            if (latestPlaylist.playlistId !== found.playlistId) {
              return { status: 'unavailable', reason: 'playlist_id_mismatch' };
            }
            if (latestPlaylist.playlistRevision !== found.playlistRevision) {
              return { status: 'unavailable', reason: 'playlist_revision_drifted_during_read' };
            }
            if (
              typeof latestPlaylist.trackCount !== 'number' ||
              !Number.isSafeInteger(latestPlaylist.trackCount) ||
              latestPlaylist.trackCount !== found.trackCount
            ) {
              return { status: 'unavailable', reason: 'playlist_track_count_drifted' };
            }
            for (const item of body.items) {
              if (!item || typeof item.id !== 'string' || item.id.length === 0) {
                return { status: 'unavailable', reason: 'playlist_track_item_invalid' };
              }
            }
            tracks.push(...body.items);
            if (tracks.length > found.trackCount) {
              return { status: 'unavailable', reason: 'playlist_track_count_exceeded' };
            }
            if (!body.nextCursor) {
              tracksExhausted = true;
              break;
            }
            if (typeof body.nextCursor !== 'string' || !body.items.length || seenTrackCursors.has(body.nextCursor)) {
              return { status: 'unavailable', reason: 'playlist_tracks_cursor_unstable' };
            }
            seenTrackCursors.add(body.nextCursor);
            trackCursor = body.nextCursor;
          }

          if (!tracksExhausted) {
            return { status: 'unavailable', reason: 'playlist_tracks_pagination_incomplete' };
          }

          if (tracks.length !== latestPlaylist.trackCount) {
            return { status: 'unavailable', reason: 'playlist_track_count_mismatch' };
          }

          const items: MobileOnePlaylistFollowItemInput[] = tracks.map((tr) => ({
            trackId: tr.source === 'local' ? (tr.sourceItemId || tr.id) : tr.id,
            ...(tr.title ? { title: tr.title } : {}),
          }));

          return {
            status: 'ready',
            playlistId: latestPlaylist.playlistId,
            playlistTitle: latestPlaylist.title,
            sourceRevision: latestPlaylist.playlistRevision,
            items,
          };
        } catch {
          return { status: 'unavailable', reason: 'personal_playlist_read_failed' };
        }
      });
    },
  };
}
