import {listener} from './family-directory.js'
import { parseMobileTrackId } from '../../../../packages/bridge-core/src/mobile/local-album-identity.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, realpath, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dialog, type BrowserWindow } from 'electron';
import {
  isMobileId, mobileContentRequestSnapshot,
  type MobileFavoriteAlbumRecord, type MobileFavoriteAlbumState,
  type MobilePersonalPlaylistReceipt, type MobilePersonalPlaylistRecord,
  type MobileTrack, type MobileTrackSelection, type SmartPlaylistCommandPayloads,
} from '@music-bridge/contracts';
import type { createMainMobileContentPort } from './mobile-content-port.js';
import type { MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';

export type DesktopPersonalContentRequest =
  | { action: 'listPlaylists' }
  | { action: 'listPlaylistTracks'; playlistId: string; playlistRevision: string }
  | { action: 'createPlaylist'; expectedCollectionRevision: string; draft: { title: string; icon: string; description: string }; initialTrack?: MobileTrackSelection | null }
  | { action: 'updatePlaylist'; playlistId: string; expectedRevision: string; draft: { title: string; icon: string; description: string } }
  | { action: 'addPlaylistTrack'; playlistId: string; expectedRevision: string; selection: MobileTrackSelection }
  | { action: 'removePlaylistTrack'; playlistId: string; expectedRevision: string; selection: MobileTrackSelection }
  | { action: 'reorderPlaylistTracks'; playlistId: string; expectedRevision: string; orderedSelections: MobileTrackSelection[] }
  | { action: 'deletePlaylist'; playlistId: string; expectedCollectionRevision: string }
  | { action: 'listFavorites' }
  | { action: 'setAlbumFavorite'; albumId: string; source: 'local' | 'netease'; expectedRevision: string; isFavorite: boolean }
  | { action: 'setTrackFavorite'; trackId: string; albumId: string; source: 'local' | 'netease'; versionId: string; contentRevision: string; expectedRevision: string; isFavorite: boolean }
  | { action: 'exportPlaylistM3u8'; playlistId: string; playlistRevision: string }
  | { action: 'exportCsv'; filename: string; content: string };

export type DesktopPersonalContentResult =
  | { available: false; reason: string }
  | { available: true; action: 'listPlaylists'; accountDomain: string; collectionRevision: string; items: readonly MobilePersonalPlaylistRecord[] }
  | { available: true; action: 'listPlaylistTracks'; accountDomain: string; playlist: MobilePersonalPlaylistRecord; items: readonly MobileTrack[] }
  | { available: true; action: 'receipt'; receipt: MobilePersonalPlaylistReceipt }
  | { available: true; action: 'deleted'; accountDomain: string; collectionRevision: string; deletedPlaylistId: string }
  | { available: true; action: 'listFavorites'; accountDomain: string; favoritesRevision: string; items: readonly MobileFavoriteAlbumRecord[] }
  | { available: true; action: 'favoriteState'; state: MobileFavoriteAlbumState }
  | { available: true; action: 'exported'; exported: boolean; trackCount: number };

export interface DesktopContentContext {
  serverId: string;
  datasetId: string;
  contentPort: ReturnType<typeof createMainMobileContentPort>;
}

const UNAVAILABLE_REASON = '请先在「设置 → 设备与连接」开启移动连接服务，即可在 Mac 与 iPhone 之间实时共享个人歌单与我的收藏。';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

function makeDesktopPrincipal(ctx: DesktopContentContext): MobilePrincipal {
  return {
    serverId: ctx.serverId,
    datasetId: ctx.datasetId,
    deviceId: 'desktop-mac-'+(listener.getStore() ?? 'owner'),
    accountDomain: 'local-only',
    deviceEpoch: 1,
    generation: 1,
    accessTokenHash: '0'.repeat(64),
    accessExpiresAt: '2099-01-01T00:00:00.000Z',
  };
}

function sanitizeFileName(raw: string): string {
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'playlist';
}

export function createDesktopPersonalContentService(options: {
  getContext(): DesktopContentContext | null;
  getWindow(): BrowserWindow | null;
  getDataDirectory?: () => string | null;
  resolveLocalTrackFilePath?: (trackId: string) => string | null;
  onPersonalPlaylistChanged?: (playlistId: string) => void;
}) {
  const notifyPlaylistChanged = (playlistId: string): void => {
    try {
      options.onPersonalPlaylistChanged?.(playlistId);
    } catch {
      // 自动刷新歌单跟进失败不能影响 Mac 个人歌单编辑成功回执
    }
  };
  async function resolveLocalPathsBatch(trackIds: readonly string[]): Promise<Map<string, { filePath: string; startMs?: number; endMs?: number }>> {
    const out = new Map<string, { filePath: string; startMs?: number; endMs?: number }>();
    if (trackIds.length === 0) return out;
    if (options.resolveLocalTrackFilePath) {
      for (const id of trackIds) {
        const p = options.resolveLocalTrackFilePath(id);
        if (p) out.set(id, { filePath: p });
      }
      return out;
    }
    const dataDir = options.getDataDirectory?.();
    if (!dataDir) return out;
    const dbPath = path.join(dataDir, 'collection.v1.sqlite');
    if (!existsSync(dbPath)) return out;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
      const stmt = db.prepare(`
        SELECT a.relative AS relative, sr.data AS rootData, t.data AS trackData
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        JOIN source_roots sr ON sr.id = a.source_root_id
        WHERE t.id = ?
        LIMIT 1
      `);
      for (const id of trackIds) {
        if (out.has(id)) continue;
        try {
          const row = stmt.get(id) as { relative?: string; rootData?: string; trackData?: string } | undefined;
          if (!row?.relative || !row.rootData) continue;
          const rootObj = JSON.parse(row.rootData) as { authorized?: unknown; path?: unknown };
          if (rootObj.authorized !== true || typeof rootObj.path !== 'string' || !rootObj.path) continue;
          const rootPath = path.resolve(rootObj.path);
          const fullPath = path.resolve(rootPath, row.relative);
          if (!fullPath.startsWith(rootPath + path.sep)) continue;
          const [authorizedRoot, actual] = await Promise.all([realpath(rootPath), realpath(fullPath)]);
          if (!actual.startsWith(authorizedRoot + path.sep) || !(await stat(actual)).isFile()) continue;
          await access(actual, constants.R_OK);
          let startMs: number | undefined;
          let endMs: number | undefined;
          if (row.trackData) {
            const trackObj = JSON.parse(row.trackData) as {
              segment?: { startFrame?: string | number; endFrameExclusive?: string | number; timebaseHz?: number };
            };
            const seg = trackObj.segment;
            if (seg && typeof seg.timebaseHz === 'number' && seg.timebaseHz > 0 && seg.startFrame !== undefined) {
              const sf = Number(seg.startFrame);
              if (Number.isFinite(sf) && sf >= 0) startMs = Math.round((sf / seg.timebaseHz) * 1000);
              if (seg.endFrameExclusive !== undefined) {
                const ef = Number(seg.endFrameExclusive);
                if (Number.isFinite(ef) && ef > sf) endMs = Math.round((ef / seg.timebaseHz) * 1000);
              }
            }
          }
          out.set(id, { filePath: fullPath, ...(startMs !== undefined ? { startMs } : {}), ...(endMs !== undefined ? { endMs } : {}) });
        } catch {
          // 忽略单条损坏元数据
        }
      }
    } catch {
      // 忽略只读库异常
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
    return out;
  }

  async function loadAllPlaylistTracks(
    ctx: DesktopContentContext,
    scope: Awaited<ReturnType<DesktopContentContext['contentPort']['resolveScope']>>,
    playlistId: string,
    playlistRevision: string,
    signal: AbortSignal,
  ): Promise<{ accountDomain: string; playlist: MobilePersonalPlaylistRecord; items: MobileTrack[] }> {
    const items: MobileTrack[] = [];
    let cursor: string | undefined;
    let playlist: MobilePersonalPlaylistRecord | undefined;
    const cursors = new Set<string>();
    for (;;) {
      const snap = await ctx.contentPort.content.dispatch({
        operation: 'listPersonalPlaylistTracks',
        scope,
        request: {
          path: `/mobile/v1/ui/playlists/${encodeURIComponent(playlistId)}/tracks`,
          pathParameters: { playlistId },
          query: {
            accountDomain: scope.accountDomain,
            playlistRevision,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          },
          body: null,
        },
        signal,
      });
      await snap.beforeSend();
      const body = snap.reply.body;
      playlist = body.playlist;
      items.push(...body.items);
      if (!body.nextCursor) break;
      if (!body.items.length || cursors.has(body.nextCursor)) throw new Error('歌单分页已变化，请刷新后重试。');
      cursors.add(body.nextCursor);
      cursor = body.nextCursor;
    }
    if (!playlist) throw new Error('歌单曲目读取失败。');
    return { accountDomain: scope.accountDomain, playlist, items };
  }

  return {
    async saveSmartPlaylist(request: SmartPlaylistCommandPayloads['smartPlaylist.saveToPersonalPlaylist']) {
      const ctx = options.getContext();
      if (!ctx) return null;
      const playlistId = randomUUID(), title = request.name.trim(), ids = [...new Set(request.trackIds)];
      const reply = await ctx.contentPort.playlistManage(makeDesktopPrincipal(ctx), {
        kind: 'import-smart', playlistId, title, description: request.description?.trim() ?? '', trackIds: ids,
      }, AbortSignal.timeout(100_000));
      if (reply.kind !== 'receipt') throw new Error('歌单保存未获确认。');
      return { playlistId, name: title, savedCount: reply.receipt.playlist.trackCount, skippedCount: request.trackIds.length - ids.length };
    },
    async handle(raw: unknown, requester?: MobilePrincipal, signal?: AbortSignal): Promise<DesktopPersonalContentResult> {
      if (!isPlainObject(raw) || typeof raw.action !== 'string') {
        throw new Error('无效的个人内容请求。');
      }
      if (raw.action === 'exportCsv') {
        if (typeof raw.filename !== 'string' || typeof raw.content !== 'string' || raw.content.length > 16 * 1024 * 1024) {
          throw new Error('CSV 导出参数无效。');
        }
        const win = options.getWindow();
        const safeName = `${sanitizeFileName(raw.filename.replace(/\.csv$/iu, ''))}.csv`;
        const save = win
          ? await dialog.showSaveDialog(win, {
            title: '导出收藏清单（CSV）',
            defaultPath: safeName,
            filters: [{ name: 'CSV 表格文件', extensions: ['csv'] }],
          })
          : await dialog.showSaveDialog({
            title: '导出收藏清单（CSV）',
            defaultPath: safeName,
            filters: [{ name: 'CSV 表格文件', extensions: ['csv'] }],
          });
        if (save.canceled || !save.filePath) {
          return { available: true, action: 'exported', exported: false, trackCount: 0 };
        }
        await writeFile(save.filePath, `\uFEFF${raw.content}`, 'utf8');
        return { available: true, action: 'exported', exported: true, trackCount: raw.content.split('\n').length - 1 };
      }
      const ctx = options.getContext();
      if (!ctx) {
        return { available: false, reason: UNAVAILABLE_REASON };
      }
      const controller = new AbortController();
      if (requester && (raw.action !== 'exportPlaylistM3u8' || requester.datasetId !== ctx.datasetId || requester.serverId !== ctx.serverId)) throw new Error('歌单连接已变化。');
      const principal = requester ?? makeDesktopPrincipal(ctx);
      const scope = await ctx.contentPort.resolveScope(principal, controller.signal);

      switch (raw.action) {
        case 'listPlaylists': {
          const items: MobilePersonalPlaylistRecord[] = [];
          let cursor: string | undefined;
          let collectionRevision = '';
          for (let page = 0; page < 40; page++) {
            const snap = await ctx.contentPort.content.dispatch({
              operation: 'listPersonalPlaylists',
              scope,
              request: {
                path: '/mobile/v1/ui/playlists',
                pathParameters: {},
                query: { limit: 100, ...(cursor ? { cursor } : {}) },
                body: null,
              },
              signal: controller.signal,
            });
            await snap.beforeSend();
            collectionRevision = snap.reply.body.collectionRevision;
            items.push(...snap.reply.body.items);
            if (!snap.reply.body.nextCursor) break;
            cursor = snap.reply.body.nextCursor;
          }
          return { available: true, action: 'listPlaylists', accountDomain: scope.accountDomain, collectionRevision, items };
        }

        case 'listPlaylistTracks': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.playlistRevision)) throw new Error('歌单标识无效。');
          const loaded = await loadAllPlaylistTracks(ctx, scope, raw.playlistId, raw.playlistRevision, controller.signal);
          return { available: true, action: 'listPlaylistTracks', ...loaded };
        }

        case 'createPlaylist': {
          if (!isMobileId(raw.expectedCollectionRevision) || !isPlainObject(raw.draft)) throw new Error('新建歌单参数无效。');
          const d = raw.draft;
          if (typeof d.title !== 'string' || typeof d.icon !== 'string' || typeof d.description !== 'string') {
            throw new Error('歌单信息不完整。');
          }
          let initialTrack: MobileTrackSelection | null = null;
          if (raw.initialTrack != null) {
            const sel = mobileContentRequestSnapshot('favoriteTrackSelection', raw.initialTrack);
            if (!sel.ok) throw new Error('初始曲目选择无效。');
            initialTrack = sel.value;
          }
          const snap = await ctx.contentPort.content.dispatch({
            operation: 'createPersonalPlaylist',
            scope,
            request: {
              path: '/mobile/v1/ui/playlists',
              pathParameters: {},
              query: {},
              idempotencyKey: randomUUID(),
              body: {
                accountDomain: scope.accountDomain,
                expectedCollectionRevision: raw.expectedCollectionRevision,
                draft: { title: d.title, icon: d.icon as MobilePersonalPlaylistRecord['icon'], description: d.description },
                ...(initialTrack ? { initialTrack } : {}),
              },
            },
            signal: controller.signal,
          });
          await snap.beforeSend();
          return { available: true, action: 'receipt', receipt: snap.reply.body };
        }

        case 'updatePlaylist': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.expectedRevision) || !isPlainObject(raw.draft)) {
            throw new Error('更新歌单参数无效。');
          }
          const d = raw.draft;
          if (typeof d.title !== 'string' || typeof d.icon !== 'string' || typeof d.description !== 'string') {
            throw new Error('歌单草稿字段无效。');
          }
          const reply = await ctx.contentPort.playlistManage(principal, {
            kind: 'update',
            playlistId: raw.playlistId,
            expectedRevision: raw.expectedRevision,
            draft: { title: d.title, icon: d.icon, description: d.description },
          }, controller.signal);
          if (reply.kind !== 'receipt') throw new Error('歌单更新回执无效。');
          notifyPlaylistChanged(raw.playlistId);
          return { available: true, action: 'receipt', receipt: reply.receipt };
        }

        case 'addPlaylistTrack': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.expectedRevision)) throw new Error('添加歌曲参数无效。');
          const sel = mobileContentRequestSnapshot('favoriteTrackSelection', raw.selection);
          if (!sel.ok) throw new Error('歌曲选择无效。');
          const snap = await ctx.contentPort.content.dispatch({
            operation: 'addPersonalPlaylistTrack',
            scope,
            request: {
              path: `/mobile/v1/ui/playlists/${encodeURIComponent(raw.playlistId)}/tracks`,
              pathParameters: { playlistId: raw.playlistId },
              query: {},
              idempotencyKey: randomUUID(),
              body: {
                accountDomain: scope.accountDomain,
                expectedRevision: raw.expectedRevision,
                selection: sel.value,
              },
            },
            signal: controller.signal,
          });
          await snap.beforeSend();
          notifyPlaylistChanged(raw.playlistId);
          return { available: true, action: 'receipt', receipt: snap.reply.body };
        }

        case 'removePlaylistTrack': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.expectedRevision)) throw new Error('移除歌曲参数无效。');
          const sel = mobileContentRequestSnapshot('favoriteTrackSelection', raw.selection);
          if (!sel.ok) throw new Error('歌曲选择无效。');
          const reply = await ctx.contentPort.playlistManage(principal, {
            kind: 'remove-track',
            playlistId: raw.playlistId,
            expectedRevision: raw.expectedRevision,
            selection: sel.value,
          }, controller.signal);
          if (reply.kind !== 'receipt') throw new Error('移出歌曲回执无效。');
          notifyPlaylistChanged(raw.playlistId);
          return { available: true, action: 'receipt', receipt: reply.receipt };
        }

        case 'reorderPlaylistTracks': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.expectedRevision) || !Array.isArray(raw.orderedSelections)) {
            throw new Error('调整顺序参数无效。');
          }
          const orderedSelections: MobileTrackSelection[] = [];
          for (const item of raw.orderedSelections) {
            const sel = mobileContentRequestSnapshot('favoriteTrackSelection', item);
            if (!sel.ok) throw new Error('曲目顺序包含无效条目。');
            orderedSelections.push(sel.value);
          }
          const reply = await ctx.contentPort.playlistManage(principal, {
            kind: 'reorder-tracks',
            playlistId: raw.playlistId,
            expectedRevision: raw.expectedRevision,
            orderedSelections,
          }, controller.signal);
          if (reply.kind !== 'receipt') throw new Error('排序回执无效。');
          notifyPlaylistChanged(raw.playlistId);
          return { available: true, action: 'receipt', receipt: reply.receipt };
        }

        case 'deletePlaylist': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.expectedCollectionRevision)) throw new Error('删除歌单参数无效。');
          const reply = await ctx.contentPort.playlistManage(principal, {
            kind: 'delete',
            playlistId: raw.playlistId,
            expectedCollectionRevision: raw.expectedCollectionRevision,
          }, controller.signal);
          if (reply.kind !== 'deleted') throw new Error('删除歌单回执无效。');
          notifyPlaylistChanged(raw.playlistId);
          return {
            available: true,
            action: 'deleted',
            accountDomain: reply.accountDomain,
            collectionRevision: reply.collectionRevision,
            deletedPlaylistId: reply.deletedPlaylistId,
          };
        }

        case 'listFavorites': {
          const items: MobileFavoriteAlbumRecord[] = [];
          let cursor: string | undefined;
          let favoritesRevision = '';
          for (let page = 0; page < 40; page++) {
            const snap = await ctx.contentPort.content.dispatch({
              operation: 'listFavoriteAlbums',
              scope,
              request: {
                path: '/mobile/v1/ui/favorites/albums',
                pathParameters: {},
                query: { limit: 100, ...(cursor ? { cursor } : {}) },
                body: null,
              },
              signal: controller.signal,
            });
            await snap.beforeSend();
            favoritesRevision = snap.reply.body.favoritesRevision;
            items.push(...snap.reply.body.items);
            if (!snap.reply.body.nextCursor) break;
            cursor = snap.reply.body.nextCursor;
          }
          return { available: true, action: 'listFavorites', accountDomain: scope.accountDomain, favoritesRevision, items };
        }

        case 'setAlbumFavorite': {
          if (!isMobileId(raw.albumId) || (raw.source !== 'local' && raw.source !== 'netease')
            || !isMobileId(raw.expectedRevision) || typeof raw.isFavorite !== 'boolean') {
            throw new Error('专辑收藏参数无效。');
          }
          const snap = await ctx.contentPort.content.dispatch({
            operation: 'setAlbumFavorite',
            scope,
            request: {
              path: `/mobile/v1/ui/favorites/albums/${encodeURIComponent(raw.albumId)}`,
              pathParameters: { albumId: raw.albumId },
              query: {},
              idempotencyKey: randomUUID(),
              body: {
                source: raw.source,
                isFavorite: raw.isFavorite,
                accountDomain: scope.accountDomain,
                expectedRevision: raw.expectedRevision,
              },
            },
            signal: controller.signal,
          });
          await snap.beforeSend();
          return { available: true, action: 'favoriteState', state: snap.reply.body };
        }

        case 'setTrackFavorite': {
          if (!isMobileId(raw.trackId) || !isMobileId(raw.albumId)
            || (raw.source !== 'local' && raw.source !== 'netease')
            || !isMobileId(raw.versionId) || !isMobileId(raw.contentRevision)
            || !isMobileId(raw.expectedRevision) || typeof raw.isFavorite !== 'boolean') {
            throw new Error('单曲收藏参数无效。');
          }
          const snap = await ctx.contentPort.content.dispatch({
            operation: 'setTrackFavorite',
            scope,
            request: {
              path: `/mobile/v1/ui/favorites/tracks/${encodeURIComponent(raw.trackId)}`,
              pathParameters: { trackId: raw.trackId },
              query: {},
              idempotencyKey: randomUUID(),
              body: {
                source: raw.source,
                albumId: raw.albumId,
                versionId: raw.versionId,
                contentRevision: raw.contentRevision,
                isFavorite: raw.isFavorite,
                accountDomain: scope.accountDomain,
                expectedRevision: raw.expectedRevision,
              },
            },
            signal: controller.signal,
          });
          await snap.beforeSend();
          return { available: true, action: 'favoriteState', state: snap.reply.body };
        }

        case 'exportPlaylistM3u8': {
          if (!isMobileId(raw.playlistId) || !isMobileId(raw.playlistRevision)) throw new Error('导出参数无效。');
          const loaded = await loadAllPlaylistTracks(ctx, scope, raw.playlistId, raw.playlistRevision, controller.signal);
          const win = options.getWindow();
          const save = win
            ? await dialog.showSaveDialog(win, {
              title: '导出个人歌单（M3U8）',
              defaultPath: `${sanitizeFileName(loaded.playlist.title)}.m3u8`,
              filters: [{ name: 'M3U8 播放列表', extensions: ['m3u8'] }],
            })
            : await dialog.showSaveDialog({
              title: '导出个人歌单（M3U8）',
              defaultPath: `${sanitizeFileName(loaded.playlist.title)}.m3u8`,
              filters: [{ name: 'M3U8 播放列表', extensions: ['m3u8'] }],
            });
          if (save.canceled || !save.filePath) {
            return { available: true, action: 'exported', exported: false, trackCount: 0 };
          }
          const localIds = loaded.items
            .filter(t => t.source === 'local')
            .map(t => parseMobileTrackId(t.id, ctx.datasetId)?.trackId ?? t.sourceItemId ?? t.id)
            .filter((v): v is string => typeof v === 'string' && v.length > 0);
          const localPathMap = await resolveLocalPathsBatch(localIds);

          const oneLine = (value: string): string => value.replace(/[\r\n\0]+/gu, ' ');
          const lines = ['#EXTM3U', `#PLAYLIST:${oneLine(loaded.playlist.title)}`];
          let resolvedLocalCount = 0;
          let unresolvedCount = 0;
          for (const track of loaded.items) {
            const sec = track.durationMs && track.durationMs > 0 ? Math.round(track.durationMs / 1000) : -1;
            const artist = track.artists.join(' / ') || 'Unknown Artist';
            const localKey = track.source === 'local' ? (parseMobileTrackId(track.id, ctx.datasetId)?.trackId ?? track.sourceItemId ?? track.id) : '';
            const resolved = localKey ? localPathMap.get(localKey) : undefined;
            if (resolved && !/[\r\n\0]/u.test(resolved.filePath)) {
              // F08: 已授权本地曲目导出标准 POSIX 绝对路径，第三方播放器可直接打开播放
              lines.push(`#EXTINF:${sec},${oneLine(artist)} - ${oneLine(track.title)}`);
              if (resolved.startMs !== undefined) {
                lines.push(`#EXT-X-MOUSA-SEGMENT:startMs=${resolved.startMs}${resolved.endMs !== undefined ? `,endMs=${resolved.endMs}` : ''}`);
              }
              lines.push(resolved.filePath);
              resolvedLocalCount += 1;
            } else {
              // 云端或暂不可定位本地文件的条目明确注释说明，绝不写入无法解析的私有 mousa:// 伪地址
              lines.push(`#EXT-X-MOUSA-UNAVAILABLE:${track.source} | ${oneLine(artist)} - ${oneLine(track.title)}（云端曲目或本地授权路径不可用，无法由外部播放器直接读取）`);
              unresolvedCount += 1;
            }
          }
          if (unresolvedCount > 0 && resolvedLocalCount === 0) {
            lines.push('#EXT-X-MOUSA-NOTE:该歌单当前无可导出的本地授权文件路径。');
          }
          signal?.throwIfAborted();
          await ctx.contentPort.assertScope(scope);
          await writeFile(save.filePath, lines.join('\n') + '\n', 'utf8');
          return { available: true, action: 'exported', exported: true, trackCount: resolvedLocalCount };
        }

        default:
          throw new Error('不支持的个人内容操作。');
      }
    },
  };
}
