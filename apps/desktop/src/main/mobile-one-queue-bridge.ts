import type {
  MobileOneQueueEntry,
  MobileOneQueueRepeatMode,
  MobileOneQueueShuffleMode,
  PlaybackSnapshot,
} from '@music-bridge/contracts';
import type { OneSyncStore } from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';

export interface OneQueueResolvedPlayTarget {
  readonly source: 'local' | 'netease';
  readonly localTrackUuid?: string;
  readonly sourceItemId?: string;
  readonly playbackTrackId: string;
  readonly resolvedVersionId?: string | null;
  readonly resolvedContentRevision?: string | null;
}

/**
 * Strictly zero-volume playback driver for Mac desktop & N200 shared-queue continuation.
 * Exposes NO volume, mute, gain, or LS28 preamp controls.
 */
export interface OneQueuePlaybackDriver {
  getPlaybackState(): Promise<PlaybackSnapshot>;
  playLocalTrack(localTrackUuid: string): Promise<{ ok: boolean; message?: string }>;
  playNeteaseTrack(sourceItemId: string): Promise<unknown>;
  seek(positionMs: number): Promise<unknown>;
  pause(): Promise<unknown>;
  /** Optional gapless next-track pre-staging hook (e.g. UPnP SetNextAVTransportURI / CoreAudio gapless). */
  stageNextLocalTrack?(localTrackUuid: string): Promise<{ ok: boolean; message?: string }>;
  /** Clears any pre-staged next track without interrupting the currently playing track. */
  clearStagedNext?(): Promise<void>;
  resolveEntryTrack?(
    datasetId: string,
    entry: MobileOneQueueEntry,
    signal?: AbortSignal,
  ): Promise<OneQueueResolvedPlayTarget | null>;
}

interface StagedNextQueueEntry {
  readonly entryId: string;
  readonly index: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly playbackTrackId: string;
  readonly entriesRevision: string;
  readonly repeatMode: MobileOneQueueRepeatMode;
}

export interface OneQueueBridgeStatus {
  readonly attached: boolean;
  readonly mode: 'detached' | 'active' | 'exhausted';
  readonly datasetId: string | null;
  readonly memberId: string | null;
  readonly activeEntryId: string | null;
  readonly activeIndex: number | null;
  readonly activeTrackId: string | null;
  readonly activeVersionId?: string | null;
  readonly activeContentRevision?: string | null;
  readonly stagedNextEntryId?: string | null;
  readonly stagedNextTrackId?: string | null;
  readonly queueRevision: string | null;
  readonly entriesRevision: string | null;
  readonly roundId: string | null;
  readonly totalEntries: number;
  readonly repeatMode: MobileOneQueueRepeatMode | null;
  readonly shuffleMode: MobileOneQueueShuffleMode | null;
  readonly lastSyncedPositionMs: number;
  readonly lastError: string | null;
}

export interface OneQueueBridgeAttachResult {
  readonly ok: boolean;
  readonly reason?:
    | 'empty_queue'
    | 'entry_not_found'
    | 'track_unplayable'
    | 'output_unavailable'
    | 'queue_revision_conflict'
    | 'entries_revision_conflict'
    | 'entry_version_mismatch';
  readonly message?: string;
  readonly currentQueueRevision?: string;
  readonly currentEntriesRevision?: string;
  readonly currentRoundId?: string;
  readonly entry?: MobileOneQueueEntry;
  readonly status: OneQueueBridgeStatus;
}

export interface OneQueueBridgeAdvanceResult {
  readonly ok: boolean;
  readonly reachedEnd: boolean;
  readonly skippedCount: number;
  readonly entry?: MobileOneQueueEntry;
  readonly message?: string;
  readonly status: OneQueueBridgeStatus;
}

function defaultResolveEntryTrack(entry: MobileOneQueueEntry): OneQueueResolvedPlayTarget {
  if (entry.source === 'netease') {
    const rawId = entry.trackId.startsWith('netease:') ? entry.trackId.slice('netease:'.length) : entry.trackId;
    return { source: 'netease', sourceItemId: rawId, playbackTrackId: rawId };
  }
  // Support canonical `mt:<datasetId>:<localTrackUuid>:<groupId>` and synthetic `local:<id>` forms
  const mtMatch = /^mt:[^:]+:([^:]+):/u.exec(entry.trackId);
  if (mtMatch?.[1]) {
    return { source: 'local', localTrackUuid: mtMatch[1], playbackTrackId: mtMatch[1] };
  }
  const localUuid = entry.trackId.startsWith('local:') ? entry.trackId.slice('local:'.length) : entry.trackId;
  return { source: 'local', localTrackUuid: localUuid, playbackTrackId: localUuid };
}

function trackIdsMatch(observedId: string, expectedPlaybackId: string, entryTrackId: string): boolean {
  if (observedId === expectedPlaybackId || observedId === entryTrackId) return true;
  if (observedId === `netease:${expectedPlaybackId}` || `netease:${observedId}` === expectedPlaybackId) return true;
  if (observedId === `local:${expectedPlaybackId}` || `local:${observedId}` === expectedPlaybackId) return true;
  return false;
}

/**
 * Bounded sliding-window continuation bridge between `OneSyncStore`'s member-scoped
 * long shared queue (up to 250,000 tracks) and Mac desktop / UPnP N200 playback.
 *
 * Core invariants:
 * - Explicit activation ONLY (`attachAndPlay` via desktop IPC or explicit `handoff_to_home` with
 *   `followSharedQueue: true`). Reconnect, queue sync, or `takeover_remote` NEVER hijack playback.
 * - Reads bounded windows (`limit <= 2`) from SQLite on demand — never loads 149,750 tracks into RAM.
 * - Progress write-back uses `set_cursor` (`O(log N)`, ~1 ms) and NEVER mutates `entriesRevision`.
 * - Non-repeat (`repeatMode === 'off'`) stops cleanly at end of queue (`stop_no_autoplay`) while
 *   preserving all queue entries, `roundId`, and `entriesRevision`.
 * - External Mac or legacy iPhone playback takeover cleanly detaches without truncating the queue.
 * - Strictly zero volume / mute / gain controls (LS28 manual remote only).
 */
export class OneQueuePlaybackBridge {
  private readonly hostDeviceId: string;
  private readonly progressSyncDeltaMs: number;
  private readonly maxConsecutiveFailures: number;

  private attached = false;
  private mode: 'detached' | 'active' | 'exhausted' = 'detached';
  private datasetId: string | null = null;
  private memberId: string | null = null;
  private activeEntryId: string | null = null;
  private activeEntryTrackId: string | null = null;
  private activeEntryVersionId: string | null = null;
  private activeEntryContentRevision: string | null = null;
  private activePlaybackTrackId: string | null = null;
  private activeIndex: number | null = null;
  private sawPlayingActiveTrack = false;
  private lastObservedPositionMs = 0;
  private lastSyncedPositionMs = 0;
  private lastError: string | null = null;
  private dispatchInFlight = false;
  private attachGeneration = 0;
  private stageGeneration = 0;
  private stagedNext: StagedNextQueueEntry | null = null;
  private stagedForEntriesRevision: string | null = null;
  private stagedForRepeatMode: MobileOneQueueRepeatMode | null = null;
  private stageTail: Promise<void> = Promise.resolve();
  private tailPromise: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: OneSyncStore,
    private readonly driver: OneQueuePlaybackDriver,
    options?: {
      hostDeviceId?: string;
      progressSyncDeltaMs?: number;
      maxConsecutiveFailures?: number;
    },
  ) {
    this.hostDeviceId = options?.hostDeviceId ?? 'mac:desktop-host';
    this.progressSyncDeltaMs = options?.progressSyncDeltaMs ?? 5_000;
    this.maxConsecutiveFailures = options?.maxConsecutiveFailures ?? 5;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tailPromise.then(fn, fn);
    this.tailPromise = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  isAttachedFor(datasetId: string, memberId: string): boolean {
    return this.attached && this.datasetId === datasetId && this.memberId === memberId;
  }

  getStatus(queryScope?: { datasetId: string; memberId: string }): OneQueueBridgeStatus {
    const ds = queryScope?.datasetId ?? this.datasetId;
    const mem = queryScope?.memberId ?? this.memberId;
    const head = ds && mem ? this.store.getQueueHead(ds, mem) : null;
    const sameScope = !queryScope || (this.datasetId === queryScope.datasetId && this.memberId === queryScope.memberId);
    return {
      attached: sameScope ? this.attached : false,
      mode: sameScope ? this.mode : 'detached',
      datasetId: ds,
      memberId: mem,
      activeEntryId: sameScope ? this.activeEntryId : null,
      activeIndex: sameScope ? this.activeIndex : null,
      activeTrackId: sameScope ? this.activeEntryTrackId : null,
      activeVersionId: sameScope ? this.activeEntryVersionId : null,
      activeContentRevision: sameScope ? this.activeEntryContentRevision : null,
      stagedNextEntryId: sameScope ? (this.stagedNext?.entryId ?? null) : null,
      stagedNextTrackId: sameScope ? (this.stagedNext?.trackId ?? null) : null,
      queueRevision: head?.queueRevision ?? null,
      entriesRevision: head?.entriesRevision ?? null,
      roundId: head?.roundId ?? null,
      totalEntries: head?.totalEntries ?? 0,
      repeatMode: head?.repeatMode ?? null,
      shuffleMode: head?.shuffleMode ?? null,
      lastSyncedPositionMs: sameScope ? this.lastSyncedPositionMs : 0,
      lastError: sameScope ? this.lastError : null,
    };
  }

  private writeBackCursor(
    datasetId: string,
    memberId: string,
    entryId: string | null,
    positionMs: number,
    actorDeviceId?: string,
  ): void {
    const boundedPos = Math.max(0, Math.trunc(positionMs));
    try {
      this.store.mutateQueue(
        { datasetId, memberId, deviceId: actorDeviceId ?? this.hostDeviceId, deviceEpoch: 1 },
        {
          action: 'set_cursor',
          ...(entryId !== null ? { currentEntryId: entryId } : {}),
          positionMs: boundedPos,
        },
      );
      this.lastSyncedPositionMs = boundedPos;
    } catch {
      // If the entry was concurrently removed by another device, never throw during background progress writeback
    }
  }

  private async dispatchEntry(
    datasetId: string,
    entry: MobileOneQueueEntry,
    positionMs: number,
  ): Promise<
    | { ok: true; playbackTrackId: string }
    | { ok: false; reason: 'track_unplayable' | 'entry_version_mismatch'; message: string }
  > {
    const resolved = this.driver.resolveEntryTrack
      ? await this.driver.resolveEntryTrack(datasetId, entry)
      : defaultResolveEntryTrack(entry);
    if (!resolved) {
      return { ok: false, reason: 'track_unplayable', message: `曲目「${entry.title}」当前不可播放或原件不可用。` };
    }
    if (
      (resolved.resolvedVersionId !== undefined && resolved.resolvedVersionId !== entry.versionId) ||
      (resolved.resolvedContentRevision !== undefined && resolved.resolvedContentRevision !== entry.contentRevision)
    ) {
      return {
        ok: false,
        reason: 'entry_version_mismatch',
        message: `队列曲目「${entry.title}」的版本或内容修订与当前曲库不一致，已拒绝误投。`,
      };
    }
    this.dispatchInFlight = true;
    try {
      if (resolved.source === 'local') {
        if (!resolved.localTrackUuid) {
          return { ok: false, reason: 'track_unplayable', message: `曲目「${entry.title}」缺少本地曲目标识。` };
        }
        const res = await this.driver.playLocalTrack(resolved.localTrackUuid);
        if (!res.ok) {
          return { ok: false, reason: 'track_unplayable', message: res.message ?? `曲目「${entry.title}」启动家用输出失败。` };
        }
      } else {
        if (!resolved.sourceItemId) {
          return { ok: false, reason: 'track_unplayable', message: `曲目「${entry.title}」缺少在线曲目标识。` };
        }
        await this.driver.playNeteaseTrack(resolved.sourceItemId);
      }
      if (positionMs > 0) {
        await this.driver.seek(positionMs).catch(() => undefined);
      }
      return { ok: true, playbackTrackId: resolved.playbackTrackId };
    } catch (error) {
      return { ok: false, reason: 'track_unplayable', message: error instanceof Error ? error.message : '播放驱动启动失败。' };
    } finally {
      this.dispatchInFlight = false;
    }
  }

  private runStageExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.stageTail.then(fn, fn);
    this.stageTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private clearStagedNextState(notifyDriver: boolean): void {
    this.stageGeneration += 1;
    this.stagedNext = null;
    this.stagedForEntriesRevision = null;
    this.stagedForRepeatMode = null;
    if (notifyDriver && this.driver.clearStagedNext) {
      const clearFn = this.driver.clearStagedNext;
      void this.runStageExclusive(async () => {
        await clearFn().catch(() => undefined);
      });
    }
  }

  /**
   * Computes and pre-stages the exact next local track in the member's shared queue (bounded O(log N)
   * SQLite read of 1 entry) so `BridgeController` / `UpnpOutputAdapter` can invoke `SetNextAVTransportURI`
   * on Aurender N200 or gapless pre-buffer on CoreAudio DAC without loading the full queue into RAM.
   *
   * Concurrency invariants:
   * - Synchronously stamps `(stagedForEntriesRevision, stagedForRepeatMode)` and `stageGeneration`
   *   BEFORE any await so concurrent `playback.progress` / `playback.snapshot` ticks never abort or
   *   restart an in-flight pre-stage for the same queue revision.
   * - Serializes every `clearStagedNext` and `stageNextLocalTrack` driver call through `stageTail`
   *   so a stale clear can NEVER out-of-order wipe a newer pre-staged track.
   */
  private refreshStagedNext(attachGen: number): Promise<void> {
    if (!this.driver.stageNextLocalTrack) return Promise.resolve();
    if (!this.attached || attachGen !== this.attachGeneration || !this.datasetId || !this.memberId) {
      return Promise.resolve();
    }
    const ds = this.datasetId;
    const mem = this.memberId;
    const activePlaybackId = this.activePlaybackTrackId;
    const activeEntryId = this.activeEntryId;
    if (!activePlaybackId || !activeEntryId) return Promise.resolve();

    const head = this.store.getQueueHead(ds, mem);
    const currentEntriesRev = head.entriesRevision ?? head.queueRevision;
    // Stamp target revision/mode synchronously BEFORE awaiting so in-flight progress ticks stay calm.
    this.stagedForEntriesRevision = currentEntriesRev;
    this.stagedForRepeatMode = head.repeatMode;
    const myStageGen = ++this.stageGeneration;

    return this.runStageExclusive(async () => {
      if (!this.attached || attachGen !== this.attachGeneration || myStageGen !== this.stageGeneration) {
        return;
      }
      const liveHead = this.store.getQueueHead(ds, mem);
      const liveEntriesRev = liveHead.entriesRevision ?? liveHead.queueRevision;
      this.stagedForEntriesRevision = liveEntriesRev;
      this.stagedForRepeatMode = liveHead.repeatMode;

      const clearDriverIfNeeded = async (): Promise<void> => {
        if (this.stagedNext !== null) {
          this.stagedNext = null;
          await this.driver.clearStagedNext?.().catch(() => undefined);
        }
      };

      if (liveHead.totalEntries <= 1 || liveHead.repeatMode === 'one') {
        await clearDriverIfNeeded();
        return;
      }

      let curIdx = this.activeIndex ?? 0;
      const curWin = this.store.readQueueWindow(ds, mem, { aroundEntryId: activeEntryId, windowRadius: 0 });
      if (curWin.entries.length > 0 && curWin.entries[0]!.entryId === activeEntryId) {
        curIdx = curWin.startIndex;
        this.activeIndex = curIdx;
      }

      let nextIdx: number | null = null;
      if (curIdx + 1 < liveHead.totalEntries) {
        nextIdx = curIdx + 1;
      } else if (liveHead.repeatMode === 'all') {
        nextIdx = 0;
      }

      if (nextIdx === null) {
        await clearDriverIfNeeded();
        return;
      }

      const nextWin = this.store.readQueueWindow(ds, mem, { offset: nextIdx, limit: 1 });
      const nextEntry = nextWin.entries[0];
      if (!nextEntry || nextEntry.source !== 'local') {
        await clearDriverIfNeeded();
        return;
      }

      if (
        this.stagedNext &&
        this.stagedNext.entryId === nextEntry.entryId &&
        this.stagedNext.versionId === nextEntry.versionId &&
        this.stagedNext.contentRevision === nextEntry.contentRevision &&
        this.stagedNext.entriesRevision === liveEntriesRev &&
        this.stagedNext.repeatMode === liveHead.repeatMode
      ) {
        return;
      }

      const resolved = this.driver.resolveEntryTrack
        ? await this.driver.resolveEntryTrack(ds, nextEntry)
        : defaultResolveEntryTrack(nextEntry);
      if (!this.attached || attachGen !== this.attachGeneration || myStageGen !== this.stageGeneration) {
        return;
      }

      const versionMismatch =
        !resolved ||
        resolved.source !== 'local' ||
        !resolved.localTrackUuid ||
        (resolved.resolvedVersionId !== undefined && resolved.resolvedVersionId !== nextEntry.versionId) ||
        (resolved.resolvedContentRevision !== undefined && resolved.resolvedContentRevision !== nextEntry.contentRevision) ||
        // Skip gapless pre-stage for exact identical back-to-back track IDs so natural idle->advance stays unambiguous.
        trackIdsMatch(resolved.playbackTrackId, activePlaybackId, this.activeEntryTrackId ?? '');

      if (versionMismatch) {
        await clearDriverIfNeeded();
        return;
      }

      const res = await this.driver.stageNextLocalTrack!(resolved.localTrackUuid).catch(() => ({ ok: false }));
      if (!this.attached || attachGen !== this.attachGeneration || myStageGen !== this.stageGeneration) {
        if (res.ok) {
          // Runs strictly inside `stageTail` BEFORE any newer queued stage/clear executes!
          await this.driver.clearStagedNext?.().catch(() => undefined);
        }
        return;
      }
      if (res.ok) {
        this.stagedNext = {
          entryId: nextEntry.entryId,
          index: nextIdx,
          trackId: nextEntry.trackId,
          versionId: nextEntry.versionId,
          contentRevision: nextEntry.contentRevision,
          playbackTrackId: resolved.playbackTrackId,
          entriesRevision: liveEntriesRev,
          repeatMode: liveHead.repeatMode,
        };
      } else {
        this.stagedNext = null;
      }
    });
  }

  private reconcileStagedNextOnQueueChange(): void {
    if (!this.attached || !this.driver.stageNextLocalTrack || !this.datasetId || !this.memberId) return;
    const head = this.store.getQueueHead(this.datasetId, this.memberId);
    const rev = head.entriesRevision ?? head.queueRevision;
    if (rev !== this.stagedForEntriesRevision || head.repeatMode !== this.stagedForRepeatMode) {
      // Strictly serialized through `stageTail` inside `refreshStagedNext` — never fire an un-awaited clear race!
      void this.refreshStagedNext(this.attachGeneration);
    }
  }

  /**
   * Explicitly attaches Mac desktop / N200 playback to the member's persisted shared queue and begins playing.
   * Must ONLY be called from an explicit user action (desktop resume button or explicit `handoff_to_home`).
   */
  attachAndPlay(input: {
    datasetId: string;
    memberId: string;
    entryId?: string | null;
    positionMs?: number;
    actorDeviceId?: string;
    expectedQueueRevision?: string;
    expectedEntriesRevision?: string;
    expectedTrackId?: string;
    expectedVersionId?: string;
    expectedContentRevision?: string;
  }): Promise<OneQueueBridgeAttachResult> {
    return this.runExclusive(async () => {
      const head = this.store.getQueueHead(input.datasetId, input.memberId);
      if (input.expectedQueueRevision !== undefined && head.queueRevision !== input.expectedQueueRevision) {
        return {
          ok: false,
          reason: 'queue_revision_conflict',
          message: '共享队列修订已变化，请刷新队列后再投送。',
          currentQueueRevision: head.queueRevision,
          ...(head.entriesRevision ? { currentEntriesRevision: head.entriesRevision } : {}),
          currentRoundId: head.roundId,
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }
      if (input.expectedEntriesRevision !== undefined && head.entriesRevision !== input.expectedEntriesRevision) {
        return {
          ok: false,
          reason: 'entries_revision_conflict',
          message: '共享队列曲目列表或顺序已变化，请刷新队列后再投送。',
          currentQueueRevision: head.queueRevision,
          ...(head.entriesRevision ? { currentEntriesRevision: head.entriesRevision } : {}),
          currentRoundId: head.roundId,
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }
      if (head.totalEntries === 0) {
        this.attached = false;
        this.mode = 'detached';
        return {
          ok: false,
          reason: 'empty_queue',
          message: '当前成员的共享队列为空，无法续播。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }

      const desiredEntryId = input.entryId !== undefined ? input.entryId : head.currentEntryId;
      let win = desiredEntryId
        ? this.store.readQueueWindow(input.datasetId, input.memberId, { aroundEntryId: desiredEntryId, windowRadius: 0 })
        : this.store.readQueueWindow(input.datasetId, input.memberId, { offset: 0, limit: 1 });
      if (desiredEntryId && (win.entries.length === 0 || win.entries[0]!.entryId !== desiredEntryId)) {
        if (input.entryId) {
          return {
            ok: false,
            reason: 'entry_not_found',
            message: '指定的共享队列曲位不存在。',
            status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
          };
        }
        win = this.store.readQueueWindow(input.datasetId, input.memberId, { offset: 0, limit: 1 });
      }
      const entry = win.entries[0];
      if (!entry) {
        return {
          ok: false,
          reason: 'empty_queue',
          message: '共享队列当前窗口为空。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }

      if (input.expectedTrackId !== undefined && entry.trackId !== input.expectedTrackId) {
        return {
          ok: false,
          reason: 'entry_version_mismatch',
          message: '指定的共享队列曲位已被复用或指向不同曲目，已拒绝误投。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }
      if (input.expectedVersionId !== undefined && entry.versionId !== input.expectedVersionId) {
        return {
          ok: false,
          reason: 'entry_version_mismatch',
          message: '指定的共享队列曲位版本与预期不一致，已拒绝误投。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }
      if (input.expectedContentRevision !== undefined && entry.contentRevision !== input.expectedContentRevision) {
        return {
          ok: false,
          reason: 'entry_version_mismatch',
          message: '指定的共享队列曲位内容修订与预期不一致，已拒绝误投。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }

      const startPosMs = Math.max(
        0,
        Math.trunc(
          input.positionMs !== undefined
            ? input.positionMs
            : entry.entryId === head.currentEntryId
              ? head.positionMs
              : 0,
        ),
      );
      const gen = ++this.attachGeneration;
      this.clearStagedNextState(false);
      const started = await this.dispatchEntry(input.datasetId, entry, startPosMs);
      if (gen !== this.attachGeneration) {
        return {
          ok: false,
          reason: 'output_unavailable',
          message: '续播启动已被更新的播放操作取代。',
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }
      if (!started.ok) {
        this.attached = false;
        this.mode = 'detached';
        this.lastError = started.message;
        return {
          ok: false,
          reason: started.reason,
          message: started.message,
          status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
        };
      }

      this.datasetId = input.datasetId;
      this.memberId = input.memberId;
      this.activeEntryId = entry.entryId;
      this.activeEntryTrackId = entry.trackId;
      this.activeEntryVersionId = entry.versionId;
      this.activeEntryContentRevision = entry.contentRevision;
      this.activePlaybackTrackId = started.playbackTrackId;
      this.activeIndex = win.startIndex;
      this.attached = true;
      this.mode = 'active';
      this.sawPlayingActiveTrack = true;
      this.lastObservedPositionMs = startPosMs;
      this.lastError = null;
      this.writeBackCursor(input.datasetId, input.memberId, entry.entryId, startPosMs, input.actorDeviceId);
      await this.refreshStagedNext(gen);

      return {
        ok: true,
        entry,
        status: this.getStatus({ datasetId: input.datasetId, memberId: input.memberId }),
      };
    });
  }

  /**
   * Advances forward or backward along the member's persisted shared queue using bounded SQLite window reads.
   * Works even when 706 is offline. Stops cleanly at end when `repeatMode === 'off'` and preserves the queue.
   */
  advance(
    direction: 'next' | 'previous',
    options?: { reason?: 'auto' | 'manual'; actorDeviceId?: string },
  ): Promise<OneQueueBridgeAdvanceResult> {
    const reason = options?.reason ?? 'manual';
    return this.runExclusive(async () => {
      if (!this.attached || !this.datasetId || !this.memberId) {
        return {
          ok: false,
          reachedEnd: false,
          skippedCount: 0,
          message: 'Mac 当前未挂载共享队列续播。',
          status: this.getStatus(),
        };
      }
      const ds = this.datasetId;
      const mem = this.memberId;
      const gen = this.attachGeneration;
      const head = this.store.getQueueHead(ds, mem);
      if (head.totalEntries === 0) {
        this.attached = false;
        this.mode = 'detached';
        return {
          ok: false,
          reachedEnd: true,
          skippedCount: 0,
          message: '共享队列已为空。',
          status: this.getStatus({ datasetId: ds, memberId: mem }),
        };
      }

      let curIdx = this.activeIndex ?? 0;
      if (this.activeEntryId) {
        const curWin = this.store.readQueueWindow(ds, mem, { aroundEntryId: this.activeEntryId, windowRadius: 0 });
        if (curWin.entries.length > 0 && curWin.entries[0]!.entryId === this.activeEntryId) {
          curIdx = curWin.startIndex;
        } else if (head.currentIndex !== null) {
          curIdx = head.currentIndex;
        }
      } else if (head.currentIndex !== null) {
        curIdx = head.currentIndex;
      }

      let candidateIdx: number;
      if (reason === 'auto' && direction === 'next' && head.repeatMode === 'one') {
        candidateIdx = curIdx;
      } else if (direction === 'next') {
        if (curIdx + 1 < head.totalEntries) {
          candidateIdx = curIdx + 1;
        } else if (head.repeatMode === 'all') {
          candidateIdx = 0;
        } else {
          // Non-repeat end of queue: stop cleanly, zero autoplay, preserve entire queue & entriesRevision!
          this.clearStagedNextState(true);
          this.writeBackCursor(ds, mem, this.activeEntryId, 0, options?.actorDeviceId);
          this.attached = false;
          this.mode = 'exhausted';
          this.sawPlayingActiveTrack = false;
          this.lastObservedPositionMs = 0;
          this.lastError = null;
          return {
            ok: true,
            reachedEnd: true,
            skippedCount: 0,
            status: this.getStatus({ datasetId: ds, memberId: mem }),
          };
        }
      } else {
        if (curIdx > 0) {
          candidateIdx = curIdx - 1;
        } else if (head.repeatMode === 'all') {
          candidateIdx = head.totalEntries - 1;
        } else {
          candidateIdx = 0;
        }
      }

      let skippedCount = 0;
      let lastFailureMessage = '';
      for (let attempt = 0; attempt < this.maxConsecutiveFailures; attempt++) {
        if (gen !== this.attachGeneration || !this.attached) {
          return {
            ok: false,
            reachedEnd: false,
            skippedCount,
            message: '续播已被取消或接管。',
            status: this.getStatus({ datasetId: ds, memberId: mem }),
          };
        }
        const win = this.store.readQueueWindow(ds, mem, { offset: candidateIdx, limit: 1 });
        const entry = win.entries[0];
        if (!entry) break;

        const started = await this.dispatchEntry(ds, entry, 0);
        if (gen !== this.attachGeneration || !this.attached) {
          return {
            ok: false,
            reachedEnd: false,
            skippedCount,
            message: '续播已被取消或接管。',
            status: this.getStatus({ datasetId: ds, memberId: mem }),
          };
        }
        if (started.ok) {
          this.clearStagedNextState(false);
          this.activeEntryId = entry.entryId;
          this.activeEntryTrackId = entry.trackId;
          this.activeEntryVersionId = entry.versionId;
          this.activeEntryContentRevision = entry.contentRevision;
          this.activePlaybackTrackId = started.playbackTrackId;
          this.activeIndex = candidateIdx;
          this.sawPlayingActiveTrack = true;
          this.lastObservedPositionMs = 0;
          this.lastError = null;
          this.writeBackCursor(ds, mem, entry.entryId, 0, options?.actorDeviceId);
          await this.refreshStagedNext(gen);
          return {
            ok: true,
            reachedEnd: false,
            skippedCount,
            entry,
            status: this.getStatus({ datasetId: ds, memberId: mem }),
          };
        }

        skippedCount += 1;
        lastFailureMessage = started.message;
        this.lastError = started.message;

        // If single-track repeat failed or we hit end of non-repeat queue, stop safely without spinning!
        if (reason === 'auto' && head.repeatMode === 'one') break;
        if (direction === 'next') {
          if (candidateIdx + 1 < head.totalEntries) {
            candidateIdx += 1;
          } else if (head.repeatMode === 'all' && head.totalEntries > 1) {
            candidateIdx = 0;
          } else {
            this.writeBackCursor(ds, mem, this.activeEntryId, 0, options?.actorDeviceId);
            this.attached = false;
            this.mode = 'exhausted';
            this.sawPlayingActiveTrack = false;
            return {
              ok: false,
              reachedEnd: true,
              skippedCount,
              message: lastFailureMessage,
              status: this.getStatus({ datasetId: ds, memberId: mem }),
            };
          }
        } else {
          if (candidateIdx > 0) {
            candidateIdx -= 1;
          } else if (head.repeatMode === 'all' && head.totalEntries > 1) {
            candidateIdx = head.totalEntries - 1;
          } else {
            break;
          }
        }
      }

      this.attached = false;
      this.mode = 'detached';
      this.sawPlayingActiveTrack = false;
      return {
        ok: false,
        reachedEnd: false,
        skippedCount,
        message: lastFailureMessage || '连续多首曲目无法播放，已安全停止续播并保留队列。',
        status: this.getStatus({ datasetId: ds, memberId: mem }),
      };
    });
  }

  /**
   * Flushes current progress (`set_cursor`, preserving `entriesRevision`) and detaches continuation.
   * Used by `return_to_headphones`, explicit desktop detach, and external/legacy-iPhone playback takeover.
   */
  detach(options?: { positionMs?: number; actorDeviceId?: string; preserveExternalQueue?: boolean }): Promise<OneQueueBridgeStatus> {
    this.attachGeneration += 1;
    this.clearStagedNextState(options?.preserveExternalQueue !== true);
    const wasAttached = this.attached;
    const ds = this.datasetId;
    const mem = this.memberId;
    const entryId = this.activeEntryId;
    const pos = options?.positionMs !== undefined ? options.positionMs : this.lastObservedPositionMs;
    this.attached = false;
    this.mode = 'detached';
    this.sawPlayingActiveTrack = false;
    if (wasAttached && ds && mem && entryId) {
      this.writeBackCursor(ds, mem, entryId, pos, options?.actorDeviceId);
    }
    return Promise.resolve(this.getStatus(ds && mem ? { datasetId: ds, memberId: mem } : undefined));
  }

  /**
   * Syncs explicit seek/pause position to `OneSyncStore` while remaining attached.
   */
  syncProgressNow(positionMs: number, actorDeviceId?: string): void {
    const bounded = Math.max(0, Math.trunc(positionMs));
    this.lastObservedPositionMs = bounded;
    if (this.attached && this.datasetId && this.memberId && this.activeEntryId) {
      this.writeBackCursor(this.datasetId, this.memberId, this.activeEntryId, bounded, actorDeviceId);
    }
  }

  /**
   * Passive playback event observer wired to Mac core `playback.changed` / `playback.snapshot` / `playback.state`.
   * - Never activates or hijacks playback when detached.
   * - Detects external Mac / legacy iPhone takeover and detaches cleanly without truncating the queue.
   * - Throttles progress writeback (`set_cursor`, preserving `entriesRevision`).
   * - Auto-advances on natural track completion (`playing -> idle`).
   */
  observePlaybackSnapshot(
    snapshot: Pick<PlaybackSnapshot, 'state' | 'currentTrack' | 'positionMs' | 'lastError'>,
  ): void {
    if (!this.attached || this.dispatchInFlight) return;
    const ds = this.datasetId;
    const mem = this.memberId;
    const entryId = this.activeEntryId;
    const expectedPlaybackId = this.activePlaybackTrackId;
    const expectedEntryTrackId = this.activeEntryTrackId;
    if (!ds || !mem || !entryId || !expectedPlaybackId || !expectedEntryTrackId) return;

    const curTrack = snapshot.currentTrack;
    if (curTrack) {
      if (!trackIdsMatch(curTrack.id, expectedPlaybackId, expectedEntryTrackId)) {
        // Check if N200 / CoreAudio seamlessly advanced into our pre-staged next shared-queue track!
        const staged = this.stagedNext;
        if (staged && trackIdsMatch(curTrack.id, staged.playbackTrackId, staged.trackId)) {
          const head = this.store.getQueueHead(ds, mem);
          const curEntriesRev = head.entriesRevision ?? head.queueRevision;
          const stillPresent =
            head.repeatMode !== 'one' &&
            curEntriesRev === staged.entriesRevision &&
            this.store.readQueueWindow(ds, mem, { aroundEntryId: staged.entryId, windowRadius: 0 }).entries[0]
              ?.entryId === staged.entryId;
          if (stillPresent) {
            const posMs = Math.max(0, Math.trunc(snapshot.positionMs ?? 0));
            this.stagedNext = null;
            this.stagedForEntriesRevision = null;
            this.stagedForRepeatMode = null;
            this.activeEntryId = staged.entryId;
            this.activeEntryTrackId = staged.trackId;
            this.activeEntryVersionId = staged.versionId;
            this.activeEntryContentRevision = staged.contentRevision;
            this.activePlaybackTrackId = staged.playbackTrackId;
            this.activeIndex = staged.index;
            this.sawPlayingActiveTrack = snapshot.state === 'playing';
            this.lastObservedPositionMs = posMs;
            this.lastError = null;
            this.writeBackCursor(ds, mem, staged.entryId, posMs);
            void this.refreshStagedNext(this.attachGeneration);
            return;
          }
        }
        // External Mac or legacy iPhone took over playback — detach immediately without touching their queue!
        void this.detach({ positionMs: this.lastObservedPositionMs, preserveExternalQueue: true });
        return;
      }
      this.reconcileStagedNextOnQueueChange();
      const posMs = Math.max(0, Math.trunc(snapshot.positionMs ?? 0));
      this.lastObservedPositionMs = posMs;
      if (snapshot.state === 'playing') {
        this.sawPlayingActiveTrack = true;
        if (Math.abs(posMs - this.lastSyncedPositionMs) >= this.progressSyncDeltaMs) {
          this.writeBackCursor(ds, mem, entryId, posMs);
        }
      } else if (snapshot.state === 'paused' || snapshot.state === 'pausing') {
        if (posMs !== this.lastSyncedPositionMs) {
          this.writeBackCursor(ds, mem, entryId, posMs);
        }
      } else if (snapshot.state === 'error') {
        this.lastError = snapshot.lastError ?? 'playback_error';
        if (posMs !== this.lastSyncedPositionMs) {
          this.writeBackCursor(ds, mem, entryId, posMs);
        }
      }
      return;
    }

    // Track naturally ended (`playing -> idle` with no currentTrack): auto-advance next window!
    if (snapshot.state === 'idle' && this.sawPlayingActiveTrack) {
      this.sawPlayingActiveTrack = false;
      void this.advance('next', { reason: 'auto' });
    }
  }

  /**
   * Passive compact-v1 `playback.progress` observer: throttled `set_cursor` writeback (`entriesRevision` untouched).
   */
  observePlaybackProgress(positionMs: number): void {
    if (!this.attached || this.dispatchInFlight) return;
    const ds = this.datasetId;
    const mem = this.memberId;
    const entryId = this.activeEntryId;
    if (!ds || !mem || !entryId) return;
    this.reconcileStagedNextOnQueueChange();
    const posMs = Math.max(0, Math.trunc(positionMs));
    this.lastObservedPositionMs = posMs;
    if (Math.abs(posMs - this.lastSyncedPositionMs) >= this.progressSyncDeltaMs) {
      this.writeBackCursor(ds, mem, entryId, posMs);
    }
  }
}
