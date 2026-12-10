import { randomUUID } from 'node:crypto';
import type { IpcCommandPayloads, IpcCommandResults, TrackSummary } from '@music-bridge/contracts';
import { BridgeError } from '../shared/errors.js';
import { LYRICS_MATCH_ALGORITHM_VERSION } from './index.js';
import type { LyricsMatchRepository } from './repository.js';
import type { LyricsResolverProvider } from './resolver.js';
import { createLocalTrackSignature, type LocalTrackSignature } from './signature.js';

export function createMobileLyricsMatcher(repository: LyricsMatchRepository, provider: LyricsResolverProvider,
  active: (trackId: string) => LocalTrackSignature | undefined, changed: (signature: LocalTrackSignature) => Promise<void>) {
  const sessions = new Map<string, { scope: string; key: string; track: string; previous: string | null; until: number; choices: Map<string, TrackSummary> }>();
  return async function match(req: IpcCommandPayloads['lyrics.mobileMatch']): Promise<IpcCommandResults['lyrics.mobileMatch']> {
    const signature = active(req.track.id) ?? createLocalTrackSignature(req.track);
    const record = await repository.get(signature.key, LYRICS_MATCH_ALGORITHM_VERSION);
    const previous = record ? record.neteaseTrackId + '/' + record.createdAt : null;
    const now = Date.now();
    for (const [id, session] of sessions) if (session.until <= now) sessions.delete(id);
    if (req.action === 'list') {
      const candidates = await provider.searchTracks([req.track.title, ...req.track.artists].join(' '), { offset: 0, limit: 20 });
      const choices = new Map(candidates.items.map(track => ['candidate-' + randomUUID(), track]));
      const sessionId = 'session-' + randomUUID();
      for (const [id, s] of sessions) if (s.scope === req.scope && s.track === req.track.id) sessions.delete(id);
      if (sessions.size >= 128) throw new BridgeError('INTERNAL_ERROR', '歌词候选较多，请稍后再试。');
      sessions.set(sessionId, { scope: req.scope, key: signature.key, track: req.track.id, previous, until: now + 300_000, choices });
      return { bound: !!record, candidates: Array.from(choices, ([candidateId, track]) => ({
        candidateId, title: track.title, artists: track.artists, album: track.album,
        ...(track.durationMs === undefined ? {} : { durationMs: track.durationMs }),
      })), sessionId };
    }
    if (req.action === 'read') {
      return { bound: !!record, candidates: [], ...(record ? { lyrics: await provider.getLyrics(record.neteaseTrackId) } : {}) };
    }
    const session = sessions.get(req.sessionId ?? '');
    if (!session || session.scope !== req.scope || session.track !== req.track.id || session.key !== signature.key || session.previous !== previous) {
      throw new BridgeError('BAD_REQUEST', '歌词匹配已变化，请重新查看候选。');
    }
    sessions.delete(req.sessionId!);
    if (req.action === 'select') {
      const selected = session.choices.get(req.candidateId ?? '');
      if (!selected) throw new BridgeError('BAD_REQUEST', '请选择本次查询返回的歌词版本。');
      await repository.set({ signature, neteaseTrackId: selected.id, source: 'MANUAL', algorithmVersion: LYRICS_MATCH_ALGORITHM_VERSION });
    } else if (record) { await repository.delete(signature.key); }
    await changed(signature);
    return { bound: req.action === 'select', candidates: [] };
  };
}
