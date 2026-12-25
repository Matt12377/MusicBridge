import { parseRadar, pinRecording, type ListeningMemory, type RadarResponse, type RadarStamp } from './radar.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  MousaDaily35Issue,
  MousaDaily35Item,
  MousaDaily35RecallChannel,
  MousaDaily35SlotTier,
  MousaFeedbackEventInput,
  MousaHeartPlaylistEntry,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartSourceState,
  MousaRecordingLanguage,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts';
import { MOUSA_HEART_SOURCE_KINDS } from '@music-bridge/contracts';
import { computeRecordingIdentity, primaryArtistKey } from './recording-identity.js';
import { audiophileEditionPriority } from './local-channel-recommender.js';

export interface StoredRecordingRow {
  recordingId: string;
  workKey: string;
  title: string;
  artists: string[];
  album?: string;
  year?: number;
  durationMs?: number;
  versionMarkers: string[];
  language: MousaRecordingLanguage;
  languageSource: string;
  artworkUrl?: string;
}

export interface BackupCandidateRecord {
  recordingId: string;
  slotTier: MousaDaily35SlotTier;
  seedRecordingId?: string;
  seedTitle?: string;
  recallChannels: MousaDaily35RecallChannel[];
  reasonText: string;
  evidenceTags?: string[];
  score: number;
  radar?: RadarStamp;
}

export interface StoredHeartSeed {
  recording: MousaRecordingSummary;
  entityLevel: 'track' | 'album';
  firstObservedAt: number;
  sourceLikedAt?: number;
  updatedAt: number;
  sources: MousaHeartSourceState[];
}

export interface LanguageFeedbackStats {
  language: MousaRecordingLanguage;
  listened: number;
  hearted: number;
  skipped: number;
}

export interface RecentActivityRecord {
  recordingId: string;
  title: string;
  artists: string[];
  effectiveListens: number;
  replays: number;
  lastOccurredAt: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 独立推荐与红心账本数据库（recommendations.v1.sqlite）。
 * 与 collection.v1.sqlite（磁带库/本地曲库）完全隔离，绝不触碰磁带数据表。
 */
export class RecommendationsStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Best-effort permission hardening on platforms/filesystems supporting POSIX modes
      }
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS recording_identities (
        recording_id TEXT PRIMARY KEY,
        work_key TEXT NOT NULL,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        primary_artist_key TEXT NOT NULL,
        album TEXT,
        year INTEGER,
        duration_ms INTEGER,
        version_markers_json TEXT NOT NULL DEFAULT '[]',
        language TEXT NOT NULL DEFAULT 'unknown',
        language_source TEXT NOT NULL DEFAULT 'inferred',
        artwork_url TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_rec_work_key ON recording_identities(work_key);
      CREATE INDEX IF NOT EXISTS idx_rec_primary_artist ON recording_identities(primary_artist_key);

      CREATE TABLE IF NOT EXISTS recording_sources (
        recording_id TEXT NOT NULL REFERENCES recording_identities(recording_id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL,
        source_entity_id TEXT NOT NULL,
        playable INTEGER NOT NULL DEFAULT 1,
        edition_label TEXT,
        audio_format TEXT,
        is_cue_segment INTEGER NOT NULL DEFAULT 0,
        artwork_url TEXT,
        track_id TEXT,
        album_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (recording_id, source_kind, source_entity_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_rec_sources_lookup ON recording_sources(source_kind, source_entity_id);

      CREATE TABLE IF NOT EXISTS heart_ledger (
        account_domain TEXT NOT NULL,
        recording_id TEXT NOT NULL REFERENCES recording_identities(recording_id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL,
        source_entity_id TEXT NOT NULL,
        entity_level TEXT NOT NULL DEFAULT 'track',
        state TEXT NOT NULL DEFAULT 'active',
        source_liked_at INTEGER,
        first_observed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        idempotency_key TEXT,
        PRIMARY KEY (account_domain, recording_id, source_kind, source_entity_id, entity_level)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_heart_account_state ON heart_ledger(account_domain, entity_level, state, updated_at DESC);

      CREATE TABLE IF NOT EXISTS heart_operation_receipts (
        account_domain TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        liked INTEGER NOT NULL,
        applied INTEGER NOT NULL,
        superseded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_domain, idempotency_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS daily35_issues (
        issue_id TEXT PRIMARY KEY,
        account_domain TEXT NOT NULL,
        recommendation_date TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'ready',
        seed_count INTEGER NOT NULL DEFAULT 0,
        target_count INTEGER NOT NULL DEFAULT 35,
        index_version TEXT,
        generated_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (account_domain, recommendation_date)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS daily35_items (
        issue_id TEXT NOT NULL REFERENCES daily35_issues(issue_id) ON DELETE CASCADE,
        slot_index INTEGER NOT NULL,
        recording_id TEXT NOT NULL REFERENCES recording_identities(recording_id),
        slot_tier TEXT NOT NULL,
        seed_recording_id TEXT,
        seed_title TEXT,
        recall_channels_json TEXT NOT NULL DEFAULT '[]',
        reason_text TEXT NOT NULL DEFAULT '',
        evidence_tags_json TEXT,
        replaced_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (issue_id, slot_index)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS daily35_backup_pool (
        issue_id TEXT NOT NULL REFERENCES daily35_issues(issue_id) ON DELETE CASCADE,
        rank_order INTEGER NOT NULL,
        recording_id TEXT NOT NULL REFERENCES recording_identities(recording_id),
        slot_tier TEXT NOT NULL,
        seed_recording_id TEXT,
        seed_title TEXT,
        recall_channels_json TEXT NOT NULL DEFAULT '[]',
        reason_text TEXT NOT NULL DEFAULT '',
        evidence_tags_json TEXT,
        score REAL NOT NULL DEFAULT 0,
        consumed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (issue_id, rank_order)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS daily35_issue_revision_slots (
        issue_id TEXT NOT NULL REFERENCES daily35_issues(issue_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        slot_index INTEGER NOT NULL,
        recording_id TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (issue_id, revision, slot_index)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS taste_events (
        event_id TEXT PRIMARY KEY,
        account_domain TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        issue_id TEXT,
        slot_index INTEGER,
        event_type TEXT NOT NULL,
        listened_ms INTEGER,
        track_duration_ms INTEGER,
        playback_origin TEXT NOT NULL DEFAULT 'other',
        exclude_from_learning INTEGER NOT NULL DEFAULT 0,
        interrupt_reason TEXT,
        device_id TEXT,
        idempotency_key TEXT,
        occurred_at INTEGER NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_taste_events_idem
        ON taste_events(account_domain, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_taste_events_account_time
        ON taste_events(account_domain, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_taste_events_rec
        ON taste_events(account_domain, recording_id, event_type);

      CREATE TABLE IF NOT EXISTS blocked_recordings (
        account_domain TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'user_dislike',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_domain, recording_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS cloud_taste_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_cloud_taste_cache_expires ON cloud_taste_cache(expires_at);

      CREATE TABLE IF NOT EXISTS audio_feature_metadata (
        recording_id TEXT PRIMARY KEY,
        index_version TEXT NOT NULL,
        sub_bass_ratio REAL,
        mid_bass_ratio REAL,
        upper_bass_ratio REAL,
        bass_melody_score REAL,
        kick_impact_score REAL,
        detected_language TEXT,
        language_confidence REAL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS recommendations_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS recording_aliases (
        alias_id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL,
        source_kind TEXT,
        source_entity_id TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_recording_aliases_rec
        ON recording_aliases(recording_id);
    `);
    this.ensureColumn('recording_identities', 'genre_meta_json', 'TEXT');
    this.ensureColumn('recording_sources', 'cue_segment_json', 'TEXT');
    this.ensureColumn('recording_sources', 'source_album', 'TEXT');
    this.ensureColumn('daily35_issues', 'policy_version', 'TEXT');
    this.ensureColumn('daily35_issues', 'degradation_reasons_json', 'TEXT');
    this.ensureColumn('daily35_items', 'familiarity', 'TEXT');
    this.ensureColumn('daily35_items', 'analysis_state', 'TEXT');
    this.ensureColumn('daily35_items', 'radar_json', 'TEXT');
    this.ensureColumn('daily35_backup_pool', 'radar_json', 'TEXT');
    this.ensureColumn('taste_events', 'selection_mode', 'TEXT');
    this.ensureColumn('taste_events', 'source_key', 'TEXT');
    this.ensureColumn('taste_events', 'radar_kind', 'TEXT');
    this.ensureColumn('taste_events', 'session_id', 'TEXT');
    this.ensureColumn('taste_events', 'canonical_recording_id', 'TEXT');
    this.ensureColumn('taste_events', 'is_backup_replacement', 'INTEGER');
    this.ensureColumn('taste_events', 'playback_end_reason', 'TEXT');
  }

  private ensureColumn(table: string, column: string, sqlType: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlType}`);
    }
  }

  /**
   * 冲突安全的账号域迁移：
   * - heart_ledger 冲突时优先保留 state='active'、最早 first_observed_at 与最新 updated_at，绝不静默丢弃活跃红心；
   * - daily35_issues 冲突时优先保留更高 revision 或更新的日榜；
   * - taste_events / blocked_recordings 无损迁移。
   */
  migrateAccountDomain(
    fromDomain: string,
    toDomain: string,
  ): { heartsMoved: number; issuesMoved: number; eventsMoved: number; blocksMoved: number } {
    const src = fromDomain.trim();
    const dst = toDomain.trim();
    if (!src || !dst || src === dst || src === 'netease-authorized' || src === 'netease:pending-identity') {
      return { heartsMoved: 0, issuesMoved: 0, eventsMoved: 0, blocksMoved: 0 };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const srcHearts = this.db
        .prepare(`
          SELECT recording_id, source_kind, source_entity_id, entity_level, state,
                 source_liked_at, first_observed_at, updated_at, idempotency_key
          FROM heart_ledger WHERE account_domain = ?
        `)
        .all(src) as Array<{
          recording_id: string;
          source_kind: string;
          source_entity_id: string;
          entity_level: string;
          state: string;
          source_liked_at: number | null;
          first_observed_at: number;
          updated_at: number;
          idempotency_key: string | null;
        }>;
      const upsertHeart = this.db.prepare(`
        INSERT INTO heart_ledger (
          account_domain, recording_id, source_kind, source_entity_id, entity_level,
          state, source_liked_at, first_observed_at, updated_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_domain, recording_id, source_kind, source_entity_id, entity_level) DO UPDATE SET
          state = CASE WHEN heart_ledger.state = 'active' OR excluded.state = 'active' THEN 'active' ELSE 'removed' END,
          source_liked_at = COALESCE(heart_ledger.source_liked_at, excluded.source_liked_at),
          first_observed_at = MIN(heart_ledger.first_observed_at, excluded.first_observed_at),
          updated_at = MAX(heart_ledger.updated_at, excluded.updated_at)
      `);
      let heartsMoved = 0;
      for (const h of srcHearts) {
        upsertHeart.run(
          dst,
          h.recording_id,
          h.source_kind,
          h.source_entity_id,
          h.entity_level,
          h.state,
          h.source_liked_at,
          h.first_observed_at,
          h.updated_at,
          h.idempotency_key ? `mig:${h.idempotency_key}` : null,
        );
        heartsMoved += 1;
      }
      this.db.prepare('DELETE FROM heart_ledger WHERE account_domain = ?').run(src);

      const srcIssues = this.db
        .prepare(`
          SELECT d.issue_id, d.recommendation_date, d.revision, d.generated_at, d.updated_at,
                 COALESCE(ic.cnt, 0) AS item_count
          FROM daily35_issues d
          LEFT JOIN (
            SELECT issue_id, COUNT(*) AS cnt FROM daily35_items GROUP BY issue_id
          ) ic ON ic.issue_id = d.issue_id
          WHERE d.account_domain = ?
        `)
        .all(src) as Array<{
          issue_id: string;
          recommendation_date: string;
          revision: number;
          generated_at: number;
          updated_at: number;
          item_count: number;
        }>;
      const getDstIssue = this.db.prepare(`
        SELECT d.issue_id, d.revision, d.generated_at, d.updated_at,
               COALESCE(ic.cnt, 0) AS item_count
        FROM daily35_issues d
        LEFT JOIN (
          SELECT issue_id, COUNT(*) AS cnt FROM daily35_items GROUP BY issue_id
        ) ic ON ic.issue_id = d.issue_id
        WHERE d.account_domain = ? AND d.recommendation_date = ?
        LIMIT 1
      `);
      const deleteIssue = this.db.prepare('DELETE FROM daily35_issues WHERE issue_id = ?');
      const moveIssue = this.db.prepare('UPDATE daily35_issues SET account_domain = ? WHERE issue_id = ?');
      let issuesMoved = 0;
      for (const srcIssue of srcIssues) {
        const dstIssue = getDstIssue.get(dst, srcIssue.recommendation_date) as
          | {
              issue_id: string;
              revision: number;
              generated_at: number;
              updated_at: number;
              item_count: number;
            }
          | undefined;
        if (!dstIssue) {
          moveIssue.run(dst, srcIssue.issue_id);
          issuesMoved += 1;
        } else {
          const srcWins =
            srcIssue.updated_at !== dstIssue.updated_at
              ? srcIssue.updated_at > dstIssue.updated_at
              : srcIssue.revision !== dstIssue.revision
                ? srcIssue.revision > dstIssue.revision
                : srcIssue.item_count !== dstIssue.item_count
                  ? srcIssue.item_count > dstIssue.item_count
                  : srcIssue.generated_at > dstIssue.generated_at;
          if (srcWins) {
            deleteIssue.run(dstIssue.issue_id);
            moveIssue.run(dst, srcIssue.issue_id);
            issuesMoved += 1;
          } else {
            deleteIssue.run(srcIssue.issue_id);
          }
        }
      }

      const eRes = this.db
        .prepare('UPDATE OR IGNORE taste_events SET account_domain = ? WHERE account_domain = ?')
        .run(dst, src);
      this.db.prepare('DELETE FROM taste_events WHERE account_domain = ?').run(src);

      const srcBlocks = this.db
        .prepare('SELECT recording_id, reason, created_at FROM blocked_recordings WHERE account_domain = ?')
        .all(src) as Array<{ recording_id: string; reason: string; created_at: number }>;
      const upsertBlock = this.db.prepare(`
        INSERT INTO blocked_recordings (account_domain, recording_id, reason, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(account_domain, recording_id) DO UPDATE SET
          created_at = MAX(blocked_recordings.created_at, excluded.created_at)
      `);
      let blocksMoved = 0;
      for (const b of srcBlocks) {
        upsertBlock.run(dst, b.recording_id, b.reason, b.created_at);
        blocksMoved += 1;
      }
      this.db.prepare('DELETE FROM blocked_recordings WHERE account_domain = ?').run(src);

      this.db.exec('COMMIT');
      return {
        heartsMoved,
        issuesMoved,
        eventsMoved: Number(eRes.changes ?? 0),
        blocksMoved,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 一次性幂等迁移：将主机 Owner 库中遗留的平台/本地账号域（`netease:*` / `local-default`）
   * 全部无损归属至稳定 Mousa 身份（`mousa:owner`，即 Mayers 账号），绝不触碰任何 `member:*` 分区。
   */
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM recommendations_meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  migrateOwnerLegacyDomainsToStable(targetDomain = 'mousa:owner', nowMs = Date.now()): {
    migratedDomains: string[];
    heartsMoved: number;
    issuesMoved: number;
    eventsMoved: number;
    blocksMoved: number;
  } {
    const dst = targetDomain.trim() || 'mousa:owner';
    const domainRows = this.db
      .prepare(`
        SELECT DISTINCT account_domain FROM heart_ledger
        UNION SELECT DISTINCT account_domain FROM daily35_issues
        UNION SELECT DISTINCT account_domain FROM taste_events
        UNION SELECT DISTINCT account_domain FROM blocked_recordings
      `)
      .all() as Array<{ account_domain: string }>;
    const legacyDomains = domainRows
      .map(r => r.account_domain)
      .filter(d =>
        d !== dst
        && !d.startsWith('member:')
        && (d === 'local-default' || d.startsWith('netease:')),
      )
      .sort();

    if (legacyDomains.length === 0) {
      const existingMeta = this.db
        .prepare("SELECT value FROM recommendations_meta WHERE key = 'owner_identity_v730'")
        .get();
      if (!existingMeta) {
        this.db
          .prepare("INSERT OR REPLACE INTO recommendations_meta(key, value, updated_at) VALUES('owner_identity_v730', ?, ?)")
          .run(JSON.stringify({ targetDomain: dst, migratedDomains: [], heartsMoved: 0, migratedAt: nowMs }), nowMs);
      }
      return { migratedDomains: [], heartsMoved: 0, issuesMoved: 0, eventsMoved: 0, blocksMoved: 0 };
    }

    let heartsMoved = 0;
    let issuesMoved = 0;
    let eventsMoved = 0;
    let blocksMoved = 0;
    for (const src of legacyDomains) {
      const moved = this.migrateAccountDomain(src, dst);
      heartsMoved += moved.heartsMoved;
      issuesMoved += moved.issuesMoved;
      eventsMoved += moved.eventsMoved;
      blocksMoved += moved.blocksMoved;
    }
    this.db
      .prepare("INSERT OR REPLACE INTO recommendations_meta(key, value, updated_at) VALUES('owner_identity_v730', ?, ?)")
      .run(
        JSON.stringify({
          targetDomain: dst,
          migratedDomains: legacyDomains,
          heartsMoved,
          issuesMoved,
          eventsMoved,
          blocksMoved,
          migratedAt: nowMs,
        }),
        nowMs,
      );
    return { migratedDomains: legacyDomains, heartsMoved, issuesMoved, eventsMoved, blocksMoved };
  }

  resolveCanonicalRecordingId(recordingId: string): string {
    const alias = this.db
      .prepare('SELECT recording_id FROM recording_aliases WHERE alias_id = ? LIMIT 1')
      .get(recordingId) as { recording_id: string } | undefined;
    return alias?.recording_id ?? recordingId;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  upsertRecordingWithSource(input: {
    recordingId?: string | undefined;
    title: string;
    artists: readonly string[];
    album?: string | undefined;
    year?: number | undefined;
    durationMs?: number | undefined;
    version?: string | undefined;
    explicitLanguage?: MousaRecordingLanguage | undefined;
    primaryGenre?: string | undefined;
    subGenres?: readonly string[] | undefined;
    vocalType?: string | undefined;
    moodTags?: readonly string[] | undefined;
    genreConfidence?: number | undefined;
    artworkUrl?: string | undefined;
    source: MousaRecordingSourceRef;
    nowMs: number;
  }): MousaRecordingSummary {
    const computedHashIdentity = computeRecordingIdentity({
      title: input.title,
      artists: input.artists,
      ...(input.album !== undefined ? { album: input.album } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.explicitLanguage !== undefined ? { explicitLanguage: input.explicitLanguage } : {}),
    });

    const isCompatibleIdentity = (candidateRow: {
      work_key: string;
      primary_artist_key: string;
      version_markers_json: string;
      language: string;
    }): boolean => {
      const sameWork =
        candidateRow.work_key === computedHashIdentity.workKey
        || candidateRow.primary_artist_key === 'unknown'
        || !candidateRow.work_key;
      const existingMarkers = safeJsonParse<string[]>(candidateRow.version_markers_json, []).sort();
      const incomingMarkers = [...computedHashIdentity.versionMarkers].sort();
      const sameMarkers = JSON.stringify(existingMarkers) === JSON.stringify(incomingMarkers);
      const compatibleLang =
        candidateRow.language === 'unknown'
        || computedHashIdentity.language === 'unknown'
        || candidateRow.language === computedHashIdentity.language;
      return sameWork && sameMarkers && compatibleLang;
    };

    const readIdentityMeta = (recId: string) =>
      this.db
        .prepare(`
          SELECT work_key, primary_artist_key, version_markers_json, language, title, artists_json
          FROM recording_identities WHERE recording_id = ? LIMIT 1
        `)
        .get(recId) as
        | {
            work_key: string;
            primary_artist_key: string;
            version_markers_json: string;
            language: string;
            title: string;
            artists_json: string;
          }
        | undefined;

    let resolvedRecordingId = input.recordingId ? this.resolveCanonicalRecordingId(input.recordingId) : undefined;
    let rebindFromRecordingId: string | undefined;

    // 同一已绑定音源：仅在作品/版本/语种无实质冲突时沿用原稳定录音 ID（如补齐时长或轻度元数据修复）；
    // 若已变更为不同版本（如 Studio ↔ Live、国语 ↔ 粤语）或不同作品，则仅迁出该音源行，不劫持或合并原录音。
    const knownSource = this.db
      .prepare('SELECT recording_id FROM recording_sources WHERE source_kind = ? AND source_entity_id = ? LIMIT 1')
      .get(input.source.sourceKind, input.source.sourceEntityId) as { recording_id: string } | undefined;
    if (knownSource?.recording_id) {
      const priorId = this.resolveCanonicalRecordingId(knownSource.recording_id);
      const priorMeta = readIdentityMeta(priorId);
      if (!priorMeta || isCompatibleIdentity(priorMeta)) {
        resolvedRecordingId = priorId;
      } else {
        // 身份发生实质变更：解绑旧录音映射，迁往新录音 ID（并保留其他音源在旧录音上）
        if (resolvedRecordingId === priorId) {
          resolvedRecordingId = undefined;
        }
        rebindFromRecordingId = knownSource.recording_id;
      }
    }

    if (!resolvedRecordingId) {
      const aliased = this.resolveCanonicalRecordingId(computedHashIdentity.recordingId);
      if (aliased !== computedHashIdentity.recordingId) {
        const aliasMeta = readIdentityMeta(aliased);
        if (aliasMeta && isCompatibleIdentity(aliasMeta)) {
          resolvedRecordingId = aliased;
        }
      }
    }

    const identity = computeRecordingIdentity({
      ...(resolvedRecordingId !== undefined ? { confirmedRecordingId: resolvedRecordingId } : {}),
      title: input.title,
      artists: input.artists,
      ...(input.album !== undefined ? { album: input.album } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.explicitLanguage !== undefined ? { explicitLanguage: input.explicitLanguage } : {}),
    });

    // 仅当新哈希尚未对应任何独立录音身份时，才写入兼容别称映射，绝不劫持既有独立录音。
    if (!rebindFromRecordingId && computedHashIdentity.recordingId !== identity.recordingId) {
      const hashAlreadyExists = this.db
        .prepare('SELECT 1 FROM recording_identities WHERE recording_id = ? LIMIT 1')
        .get(computedHashIdentity.recordingId);
      if (!hashAlreadyExists) {
        this.db
          .prepare(`
            INSERT OR IGNORE INTO recording_aliases (alias_id, recording_id, source_kind, source_entity_id, created_at)
            VALUES (?, ?, ?, ?, ?)
          `)
          .run(
            computedHashIdentity.recordingId,
            identity.recordingId,
            input.source.sourceKind,
            input.source.sourceEntityId,
            input.nowMs,
          );
      }
    }

    const existing = this.db
      .prepare('SELECT title, artists_json, primary_artist_key, album, year, duration_ms, language, language_source, artwork_url FROM recording_identities WHERE recording_id = ?')
      .get(identity.recordingId) as
      | {
          title: string;
          artists_json: string;
          primary_artist_key: string;
          album: string | null;
          year: number | null;
          duration_ms: number | null;
          language: string;
          language_source: string;
          artwork_url: string | null;
        }
      | undefined;

    const mergedLanguage: MousaRecordingLanguage =
      existing && existing.language !== 'unknown' && existing.language_source === 'user'
        ? (existing.language as MousaRecordingLanguage)
        : identity.language !== 'unknown'
          ? identity.language
          : ((existing?.language as MousaRecordingLanguage | undefined) ?? 'unknown');
    const mergedLanguageSource =
      existing && existing.language_source === 'user'
        ? 'user'
        : identity.language !== 'unknown'
          ? 'explicit_meta'
          : (existing?.language_source ?? 'inferred');

    const incomingArtistKey = primaryArtistKey(identity.artists);
    const keepExistingArtists =
      Boolean(existing) && existing!.primary_artist_key !== 'unknown' && incomingArtistKey === 'unknown';
    const mergedTitle = identity.canonicalTitle.trim() || existing?.title || '未知曲目';
    const mergedArtistsJson = keepExistingArtists ? existing!.artists_json : JSON.stringify(identity.artists);
    const mergedPrimaryArtistKey = keepExistingArtists ? existing!.primary_artist_key : incomingArtistKey;

    const mergedAlbum = input.album?.trim() || existing?.album || null;
    const mergedYear = input.year ?? existing?.year ?? null;
    const mergedDuration = input.durationMs ?? existing?.duration_ms ?? null;
    const mergedArtwork = input.artworkUrl || input.source.artworkUrl || existing?.artwork_url || null;
    const genreMetaJson = input.primaryGenre
      ? JSON.stringify({
          primaryGenre: input.primaryGenre,
          ...(input.subGenres?.length ? { subGenres: [...input.subGenres].slice(0, 4) } : {}),
          ...(input.vocalType ? { vocalType: input.vocalType } : {}),
          ...(input.moodTags?.length ? { moodTags: [...input.moodTags].slice(0, 4) } : {}),
          ...(typeof input.genreConfidence === 'number' ? { genreConfidence: input.genreConfidence } : {}),
        })
      : null;

    this.db
      .prepare(`
        INSERT INTO recording_identities (
          recording_id, work_key, title, artists_json, primary_artist_key,
          album, year, duration_ms, version_markers_json, language, language_source, artwork_url, genre_meta_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(recording_id) DO UPDATE SET
          work_key = excluded.work_key,
          title = excluded.title,
          artists_json = excluded.artists_json,
          primary_artist_key = excluded.primary_artist_key,
          version_markers_json = excluded.version_markers_json,
          album = COALESCE(excluded.album, recording_identities.album),
          year = COALESCE(excluded.year, recording_identities.year),
          duration_ms = COALESCE(excluded.duration_ms, recording_identities.duration_ms),
          language = excluded.language,
          language_source = excluded.language_source,
          artwork_url = COALESCE(excluded.artwork_url, recording_identities.artwork_url),
          genre_meta_json = COALESCE(excluded.genre_meta_json, recording_identities.genre_meta_json),
          updated_at = excluded.updated_at
      `)
      .run(
        identity.recordingId,
        identity.workKey,
        mergedTitle,
        mergedArtistsJson,
        mergedPrimaryArtistKey,
        mergedAlbum,
        mergedYear,
        mergedDuration,
        JSON.stringify(identity.versionMarkers),
        mergedLanguage,
        mergedLanguageSource,
        mergedArtwork,
        genreMetaJson,
        input.nowMs,
      );

    const cueSegJson = input.source.parentTrackId || input.source.cueStartFrame !== undefined
      ? JSON.stringify({
          ...(input.source.parentTrackId ? { parentTrackId: input.source.parentTrackId } : {}),
          ...(input.source.cueStartFrame !== undefined ? { cueStartFrame: input.source.cueStartFrame } : {}),
          ...(input.source.cueEndFrame !== undefined ? { cueEndFrame: input.source.cueEndFrame } : {}),
          ...(input.source.cueTimebaseHz !== undefined ? { cueTimebaseHz: input.source.cueTimebaseHz } : {}),
        })
      : null;

    if (rebindFromRecordingId && rebindFromRecordingId !== identity.recordingId) {
      // 迁出冲突音源：移除旧录音上的该音源绑定，并将该音源专属红心记录同步迁至新录音
      this.db
        .prepare('DELETE FROM recording_sources WHERE recording_id = ? AND source_kind = ? AND source_entity_id = ?')
        .run(rebindFromRecordingId, input.source.sourceKind, input.source.sourceEntityId);
      const priorHearts = this.db
        .prepare(`
          SELECT account_domain, entity_level, state, source_liked_at, first_observed_at, updated_at, idempotency_key
          FROM heart_ledger
          WHERE recording_id = ? AND source_kind = ? AND source_entity_id = ?
        `)
        .all(rebindFromRecordingId, input.source.sourceKind, input.source.sourceEntityId) as Array<{
          account_domain: string;
          entity_level: string;
          state: string;
          source_liked_at: number | null;
          first_observed_at: number;
          updated_at: number;
          idempotency_key: string | null;
        }>;
      const upsertMigratedHeart = this.db.prepare(`
        INSERT INTO heart_ledger (
          account_domain, recording_id, source_kind, source_entity_id, entity_level,
          state, source_liked_at, first_observed_at, updated_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_domain, recording_id, source_kind, source_entity_id, entity_level) DO UPDATE SET
          state = CASE WHEN excluded.updated_at >= heart_ledger.updated_at THEN excluded.state ELSE heart_ledger.state END,
          source_liked_at = COALESCE(excluded.source_liked_at, heart_ledger.source_liked_at),
          first_observed_at = MIN(heart_ledger.first_observed_at, excluded.first_observed_at),
          updated_at = MAX(heart_ledger.updated_at, excluded.updated_at)
      `);
      for (const h of priorHearts) {
        upsertMigratedHeart.run(
          h.account_domain,
          identity.recordingId,
          input.source.sourceKind,
          input.source.sourceEntityId,
          h.entity_level,
          h.state,
          h.source_liked_at,
          h.first_observed_at,
          h.updated_at,
          h.idempotency_key ? `rebind:${h.idempotency_key}` : null,
        );
      }
      this.db
        .prepare('DELETE FROM heart_ledger WHERE recording_id = ? AND source_kind = ? AND source_entity_id = ?')
        .run(rebindFromRecordingId, input.source.sourceKind, input.source.sourceEntityId);
      // 清除可能曾由该音源生成的过期别称
      this.db
        .prepare('DELETE FROM recording_aliases WHERE source_kind = ? AND source_entity_id = ? AND recording_id = ?')
        .run(input.source.sourceKind, input.source.sourceEntityId, rebindFromRecordingId);
    }

    this.db
      .prepare(`
        INSERT INTO recording_sources (
          recording_id, source_kind, source_entity_id, playable,
          edition_label, audio_format, is_cue_segment, artwork_url, track_id, album_id, cue_segment_json, source_album, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(recording_id, source_kind, source_entity_id) DO UPDATE SET
          playable = excluded.playable,
          edition_label = COALESCE(excluded.edition_label, recording_sources.edition_label),
          audio_format = COALESCE(excluded.audio_format, recording_sources.audio_format),
          is_cue_segment = excluded.is_cue_segment,
          artwork_url = COALESCE(excluded.artwork_url, recording_sources.artwork_url),
          track_id = COALESCE(excluded.track_id, recording_sources.track_id),
          album_id = COALESCE(excluded.album_id, recording_sources.album_id),
          cue_segment_json = COALESCE(excluded.cue_segment_json, recording_sources.cue_segment_json),
          source_album = COALESCE(excluded.source_album, recording_sources.source_album),
          updated_at = excluded.updated_at
      `)
      .run(
        identity.recordingId,
        input.source.sourceKind,
        input.source.sourceEntityId,
        input.source.playable ? 1 : 0,
        input.source.editionLabel ?? null,
        input.source.audioFormat ?? null,
        input.source.isCueSegment ? 1 : 0,
        input.source.artworkUrl ?? null,
        input.source.trackId ?? null,
        input.source.albumId ?? null,
        cueSegJson,
        input.album ?? null,
        input.nowMs,
      );

    return this.getRecordingSummary(identity.recordingId)!;
  }

  albumForSource(recordingId: string, source: MousaRecordingSourceRef): string | undefined {
    const row = this.db.prepare('SELECT source_album FROM recording_sources WHERE recording_id = ? AND source_kind = ? AND source_entity_id = ?')
      .get(recordingId, source.sourceKind, source.sourceEntityId);
    return typeof row?.source_album === 'string' ? row.source_album : undefined;
  }

  getRecordingSummary(recordingId: string): MousaRecordingSummary | null {
    const row = this.db
      .prepare(`
        SELECT recording_id, work_key, title, artists_json, album, year, duration_ms,
               version_markers_json, language, artwork_url, genre_meta_json
        FROM recording_identities WHERE recording_id = ?
      `)
      .get(recordingId) as
      | {
          recording_id: string;
          work_key: string;
          title: string;
          artists_json: string;
          album: string | null;
          year: number | null;
          duration_ms: number | null;
          version_markers_json: string;
          language: string;
          artwork_url: string | null;
          genre_meta_json: string | null;
        }
      | undefined;
    if (!row) return null;

    const sourceRows = this.db
      .prepare(`
        SELECT source_kind, source_entity_id, playable, edition_label, audio_format,
               is_cue_segment, artwork_url, track_id, album_id, cue_segment_json
        FROM recording_sources WHERE recording_id = ?
        ORDER BY CASE source_kind WHEN 'local' THEN 0 WHEN 'roon' THEN 1 WHEN 'mobile' THEN 2 ELSE 3 END, updated_at DESC
      `)
      .all(recordingId) as Array<{
        source_kind: string;
        source_entity_id: string;
        playable: number;
        edition_label: string | null;
        audio_format: string | null;
        is_cue_segment: number;
        artwork_url: string | null;
        track_id: string | null;
        album_id: string | null;
        cue_segment_json: string | null;
      }>;

    const sourceKindRank = (kind: string): number =>
      kind === 'local' ? 0 : kind === 'roon' ? 1 : kind === 'mobile' ? 2 : 3;

    const sources: MousaRecordingSourceRef[] = sourceRows
      .map((s, idx) => {
        const cueMeta = s.cue_segment_json
          ? safeJsonParse<{
              parentTrackId?: string;
              cueStartFrame?: number;
              cueEndFrame?: number;
              cueTimebaseHz?: number;
            }>(s.cue_segment_json, {})
          : {};
        return {
          idx,
          ref: {
            sourceKind: s.source_kind as MousaHeartSourceKind,
            sourceEntityId: s.source_entity_id,
            playable: s.playable === 1,
            ...(s.edition_label ? { editionLabel: s.edition_label } : {}),
            ...(s.audio_format ? { audioFormat: s.audio_format } : {}),
            ...(s.is_cue_segment === 1 ? { isCueSegment: true } : {}),
            ...(cueMeta.parentTrackId ? { parentTrackId: cueMeta.parentTrackId } : {}),
            ...(typeof cueMeta.cueStartFrame === 'number' ? { cueStartFrame: cueMeta.cueStartFrame } : {}),
            ...(typeof cueMeta.cueEndFrame === 'number' ? { cueEndFrame: cueMeta.cueEndFrame } : {}),
            ...(typeof cueMeta.cueTimebaseHz === 'number' ? { cueTimebaseHz: cueMeta.cueTimebaseHz } : {}),
            ...(s.artwork_url ? { artworkUrl: s.artwork_url } : {}),
            ...(s.track_id ? { trackId: s.track_id } : {}),
            ...(s.album_id ? { albumId: s.album_id } : {}),
          } satisfies MousaRecordingSourceRef,
        };
      })
      .sort((a, b) => {
        const kr = sourceKindRank(a.ref.sourceKind) - sourceKindRank(b.ref.sourceKind);
        if (kr !== 0) return kr;
        if (a.ref.sourceKind === 'local') {
          if (a.ref.playable !== b.ref.playable) return a.ref.playable ? -1 : 1;
          const pr =
            audiophileEditionPriority({
              audioFormat: b.ref.audioFormat,
              editionLabel: b.ref.editionLabel,
              album: row.album ?? undefined,
            })
            - audiophileEditionPriority({
              audioFormat: a.ref.audioFormat,
              editionLabel: a.ref.editionLabel,
              album: row.album ?? undefined,
            });
          if (pr !== 0) return pr;
        }
        return a.idx - b.idx;
      })
      .map(entry => entry.ref);

    const genreMeta = row.genre_meta_json
      ? safeJsonParse<{
          primaryGenre?: string;
          subGenres?: string[];
          vocalType?: string;
          moodTags?: string[];
          genreConfidence?: number;
        }>(row.genre_meta_json, {})
      : {};

    return {
      recordingId: row.recording_id,
      workKey: row.work_key,
      title: row.title,
      artists: safeJsonParse<string[]>(row.artists_json, ['未知艺人']),
      ...(row.album ? { album: row.album } : {}),
      ...(row.year !== null ? { year: row.year } : {}),
      ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
      versionMarkers: safeJsonParse<string[]>(row.version_markers_json, []),
      language: row.language as MousaRecordingLanguage,
      ...(genreMeta.primaryGenre ? { primaryGenre: genreMeta.primaryGenre } : {}),
      ...(genreMeta.subGenres?.length ? { subGenres: genreMeta.subGenres } : {}),
      ...(genreMeta.vocalType ? { vocalType: genreMeta.vocalType } : {}),
      ...(genreMeta.moodTags?.length ? { moodTags: genreMeta.moodTags } : {}),
      ...(typeof genreMeta.genreConfidence === 'number' ? { genreConfidence: genreMeta.genreConfidence } : {}),
      ...(row.artwork_url ? { artworkUrl: row.artwork_url } : {}),
      sources,
    };
  }

  /**
   * 写入或取消某一来源的红心，幂等去重；不覆盖历史首次观察时间 first_observed_at。
   */
  setHeartSourceState(input: {
    accountDomain: string;
    recordingId: string;
    sourceKind: MousaHeartSourceKind;
    sourceEntityId: string;
    entityLevel: 'track' | 'album';
    liked: boolean;
    sourceLikedAt?: number | undefined;
    idempotencyKey?: string | undefined;
    clientTimestampMs?: number | undefined;
    nowMs: number;
  }): { aggregatedLiked: boolean; activeSources: MousaHeartSourceKind[]; entry?: MousaHeartPlaylistEntry; replayed?: boolean; applied?: boolean; supersededByNewer?: boolean } {
    const payloadHash = input.idempotencyKey
      ? createHash('sha256')
          .update(
            JSON.stringify([
              input.recordingId,
              input.sourceKind,
              input.sourceEntityId,
              input.entityLevel,
              input.liked,
            ]),
          )
          .digest('hex')
      : null;

    if (input.idempotencyKey && payloadHash) {
      const priorReceipt = this.db
        .prepare(`
          SELECT payload_hash, applied, superseded
          FROM heart_operation_receipts
          WHERE account_domain = ? AND idempotency_key = ?
        `)
        .get(input.accountDomain, input.idempotencyKey) as
        | { payload_hash: string; applied: number; superseded: number }
        | undefined;
      if (priorReceipt) {
        if (priorReceipt.payload_hash !== payloadHash) {
          const conflict = new Error('IDEMPOTENCY_CONFLICT');
          conflict.name = 'MousaHeartIdempotencyConflictError';
          throw conflict;
        }
        const current = this.getAggregatedHeartState(input.accountDomain, input.recordingId);
        return {
          ...current,
          replayed: true,
          applied: priorReceipt.applied === 1,
          supersededByNewer: priorReceipt.superseded === 1,
        };
      }
    }

    const existing = this.db
      .prepare(`
        SELECT first_observed_at, source_liked_at, state, updated_at
        FROM heart_ledger
        WHERE account_domain = ? AND recording_id = ? AND source_kind = ? AND source_entity_id = ? AND entity_level = ?
      `)
      .get(
        input.accountDomain,
        input.recordingId,
        input.sourceKind,
        input.sourceEntityId,
        input.entityLevel,
      ) as { first_observed_at: number; source_liked_at: number | null; state: string; updated_at: number } | undefined;

    if (
      existing &&
      typeof input.clientTimestampMs === 'number' &&
      Number.isSafeInteger(input.clientTimestampMs) &&
      input.clientTimestampMs < existing.updated_at
    ) {
      if (input.idempotencyKey && payloadHash) {
        this.db
          .prepare(`
            INSERT OR IGNORE INTO heart_operation_receipts (
              account_domain, idempotency_key, payload_hash, recording_id, liked, applied, superseded, created_at
            ) VALUES (?, ?, ?, ?, ?, 0, 1, ?)
          `)
          .run(input.accountDomain, input.idempotencyKey, payloadHash, input.recordingId, input.liked ? 1 : 0, input.nowMs);
      }
      const current = this.getAggregatedHeartState(input.accountDomain, input.recordingId);
      return { ...current, replayed: false, applied: false, supersededByNewer: true };
    }

    const nextState = input.liked ? 'active' : 'removed';
    const firstObservedAt = existing?.first_observed_at ?? input.nowMs;
    const sourceLikedAt = input.sourceLikedAt ?? existing?.source_liked_at ?? null;
    const effectiveUpdatedAt =
      typeof input.clientTimestampMs === 'number' && Number.isSafeInteger(input.clientTimestampMs)
        ? Math.max(input.nowMs, input.clientTimestampMs)
        : input.nowMs;

    this.db
      .prepare(`
        INSERT INTO heart_ledger (
          account_domain, recording_id, source_kind, source_entity_id, entity_level,
          state, source_liked_at, first_observed_at, updated_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_domain, recording_id, source_kind, source_entity_id, entity_level) DO UPDATE SET
          state = excluded.state,
          source_liked_at = COALESCE(excluded.source_liked_at, heart_ledger.source_liked_at),
          updated_at = excluded.updated_at,
          idempotency_key = COALESCE(excluded.idempotency_key, heart_ledger.idempotency_key)
      `)
      .run(
        input.accountDomain,
        input.recordingId,
        input.sourceKind,
        input.sourceEntityId,
        input.entityLevel,
        nextState,
        sourceLikedAt,
        firstObservedAt,
        effectiveUpdatedAt,
        input.idempotencyKey ?? null,
      );

    if (input.idempotencyKey && payloadHash) {
      this.db
        .prepare(`
          INSERT OR IGNORE INTO heart_operation_receipts (
            account_domain, idempotency_key, payload_hash, recording_id, liked, applied, superseded, created_at
          ) VALUES (?, ?, ?, ?, ?, 1, 0, ?)
        `)
        .run(input.accountDomain, input.idempotencyKey, payloadHash, input.recordingId, input.liked ? 1 : 0, input.nowMs);
    }

    // 单曲明确红心时自动解除对该录音的历史屏蔽
    if (input.liked && input.entityLevel === 'track') {
      this.db
        .prepare('DELETE FROM blocked_recordings WHERE account_domain = ? AND recording_id = ?')
        .run(input.accountDomain, input.recordingId);
    }

    const result = this.getAggregatedHeartState(input.accountDomain, input.recordingId);
    return { ...result, replayed: false, applied: true, supersededByNewer: false };
  }

  listActiveHeartSourcesForRecording(
    accountDomain: string,
    recordingId: string,
    entityLevel: 'track' | 'album',
  ): Array<{ sourceKind: MousaHeartSourceKind; sourceEntityId: string }> {
    const rows = this.db
      .prepare(`
        SELECT source_kind, source_entity_id
        FROM heart_ledger
        WHERE account_domain = ? AND recording_id = ? AND entity_level = ? AND state = 'active'
      `)
      .all(accountDomain, recordingId, entityLevel) as Array<{
        source_kind: string;
        source_entity_id: string;
      }>;
    return rows.map(r => ({
      sourceKind: r.source_kind as MousaHeartSourceKind,
      sourceEntityId: r.source_entity_id,
    }));
  }

  clearAllHeartSourcesForRecording(input: {
    accountDomain: string;
    recordingId: string;
    entityLevel: 'track' | 'album';
    idempotencyKey?: string | undefined;
    nowMs: number;
  }): { aggregatedLiked: boolean; activeSources: MousaHeartSourceKind[]; entry?: MousaHeartPlaylistEntry } {
    this.db
      .prepare(`
        UPDATE heart_ledger
        SET state = 'removed',
            updated_at = ?,
            idempotency_key = COALESCE(?, idempotency_key)
        WHERE account_domain = ? AND recording_id = ? AND entity_level = ? AND state = 'active'
      `)
      .run(
        input.nowMs,
        input.idempotencyKey ?? null,
        input.accountDomain,
        input.recordingId,
        input.entityLevel,
      );
    return this.getAggregatedHeartState(input.accountDomain, input.recordingId);
  }

  getAggregatedHeartState(
    accountDomain: string,
    recordingId: string,
  ): { aggregatedLiked: boolean; activeSources: MousaHeartSourceKind[]; entry?: MousaHeartPlaylistEntry } {
    const rows = this.db
      .prepare(`
        SELECT source_kind, source_entity_id, source_liked_at, first_observed_at, updated_at
        FROM heart_ledger
        WHERE account_domain = ? AND recording_id = ? AND entity_level = 'track' AND state = 'active'
        ORDER BY updated_at DESC
      `)
      .all(accountDomain, recordingId) as Array<{
        source_kind: string;
        source_entity_id: string;
        source_liked_at: number | null;
        first_observed_at: number;
        updated_at: number;
      }>;

    if (!rows.length) {
      return { aggregatedLiked: false, activeSources: [] };
    }

    const sources: MousaHeartSourceState[] = rows.map(r => ({
      sourceKind: r.source_kind as MousaHeartSourceKind,
      sourceEntityId: r.source_entity_id,
      ...(r.source_liked_at !== null ? { likedAt: r.source_liked_at } : {}),
      firstObservedAt: r.first_observed_at,
    }));
    const activeSources = [...new Set(sources.map(s => s.sourceKind))];
    const recording = this.getRecordingSummary(recordingId);
    if (!recording) {
      return { aggregatedLiked: true, activeSources };
    }
    return {
      aggregatedLiked: true,
      activeSources,
      entry: {
        recording,
        sources,
        firstObservedAt: Math.min(...rows.map(r => r.first_observed_at)),
        updatedAt: Math.max(...rows.map(r => r.updated_at)),
      },
    };
  }

  /**
   * 仅返回单曲红心（entity_level = 'track'）的聚合歌单分页；专辑级收藏不混入单曲红心。
   */
  listAggregatedHearts(input: {
    accountDomain: string;
    offset: number;
    limit: number;
    source?: MousaHeartSourceKind | 'all' | undefined;
    query?: string | undefined;
  }): MousaHeartPlaylistPage {
    const allRows = this.db
      .prepare(`
        SELECT h.recording_id, h.source_kind, h.source_entity_id, h.source_liked_at,
               h.first_observed_at, h.updated_at, r.title, r.artists_json, r.album
        FROM heart_ledger h
        JOIN recording_identities r ON r.recording_id = h.recording_id
        WHERE h.account_domain = ? AND h.entity_level = 'track' AND h.state = 'active'
        ORDER BY h.updated_at DESC
      `)
      .all(input.accountDomain) as Array<{
        recording_id: string;
        source_kind: string;
        source_entity_id: string;
        source_liked_at: number | null;
        first_observed_at: number;
        updated_at: number;
        title: string;
        artists_json: string;
        album: string | null;
      }>;

    const grouped = new Map<
      string,
      {
        recordingId: string;
        sources: MousaHeartSourceState[];
        firstObservedAt: number;
        updatedAt: number;
        searchHaystack: string;
      }
    >();

    for (const row of allRows) {
      let bucket = grouped.get(row.recording_id);
      if (!bucket) {
        bucket = {
          recordingId: row.recording_id,
          sources: [],
          firstObservedAt: row.first_observed_at,
          updatedAt: row.updated_at,
          searchHaystack: `${row.title} ${row.artists_json} ${row.album ?? ''}`.toLocaleLowerCase(),
        };
        grouped.set(row.recording_id, bucket);
      }
      bucket.sources.push({
        sourceKind: row.source_kind as MousaHeartSourceKind,
        sourceEntityId: row.source_entity_id,
        ...(row.source_liked_at !== null ? { likedAt: row.source_liked_at } : {}),
        firstObservedAt: row.first_observed_at,
      });
      bucket.firstObservedAt = Math.min(bucket.firstObservedAt, row.first_observed_at);
      bucket.updatedAt = Math.max(bucket.updatedAt, row.updated_at);
    }

    const sourceCounts: Record<MousaHeartSourceKind, number> = {
      netease: 0,
      local: 0,
      mobile: 0,
      roon: 0,
    };
    for (const bucket of grouped.values()) {
      const seenKinds = new Set(bucket.sources.map(s => s.sourceKind));
      for (const kind of MOUSA_HEART_SOURCE_KINDS) {
        if (seenKinds.has(kind)) sourceCounts[kind] += 1;
      }
    }

    const queryText = input.query?.trim().toLocaleLowerCase() ?? '';
    const filtered = [...grouped.values()]
      .filter(bucket => {
        if (input.source && input.source !== 'all') {
          if (!bucket.sources.some(s => s.sourceKind === input.source)) return false;
        }
        if (queryText && !bucket.searchHaystack.includes(queryText)) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || a.recordingId.localeCompare(b.recordingId));

    const total = filtered.length;
    const sliced = filtered.slice(input.offset, input.offset + input.limit);
    const items: MousaHeartPlaylistEntry[] = [];
    for (const bucket of sliced) {
      const recording = this.getRecordingSummary(bucket.recordingId);
      if (!recording) continue;
      items.push({
        recording,
        sources: bucket.sources,
        firstObservedAt: bucket.firstObservedAt,
        updatedAt: bucket.updatedAt,
      });
    }

    return {
      accountDomain: input.accountDomain,
      total,
      offset: input.offset,
      limit: input.limit,
      hasMore: input.offset + items.length < total,
      sourceCounts,
      items,
    };
  }

  getActiveHeartSeeds(accountDomain: string): StoredHeartSeed[] {
    const rows = this.db
      .prepare(`
        SELECT recording_id, source_kind, source_entity_id, entity_level,
               source_liked_at, first_observed_at, updated_at
        FROM heart_ledger
        WHERE account_domain = ? AND state = 'active'
        ORDER BY updated_at DESC
      `)
      .all(accountDomain) as Array<{
        recording_id: string;
        source_kind: string;
        source_entity_id: string;
        entity_level: string;
        source_liked_at: number | null;
        first_observed_at: number;
        updated_at: number;
      }>;

    const byKey = new Map<string, StoredHeartSeed>();
    for (const row of rows) {
      const key = `${row.entity_level}:${row.recording_id}`;
      let entry = byKey.get(key);
      if (!entry) {
        const recording = this.getRecordingSummary(row.recording_id);
        if (!recording) continue;
        entry = {
          recording,
          entityLevel: row.entity_level === 'album' ? 'album' : 'track',
          firstObservedAt: row.first_observed_at,
          ...(row.source_liked_at !== null ? { sourceLikedAt: row.source_liked_at } : {}),
          updatedAt: row.updated_at,
          sources: [],
        };
        byKey.set(key, entry);
      }
      entry.sources.push({
        sourceKind: row.source_kind as MousaHeartSourceKind,
        sourceEntityId: row.source_entity_id,
        ...(row.source_liked_at !== null ? { likedAt: row.source_liked_at } : {}),
        firstObservedAt: row.first_observed_at,
      });
      entry.firstObservedAt = Math.min(entry.firstObservedAt, row.first_observed_at);
      entry.updatedAt = Math.max(entry.updatedAt, row.updated_at);
    }
    return [...byKey.values()];
  }

  /** 按外部全量快照同步某来源（如网易云红心列表）：新增补齐且仅记首次观察时间，已取消项标记 removed。若 reconcileRemovals=false（例如分页截断）则仅增补活跃项、绝不误删尾部红心。 */
  reconcileSourceSnapshot(input: {
    accountDomain: string;
    sourceKind: MousaHeartSourceKind;
    entityLevel: 'track' | 'album';
    activeEntities: ReadonlyMap<string, string>; // sourceEntityId -> recordingId
    nowMs: number;
    reconcileRemovals?: boolean | undefined;
  }): number {
    const existingRows = this.db
      .prepare(`
        SELECT recording_id, source_entity_id, state
        FROM heart_ledger
        WHERE account_domain = ? AND source_kind = ? AND entity_level = ?
      `)
      .all(input.accountDomain, input.sourceKind, input.entityLevel) as Array<{
        recording_id: string;
        source_entity_id: string;
        state: string;
      }>;

    let changed = 0;
    const existingByEntity = new Map(existingRows.map(r => [r.source_entity_id, r]));

    for (const [sourceEntityId, recordingId] of input.activeEntities.entries()) {
      const prev = existingByEntity.get(sourceEntityId);
      if (!prev || prev.state !== 'active') {
        this.setHeartSourceState({
          accountDomain: input.accountDomain,
          recordingId,
          sourceKind: input.sourceKind,
          sourceEntityId,
          entityLevel: input.entityLevel,
          liked: true,
          nowMs: input.nowMs,
        });
        changed += 1;
      }
    }

    if (input.reconcileRemovals !== false) {
      for (const row of existingRows) {
        if (row.state === 'active' && !input.activeEntities.has(row.source_entity_id)) {
          this.setHeartSourceState({
            accountDomain: input.accountDomain,
            recordingId: row.recording_id,
            sourceKind: input.sourceKind,
            sourceEntityId: row.source_entity_id,
            entityLevel: input.entityLevel,
            liked: false,
            nowMs: input.nowMs,
          });
          changed += 1;
        }
      }
    }
    return changed;
  }

  getIssueByDate(accountDomain: string, recommendationDate: string): MousaDaily35Issue | null {
    const row = this.db
      .prepare(`
        SELECT issue_id, account_domain, recommendation_date, time_zone, revision,
               status, seed_count, target_count, index_version, policy_version, degradation_reasons_json, generated_at
        FROM daily35_issues
        WHERE account_domain = ? AND recommendation_date = ?
      `)
      .get(accountDomain, recommendationDate) as
      | {
          issue_id: string;
          account_domain: string;
          recommendation_date: string;
          time_zone: string;
          revision: number;
          status: string;
          seed_count: number;
          target_count: number;
          index_version: string | null;
          policy_version: string | null;
          degradation_reasons_json: string | null;
          generated_at: number;
        }
      | undefined;
    if (!row) return null;
    return this.hydrateIssue(row);
  }

  getLatestIssue(accountDomain: string): MousaDaily35Issue | null {
    const row = this.db
      .prepare(`
        SELECT issue_id, account_domain, recommendation_date, time_zone, revision,
               status, seed_count, target_count, index_version, policy_version, degradation_reasons_json, generated_at
        FROM daily35_issues
        WHERE account_domain = ?
        ORDER BY recommendation_date DESC, generated_at DESC
        LIMIT 1
      `)
      .get(accountDomain) as
      | {
          issue_id: string;
          account_domain: string;
          recommendation_date: string;
          time_zone: string;
          revision: number;
          status: string;
          seed_count: number;
          target_count: number;
          index_version: string | null;
          policy_version: string | null;
          degradation_reasons_json: string | null;
          generated_at: number;
        }
      | undefined;
    if (!row) return null;
    return this.hydrateIssue(row);
  }

  private hydrateIssue(row: {
    issue_id: string;
    account_domain: string;
    recommendation_date: string;
    time_zone: string;
    revision: number;
    status: string;
    seed_count: number;
    target_count: number;
    index_version: string | null;
    policy_version: string | null;
    degradation_reasons_json: string | null;
    generated_at: number;
  }): MousaDaily35Issue {
    const itemRows = this.db
      .prepare(`
        SELECT slot_index, recording_id, slot_tier, seed_recording_id, seed_title,
               recall_channels_json, reason_text, evidence_tags_json, replaced_count,
               familiarity, analysis_state, radar_json
        FROM daily35_items
        WHERE issue_id = ?
        ORDER BY slot_index ASC
      `)
      .all(row.issue_id) as Array<{
        slot_index: number;
        recording_id: string;
        slot_tier: string;
        seed_recording_id: string | null;
        seed_title: string | null;
        recall_channels_json: string;
        reason_text: string;
        evidence_tags_json: string | null;
        replaced_count: number;
        familiarity: string | null;
        radar_json: string | null;
        analysis_state: string | null;
      }>;

    const items: MousaDaily35Item[] = [];
    const tierCounts = { core: 0, adjacent: 0, explore: 0 };
    const familiarityCounts = { unheard: 0, heardUnhearted: 0, hearted: 0 };
    for (const itemRow of itemRows) {
      const recording = this.getRecordingSummary(itemRow.recording_id);
      if (!recording) continue;
      const heartState = this.getAggregatedHeartState(row.account_domain, itemRow.recording_id);
      const tier = itemRow.slot_tier as MousaDaily35SlotTier;
      tierCounts[tier] += 1;
      const evidenceTags = safeJsonParse<string[] | undefined>(itemRow.evidence_tags_json, undefined);
      const radar = parseRadar(itemRow.radar_json);
      const familiarity =
        itemRow.familiarity === 'hearted' || itemRow.familiarity === 'unheard_in_mousa' || itemRow.familiarity === 'heard_unhearted' || itemRow.familiarity === 'long_unheard'
          ? itemRow.familiarity
          : undefined;
      if (familiarity === 'hearted') familiarityCounts.hearted += 1;
      else if (familiarity === 'unheard_in_mousa') familiarityCounts.unheard += 1;
      else if (familiarity === 'heard_unhearted' || familiarity === 'long_unheard') familiarityCounts.heardUnhearted += 1;
      const analysisState =
        itemRow.analysis_state === 'current' || itemRow.analysis_state === 'metadata_only'
          ? itemRow.analysis_state
          : undefined;
      items.push({
        slotIndex: itemRow.slot_index,
        recording: pinRecording(recording, radar),
        ...(radar ? { radarKind: radar.radarKind } : {}),
        slotTier: tier,
        ...(itemRow.seed_recording_id ? { seedRecordingId: itemRow.seed_recording_id } : {}),
        ...(itemRow.seed_title ? { seedTitle: itemRow.seed_title } : {}),
        recallChannels: safeJsonParse<MousaDaily35RecallChannel[]>(itemRow.recall_channels_json, []),
        reasonText: itemRow.reason_text,
        aggregatedLiked: heartState.aggregatedLiked,
        activeHeartSources: heartState.activeSources,
        replacedCount: itemRow.replaced_count,
        ...(evidenceTags?.length ? { evidenceTags } : {}),
        ...(familiarity ? { familiarity } : {}),
        ...(analysisState ? { analysisState } : {}),
      });
    }
    const degradationReasons = safeJsonParse<string[] | undefined>(row.degradation_reasons_json, undefined);

    return {
      issueId: row.issue_id,
      accountDomain: row.account_domain,
      recommendationDate: row.recommendation_date,
      timeZone: row.time_zone,
      revision: row.revision,
      status: row.status as MousaDaily35Issue['status'],
      seedCount: row.seed_count,
      targetCount: row.target_count,
      generatedAt: row.generated_at,
      ...(row.index_version ? { indexVersion: row.index_version } : {}),
      ...(row.policy_version ? { policyVersion: row.policy_version } : {}),
      ...(degradationReasons?.length ? { degradationReasons } : {}),
      ...(familiarityCounts.unheard + familiarityCounts.heardUnhearted + familiarityCounts.hearted > 0 ? { familiarityCounts } : {}),
      tierCounts,
      items,
    };
  }

  /**
   * Audit #R04: Read hydrated backup pool entries for deterministic per-client playability adaptation
   * (e.g. replacing desktop-only CUE slots for mobile/Roon without mutating the frozen issue).
   */
  getIssueBackupItems(issueId: string, accountDomain: string): MousaDaily35Item[] {
    const rows = this.db
      .prepare(`
        SELECT rank_order, recording_id, slot_tier, seed_recording_id, seed_title,
               recall_channels_json, reason_text, evidence_tags_json, radar_json
        FROM daily35_backup_pool
        WHERE issue_id = ? AND consumed = 0 AND EXISTS (
          SELECT 1 FROM daily35_issues WHERE daily35_issues.issue_id = daily35_backup_pool.issue_id AND account_domain = ?
        )
        ORDER BY rank_order ASC
      `)
      .all(issueId, accountDomain) as Array<{
        radar_json: string | null;
        rank_order: number;
        recording_id: string;
        slot_tier: string;
        seed_recording_id: string | null;
        seed_title: string | null;
        recall_channels_json: string;
        reason_text: string;
        evidence_tags_json: string | null;
      }>;
    const out: MousaDaily35Item[] = [];
    for (const r of rows) {
      const summary = this.getRecordingSummary(r.recording_id);
      if (!summary) continue;
      const heartState = this.getAggregatedHeartState(accountDomain, r.recording_id);
      const evidenceTags = r.evidence_tags_json ? safeJsonParse<string[]>(r.evidence_tags_json, []) : undefined;
      const radar = parseRadar(r.radar_json);
      out.push({
        slotIndex: r.rank_order,
        slotTier: r.slot_tier as MousaDaily35SlotTier,
        recording: pinRecording(summary, radar),
        ...(radar ? { radarKind: radar.radarKind, familiarity: radar.familiarity } : {}),
        ...(radar?.analysisState ? { analysisState: radar.analysisState } : {}),
        ...(r.seed_recording_id ? { seedRecordingId: r.seed_recording_id } : {}),
        ...(r.seed_title ? { seedTitle: r.seed_title } : {}),
        recallChannels: safeJsonParse<MousaDaily35RecallChannel[]>(r.recall_channels_json, []),
        reasonText: r.reason_text,
        aggregatedLiked: heartState.aggregatedLiked,
        activeHeartSources: heartState.activeSources,
        replacedCount: 0,
        ...(evidenceTags?.length ? { evidenceTags } : {}),
      });
    }
    return out;
  }

  /**
   * Audit #R07: Resolve slot -> recording mapping across both live and archived revisions of the same issueId
   * so delayed offline iPhone feedback on a prior revision stays attributed accurately.
   */
  getHistoricalRevisionSlots(issueId: string, revision: number): ReadonlyMap<number, string> {
    const rows = this.db
      .prepare('SELECT slot_index, recording_id FROM daily35_issue_revision_slots WHERE issue_id = ? AND revision = ?')
      .all(issueId, revision) as Array<{ slot_index: number; recording_id: string }>;
    const map = new Map<number, string>();
    for (const r of rows) map.set(r.slot_index, r.recording_id);
    return map;
  }

  saveIssue(input: {
    issueId: string;
    accountDomain: string;
    recommendationDate: string;
    timeZone: string;
    status: MousaDaily35Issue['status'];
    seedCount: number;
    targetCount: number;
    indexVersion?: string | undefined;
    policyVersion?: string | undefined;
    degradationReasons?: readonly string[] | undefined;
    replaceIfUnindexed?: boolean | undefined;
    replaceExisting?: boolean | undefined;
    generatedAt: number;
    items: readonly {
      slotIndex: number;
      recordingId: string;
      slotTier: MousaDaily35SlotTier;
      seedRecordingId?: string | undefined;
      seedTitle?: string | undefined;
      recallChannels: readonly MousaDaily35RecallChannel[];
      reasonText: string;
      evidenceTags?: readonly string[] | undefined;
      familiarity?: MousaDaily35Item['familiarity'];
      radar?: RadarStamp;
      analysisState?: 'current' | 'metadata_only' | undefined;
    }[];
    backupPool: readonly BackupCandidateRecord[];
  }): MousaDaily35Issue {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT issue_id, revision, index_version FROM daily35_issues WHERE account_domain = ? AND recommendation_date = ?')
        .get(input.accountDomain, input.recommendationDate) as
        | { issue_id: string; revision: number; index_version: string | null }
        | undefined;
      let effectiveIssueId = input.issueId;
      let nextRevision = 1;
      let upgradingInPlace = false;
      const degradationJson = input.degradationReasons?.length ? JSON.stringify([...input.degradationReasons]) : null;
      if (existing) {
        if (input.replaceExisting || (input.replaceIfUnindexed && !existing.index_version && input.indexVersion)) {
          // Audit #R07: Preserve the EXACT SAME `issue_id` on same-day acoustic index upgrade or explicit user refresh,
          // archive old revision's slot->recording map for delayed offline feedback, and bump revision in-place!
          effectiveIssueId = existing.issue_id;
          nextRevision = existing.revision + 1;
          upgradingInPlace = true;

          const oldItems = this.db
            .prepare('SELECT slot_index, recording_id FROM daily35_items WHERE issue_id = ?')
            .all(existing.issue_id) as Array<{ slot_index: number; recording_id: string }>;
          const archiveStmt = this.db.prepare(`
            INSERT OR REPLACE INTO daily35_issue_revision_slots (
              issue_id, revision, slot_index, recording_id, archived_at
            ) VALUES (?, ?, ?, ?, ?)
          `);
          for (const oi of oldItems) {
            archiveStmt.run(existing.issue_id, existing.revision, oi.slot_index, oi.recording_id, input.generatedAt);
          }

          this.db.prepare('DELETE FROM daily35_items WHERE issue_id = ?').run(existing.issue_id);
          this.db.prepare('DELETE FROM daily35_backup_pool WHERE issue_id = ?').run(existing.issue_id);
          this.db
            .prepare(`
              UPDATE daily35_issues
              SET time_zone = ?, revision = ?, status = ?, seed_count = ?, target_count = ?,
                  index_version = ?, policy_version = ?, degradation_reasons_json = ?, generated_at = ?, updated_at = ?
              WHERE issue_id = ?
            `)
            .run(
              input.timeZone,
              nextRevision,
              input.status,
              input.seedCount,
              input.targetCount,
              input.indexVersion ?? null,
              input.policyVersion ?? null,
              degradationJson,
              input.generatedAt,
              input.generatedAt,
              existing.issue_id,
            );
        } else {
          this.db.exec('ROLLBACK');
          return this.getIssueByDate(input.accountDomain, input.recommendationDate)!;
        }
      }

      if (!upgradingInPlace) {
        this.db
          .prepare(`
            INSERT INTO daily35_issues (
              issue_id, account_domain, recommendation_date, time_zone, revision,
              status, seed_count, target_count, index_version, policy_version, degradation_reasons_json, generated_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            effectiveIssueId,
            input.accountDomain,
            input.recommendationDate,
            input.timeZone,
            nextRevision,
            input.status,
            input.seedCount,
            input.targetCount,
            input.indexVersion ?? null,
            input.policyVersion ?? null,
            degradationJson,
            input.generatedAt,
            input.generatedAt,
          );
      }

      const insertItem = this.db.prepare(`
        INSERT INTO daily35_items (
          issue_id, slot_index, recording_id, slot_tier, seed_recording_id, seed_title,
          recall_channels_json, reason_text, evidence_tags_json, familiarity, analysis_state, radar_json, replaced_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `);
      for (const item of input.items) {
        insertItem.run(
          effectiveIssueId,
          item.slotIndex,
          item.recordingId,
          item.slotTier,
          item.seedRecordingId ?? null,
          item.seedTitle ?? null,
          JSON.stringify(item.recallChannels),
          item.reasonText,
          item.evidenceTags ? JSON.stringify(item.evidenceTags) : null,
          item.familiarity ?? null,
          item.analysisState ?? null,
          item.radar ? JSON.stringify(item.radar) : null,
          input.generatedAt,
        );
      }

      const insertBackup = this.db.prepare(`
        INSERT INTO daily35_backup_pool (
          issue_id, rank_order, recording_id, slot_tier, seed_recording_id, seed_title,
          recall_channels_json, reason_text, evidence_tags_json, score, radar_json, consumed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `);
      input.backupPool.forEach((candidate, idx) => {
        insertBackup.run(
          effectiveIssueId,
          idx,
          candidate.recordingId,
          candidate.slotTier,
          candidate.seedRecordingId ?? null,
          candidate.seedTitle ?? null,
          JSON.stringify(candidate.recallChannels),
          candidate.reasonText,
          candidate.evidenceTags ? JSON.stringify(candidate.evidenceTags) : null,
          candidate.score,
          candidate.radar ? JSON.stringify(candidate.radar) : null,
        );
      });

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return this.getIssueByDate(input.accountDomain, input.recommendationDate)!;
  }

  /**
   * 明确屏蔽某录音：永久记入 blocked_recordings；若命中当日歌单槽位，仅原位替换受影响槽位并递增 revision。
   */
  private applyBlockAndReplaceInTx(input: {
    accountDomain: string;
    recordingId: string;
    recommendationDate: string;
    nowMs: number;
  }): { touchedIssue: boolean; replacedSlots: number[] } {
    const replacedSlots: number[] = [];
    let touchedIssue = false;

    this.db
      .prepare(`
        INSERT INTO blocked_recordings (account_domain, recording_id, reason, created_at)
        VALUES (?, ?, 'user_dislike', ?)
        ON CONFLICT(account_domain, recording_id) DO UPDATE SET created_at = excluded.created_at
      `)
      .run(input.accountDomain, input.recordingId, input.nowMs);

    const issueRow = this.db
      .prepare('SELECT issue_id, revision FROM daily35_issues WHERE account_domain = ? AND recommendation_date = ?')
      .get(input.accountDomain, input.recommendationDate) as { issue_id: string; revision: number } | undefined;

    if (issueRow) {
      const matchingSlots = this.db
        .prepare('SELECT slot_index, slot_tier, replaced_count FROM daily35_items WHERE issue_id = ? AND recording_id = ?')
        .all(issueRow.issue_id, input.recordingId) as Array<{ slot_index: number; slot_tier: string; replaced_count: number }>;

      if (matchingSlots.length > 0) {
        touchedIssue = true;
        const activeIds = new Set(
          (this.db.prepare('SELECT recording_id FROM daily35_items WHERE issue_id = ?').all(issueRow.issue_id) as Array<{ recording_id: string }>).map(
            r => r.recording_id,
          ),
        );
        const blockedIds = this.getBlockedRecordingIds(input.accountDomain);
        const backups = this.db
          .prepare(`
            SELECT rank_order, recording_id, slot_tier, seed_recording_id, seed_title,
                   recall_channels_json, reason_text, evidence_tags_json, radar_json
            FROM daily35_backup_pool
            WHERE issue_id = ? AND consumed = 0
            ORDER BY rank_order ASC
          `)
          .all(issueRow.issue_id) as Array<{
            radar_json: string | null;
            rank_order: number;
            recording_id: string;
            slot_tier: string;
            seed_recording_id: string | null;
            seed_title: string | null;
            recall_channels_json: string;
            reason_text: string;
            evidence_tags_json: string | null;
          }>;

        for (const slot of matchingSlots) {
          const pick =
            backups.find(b => b.slot_tier === slot.slot_tier && !activeIds.has(b.recording_id) && !blockedIds.has(b.recording_id))
            ?? backups.find(b => !activeIds.has(b.recording_id) && !blockedIds.has(b.recording_id));

          if (pick) {
            const radar = parseRadar(pick.radar_json);
            activeIds.add(pick.recording_id);
            this.db
              .prepare('UPDATE daily35_backup_pool SET consumed = 1 WHERE issue_id = ? AND rank_order = ?')
              .run(issueRow.issue_id, pick.rank_order);
            this.db
              .prepare(`
                UPDATE daily35_items
                SET recording_id = ?, slot_tier = ?, seed_recording_id = ?, seed_title = ?,
                    recall_channels_json = ?, reason_text = ?, evidence_tags_json = ?,
                    radar_json = ?, familiarity = ?, analysis_state = ?,
                    replaced_count = replaced_count + 1, updated_at = ?
                WHERE issue_id = ? AND slot_index = ?
              `)
              .run(
                pick.recording_id,
                pick.slot_tier,
                pick.seed_recording_id,
                pick.seed_title,
                pick.recall_channels_json,
                pick.reason_text,
                pick.evidence_tags_json,
                pick.radar_json,
                radar?.familiarity ?? null,
                radar?.analysisState ?? null,
                input.nowMs,
                issueRow.issue_id,
                slot.slot_index,
              );
          } else {
            // 备用池已空时移除该槽位，宁缺毋滥
            this.db
              .prepare('DELETE FROM daily35_items WHERE issue_id = ? AND slot_index = ?')
              .run(issueRow.issue_id, slot.slot_index);
          }
          replacedSlots.push(slot.slot_index);
        }

        this.db
          .prepare('UPDATE daily35_issues SET revision = revision + 1, updated_at = ? WHERE issue_id = ?')
          .run(input.nowMs, issueRow.issue_id);
      }
    }

    return { touchedIssue, replacedSlots };
  }

  blockRecordingAndReplaceSlot(input: {
    accountDomain: string;
    recordingId: string;
    recommendationDate: string;
    nowMs: number;
  }): { issue?: MousaDaily35Issue; replacedSlots: number[] } {
    this.db.exec('BEGIN IMMEDIATE');
    let result: { touchedIssue: boolean; replacedSlots: number[] };
    try {
      result = this.applyBlockAndReplaceInTx(input);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const refreshedIssue = result.touchedIssue ? this.getIssueByDate(input.accountDomain, input.recommendationDate) : null;
    return {
      ...(refreshedIssue ? { issue: refreshedIssue } : {}),
      replacedSlots: result.replacedSlots,
    };
  }

  /**
   * 原子化写入单条反馈事件，并在同一 SQLite 事务内完成 dislike_recording 的屏蔽与日榜换槽。
   * 任何底层写库异常都会直接向上抛出并回滚，绝不伪装成幂等去重吞掉。
   */
  private feedbackContext(input: {accountDomain: string; event: MousaFeedbackEventInput; localSourceKey?: string | undefined}) {
    const {event, accountDomain} = input;
    if (!event.issueId || event.slotIndex === undefined) return { sourceKey: input.localSourceKey, radarKind: undefined };
    // 只信本人的实际发行版本。换批后的延迟反馈不能归给相同槽位的新歌。
    const slot = this.db.prepare(`
      SELECT i.radar_json FROM daily35_items i JOIN daily35_issues d USING(issue_id)
      WHERE d.account_domain = ? AND i.issue_id = ? AND i.slot_index = ? AND i.recording_id = ?
    `).get(accountDomain, event.issueId, event.slotIndex, event.recordingId);
    // 候补不改原槽位。只有本成员、原槽位和本期候补三者同时吻合才可建立来源证据。
    const backup = !slot && event.isBackupReplacement && event.canonicalRecordingId
      ? this.db.prepare(`
          SELECT b.radar_json FROM daily35_backup_pool b
          JOIN daily35_issues d USING(issue_id) JOIN daily35_items i USING(issue_id)
          WHERE d.account_domain = ? AND b.issue_id = ? AND i.slot_index = ?
            AND i.recording_id = ? AND b.recording_id = ? AND b.consumed = 0
        `).get(accountDomain, event.issueId, event.slotIndex, event.canonicalRecordingId, event.recordingId)
      : undefined;
    const radar = parseRadar((slot ?? backup)?.radar_json as string | null);
    return { sourceKey: radar?.sourceKey, radarKind: radar?.radarKind };
  }

  recordFeedbackAndApply(input: {
    localSourceKey?: string | undefined;
    eventId: string;
    accountDomain: string;
    event: MousaFeedbackEventInput;
    recommendationDate: string;
    nowMs: number;
  }): { accepted: boolean; issue?: MousaDaily35Issue; replacedSlots: number[] } {
    const {sourceKey, radarKind} = this.feedbackContext(input);
    const excludeFromLearning =
      input.event.playbackEndReason === 'playback_error'
      || input.event.playbackEndReason === 'system_interrupt'
      || input.event.interruptReason !== undefined
      || input.event.excludeFromLearning === true
      || input.event.playbackOrigin === 'recording-workbench'
      || input.event.playbackOrigin === 'test-audition'
      || input.event.eventType === 'system_interrupt';

    this.db.exec('BEGIN IMMEDIATE');
    let accepted = false;
    let touchedIssue = false;
    let replacedSlots: number[] = [];
    try {
      const targetRecordingId = this.resolveCanonicalRecordingId(input.event.recordingId);
      const result = this.db
        .prepare(`
          INSERT OR IGNORE INTO taste_events (
            event_id, account_domain, recording_id, issue_id, slot_index, event_type,
            listened_ms, track_duration_ms, playback_origin, exclude_from_learning,
            interrupt_reason, device_id, idempotency_key, occurred_at,
            session_id, canonical_recording_id, is_backup_replacement, playback_end_reason, selection_mode, source_key, radar_kind
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.eventId,
          input.accountDomain,
          targetRecordingId,
          input.event.issueId ?? null,
          input.event.slotIndex ?? null,
          input.event.eventType,
          input.event.listenedMs ?? null,
          input.event.trackDurationMs ?? null,
          input.event.playbackOrigin ?? 'other',
          excludeFromLearning ? 1 : 0,
          input.event.interruptReason ?? null,
          input.event.deviceId ?? null,
          input.event.idempotencyKey ?? null,
          input.event.occurredAt ?? input.nowMs,
          input.event.sessionId ?? null,
          input.event.canonicalRecordingId ? this.resolveCanonicalRecordingId(input.event.canonicalRecordingId) : null,
          input.event.isBackupReplacement ? 1 : 0,
          input.event.playbackEndReason ?? null,
          input.event.selectionMode ?? null,
          sourceKey ?? null,
          radarKind ?? null,
        );
      accepted = Number(result.changes) > 0;

      if (input.event.eventType === 'dislike_recording') {
        // 即使遇到历史半成功幂等重试（taste_events 已存在但屏蔽未落盘），仍在同一事务内补齐屏蔽与换槽
        const alreadyBlocked = !accepted && Boolean(
          this.db
            .prepare('SELECT 1 FROM blocked_recordings WHERE account_domain = ? AND recording_id = ? LIMIT 1')
            .get(input.accountDomain, targetRecordingId),
        );
        if (accepted || !alreadyBlocked) {
          const swapped = this.applyBlockAndReplaceInTx({
            accountDomain: input.accountDomain,
            recordingId: targetRecordingId,
            recommendationDate: input.recommendationDate,
            nowMs: input.nowMs,
          });
          touchedIssue = swapped.touchedIssue;
          replacedSlots = swapped.replacedSlots;
        }
      }

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const refreshedIssue = touchedIssue ? this.getIssueByDate(input.accountDomain, input.recommendationDate) : null;
    return {
      accepted,
      ...(refreshedIssue ? { issue: refreshedIssue } : {}),
      replacedSlots,
    };
  }

  recordFeedbackEvent(input: {
    localSourceKey?: string | undefined;
    eventId: string;
    accountDomain: string;
    event: MousaFeedbackEventInput;
    nowMs: number;
  }): { accepted: boolean } {
    const {sourceKey, radarKind} = this.feedbackContext(input);
    const excludeFromLearning =
      input.event.playbackEndReason === 'playback_error'
      || input.event.playbackEndReason === 'system_interrupt'
      || input.event.interruptReason !== undefined
      || input.event.excludeFromLearning === true
      || input.event.playbackOrigin === 'recording-workbench'
      || input.event.playbackOrigin === 'test-audition'
      || input.event.eventType === 'system_interrupt';

    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO taste_events (
          event_id, account_domain, recording_id, issue_id, slot_index, event_type,
          listened_ms, track_duration_ms, playback_origin, exclude_from_learning,
          interrupt_reason, device_id, idempotency_key, occurred_at,
          session_id, canonical_recording_id, is_backup_replacement, playback_end_reason, selection_mode, source_key, radar_kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.eventId,
        input.accountDomain,
        this.resolveCanonicalRecordingId(input.event.recordingId),
        input.event.issueId ?? null,
        input.event.slotIndex ?? null,
        input.event.eventType,
        input.event.listenedMs ?? null,
        input.event.trackDurationMs ?? null,
        input.event.playbackOrigin ?? 'other',
        excludeFromLearning ? 1 : 0,
        input.event.interruptReason ?? null,
        input.event.deviceId ?? null,
        input.event.idempotencyKey ?? null,
        input.event.occurredAt ?? input.nowMs,
        input.event.sessionId ?? null,
        input.event.canonicalRecordingId ? this.resolveCanonicalRecordingId(input.event.canonicalRecordingId) : null,
        input.event.isBackupReplacement ? 1 : 0,
        input.event.playbackEndReason ?? null,
        input.event.selectionMode ?? null,
        sourceKey ?? null,
        radarKind ?? null,
      );
    return { accepted: Number(result.changes) > 0 };
  }

  getBlockedRecordingIds(accountDomain: string): Set<string> {
    const rows = this.db
      .prepare('SELECT recording_id FROM blocked_recordings WHERE account_domain = ?')
      .all(accountDomain) as Array<{ recording_id: string }>;
    return new Set(rows.map(r => r.recording_id));
  }

  /** 最近 cooldownDays 天内已在日榜曝光过的录音集合（默认 28 天冷却） */
  getRecentRecommendedRecordingIds(accountDomain: string, cutoffMs: number): Set<string> {
    const rows = this.db
      .prepare(`
        SELECT DISTINCT i.recording_id
        FROM daily35_items i
        JOIN daily35_issues d ON d.issue_id = i.issue_id
        WHERE d.account_domain = ? AND d.generated_at >= ?
        UNION
        SELECT i.recording_id FROM daily35_issue_revision_slots i
        JOIN daily35_issues d ON d.issue_id = i.issue_id
        WHERE d.account_domain = ? AND i.archived_at >= ?
        UNION
        SELECT recording_id FROM taste_events
        WHERE account_domain = ? AND occurred_at >= ? AND playback_origin = 'daily35'
          AND event_type = 'impression' AND exclude_from_learning = 0
      `)
      .all(accountDomain, cutoffMs, accountDomain, cutoffMs, accountDomain, cutoffMs) as Array<{ recording_id: string }>;
    return new Set(rows.map(r => r.recording_id));
  }

  /** 最近 14 天排除系统中断与录带/试音后的有效试听与回听统计 */
  getRecentLearningActivity(accountDomain: string, cutoffMs: number, nowMs = Date.now()): RecentActivityRecord[] {
    const rows = this.db
      .prepare(`
        SELECT e.recording_id, r.title, r.artists_json,
               SUM(CASE WHEN e.event_type = 'effective_listen' THEN 1 ELSE 0 END) AS listens,
               SUM(CASE WHEN e.event_type = 'replay' THEN 1 ELSE 0 END) AS replays,
               MAX(e.occurred_at) AS last_at
        FROM taste_events e
        JOIN recording_identities r ON r.recording_id = e.recording_id
        WHERE e.account_domain = ?
          AND e.exclude_from_learning = 0
          AND e.occurred_at BETWEEN ? AND ?
          AND COALESCE(e.selection_mode,'') != 'automatic'
          AND ((e.event_type = 'effective_listen' AND COALESCE(e.listened_ms,1)>0)
            OR (e.event_type = 'replay' AND e.listened_ms>0))
        GROUP BY e.recording_id
        ORDER BY (replays * 2 + listens) DESC, last_at DESC
        LIMIT 40
      `)
      .all(accountDomain, cutoffMs, nowMs) as Array<{
        recording_id: string;
        title: string;
        artists_json: string;
        listens: number;
        replays: number;
        last_at: number;
      }>;

    return rows.map(r => ({
      recordingId: r.recording_id,
      title: r.title,
      artists: safeJsonParse<string[]>(r.artists_json, ['未知艺人']),
      effectiveListens: r.listens,
      replays: r.replays,
      lastOccurredAt: r.last_at,
    }));
  }

  /** 带试听分母的语种偏好统计（忽略 exclude_from_learning=1 及 system_interrupt） */
  getLanguageFeedbackStats(accountDomain: string, nowMs = Date.now()): LanguageFeedbackStats[] {
    const rows = this.db
      .prepare(`
        SELECT r.language,
               COUNT(DISTINCT CASE WHEN e.event_type IN ('effective_listen', 'replay', 'heart') THEN e.recording_id END) AS listened,
               COUNT(DISTINCT CASE WHEN e.event_type = 'heart' THEN e.recording_id END) AS hearted,
               COUNT(DISTINCT CASE WHEN e.event_type = 'manual_skip' AND e.listened_ms < 15000 THEN e.recording_id END) AS skipped
        FROM taste_events e
        JOIN recording_identities r ON r.recording_id = e.recording_id
        WHERE e.account_domain = ? AND e.exclude_from_learning = 0 AND e.occurred_at <= ?
          AND (e.event_type NOT IN ('effective_listen','replay') OR
            (COALESCE(e.selection_mode,'') != 'automatic' AND
              (e.listened_ms > 0 OR (e.event_type='effective_listen' AND e.listened_ms IS NULL))))
        GROUP BY r.language
      `)
      .all(accountDomain,nowMs) as Array<{
        language: string;
        listened: number;
        hearted: number;
        skipped: number;
      }>;

    return rows.map(r => ({
      language: r.language as MousaRecordingLanguage,
      listened: r.listened,
      hearted: r.hearted,
      skipped: r.skipped,
    }));
  }

  /** 细粒度行为反馈统计（区分完整听完/回听 vs 前 15 秒秒切，按艺人/流派聚合，严格排除 exclude_from_learning=1） */
  getGranularFeedbackSignals(accountDomain: string, cutoffMs: number, nowMs = Date.now()): {
    artistFastSkips: Map<string, number>;
    genreFastSkips: Map<string, number>;
    genrePositiveListens: Map<string, number>;
    recordingFastSkips: Set<string>;
  } {
    const rows = this.db
      .prepare(`
        SELECT e.recording_id, r.primary_artist_key, r.genre_meta_json, e.event_type, e.listened_ms, e.selection_mode
        FROM taste_events e
        JOIN recording_identities r ON r.recording_id = e.recording_id
        WHERE e.account_domain = ?
          AND e.exclude_from_learning = 0
          AND e.occurred_at BETWEEN ? AND ?
          AND (e.event_type IN ('manual_skip','heart')
            OR (e.event_type = 'effective_listen' AND COALESCE(e.listened_ms,1)>0)
            OR (e.event_type = 'replay' AND e.listened_ms>0))
      `)
      .all(accountDomain, cutoffMs, nowMs) as Array<{
        selection_mode: string | null;
        recording_id: string;
        primary_artist_key: string;
        genre_meta_json: string | null;
        event_type: string;
        listened_ms: number | null;
      }>;

    const artistFastSkips = new Map<string, number>();
    const genreFastSkips = new Map<string, number>();
    const genrePositiveListens = new Map<string, number>();
    const recordingFastSkips = new Set<string>();

    for (const r of rows) {
      const genre = r.genre_meta_json
        ? safeJsonParse<{ primaryGenre?: string }>(r.genre_meta_json, {}).primaryGenre
        : undefined;
      // D35-11 修复：manual_skip 时长缺失（listened_ms === null）必须视为未知，绝不再按 0 秒秒切扣分！
      if (r.event_type === 'manual_skip' && r.listened_ms !== null && r.listened_ms < 15_000) {
        recordingFastSkips.add(r.recording_id);
        artistFastSkips.set(r.primary_artist_key, (artistFastSkips.get(r.primary_artist_key) ?? 0) + 1);
        if (genre) genreFastSkips.set(genre, (genreFastSkips.get(genre) ?? 0) + 1);
      } else if (r.event_type === 'effective_listen' || r.event_type === 'replay' || r.event_type === 'heart') {
        const w = r.event_type === 'heart' ? 1.5 : r.selection_mode === 'automatic' ? 0.3 : r.event_type === 'replay' ? 2 : 1;
        if (genre) genrePositiveListens.set(genre, (genrePositiveListens.get(genre) ?? 0) + w);
      }
    }

    return { artistFastSkips, genreFastSkips, genrePositiveListens, recordingFastSkips };
  }

  /** 一次有效播放只计一次。旧版在起播时发出的 replay 不能单独证明实际听过。 */
  getListeningMemory(accountDomain: string, nowMs: number, timeZone = 'Asia/Shanghai'): Map<string, ListeningMemory> {
    const rows = this.db.prepare(`
      SELECT recording_id, occurred_at, selection_mode, playback_origin, source_key, event_type, session_id
      FROM taste_events
      WHERE account_domain = ? AND exclude_from_learning = 0 AND occurred_at <= ?
        AND ((event_type = 'effective_listen' AND COALESCE(listened_ms,1)>0) OR (event_type = 'replay' AND listened_ms > 0))
      ORDER BY occurred_at DESC, rowid DESC
    `).iterate(accountDomain, nowMs);
    const result = new Map<string, ListeningMemory>();
    const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const dayMs = 86_400_000;
    const latest = new Map<string, { day?: string; directDay?: string; previous?: number; session?: string; type?: string }>();
    for (const row of rows) {
      const id = row.recording_id as string;
      const time = row.occurred_at as number;
      const age = (nowMs-time)/dayMs;
      const state = latest.get(id) ?? {};
      const session = row.session_id as string | null;
      if (state.previous !== undefined && state.type !== row.event_type && session &&
          session === state.session && state.previous-time < 90_000) continue;
      state.previous = time;
      state.type = row.event_type as string;
      if (session) state.session = session;
      else delete state.session;
      const date = calendar.format(time);
      let m = result.get(id);
      if (!m) {
        m = { lastHeardAt: time, count: 0, days: 0, directDays: 0, directMonth: 0, week: 0, month: 0, halfYear: 0,
          ...(typeof row.source_key === 'string' ? {latestSource: row.source_key} : {}) };
        result.set(id, m);
      }
      m.count++;
      if (date !== state.day) {
        state.day = date;
        m.days++;
        if (age < 7) m.week++;
        if (age < 30) m.month++;
        if (age < 180) m.halfYear++;
      }
      if (row.selection_mode === 'direct' && date !== state.directDay) {
        state.directDay = date;
        m.directDays++;
        if (age < 30) m.directMonth++;
      }
      latest.set(id, state);
    }
    return result;
  }

  getHeardRecordingsMap(accountDomain: string, nowMs = Date.now()): Map<string, { lastHeardAt: number; count: number }> {
    return this.getListeningMemory(accountDomain, nowMs);
  }

  /** 近月重温和探索分别评价；同首歌只用一次明确反馈，后台曝光和未播放不进入分母。 */
  getRadarResponse(accountDomain: string, nowMs: number): RadarResponse {
    const response: RadarResponse = { familiarAccepted:0, familiarSkipped:0, exploreAccepted:0, exploreSkipped:0 };
    const rows = this.db.prepare(`
      SELECT recording_id, radar_kind, event_type FROM taste_events
      WHERE account_domain = ? AND exclude_from_learning = 0 AND occurred_at BETWEEN ? AND ?
        AND radar_kind IN ('heart_return','rediscovery','repeat','explore')
        AND (event_type IN ('heart','dislike_recording')
          OR (event_type = 'manual_skip' AND listened_ms < 15000)
          OR (event_type IN ('effective_listen','replay') AND selection_mode = 'direct' AND listened_ms > 0))
      ORDER BY occurred_at DESC, rowid DESC
    `).iterate(accountDomain, nowMs-30*86_400_000, nowMs);
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.recording_id as string)) continue;
      seen.add(r.recording_id as string);
      const skipped = r.event_type === 'manual_skip' || r.event_type === 'dislike_recording';
      if (r.radar_kind === 'explore') {
        if (skipped) response.exploreSkipped++; else response.exploreAccepted++;
      } else if (skipped) response.familiarSkipped++; else response.familiarAccepted++;
    }
    return response;
  }

  /** 返回当前成员按时间排序的有意义听歌事件（严格按成员隔离，用于个人属性偏好与私人共同收听关系计算）。 */
  getPersonalBehaviorEvents(accountDomain: string, cutoffMs: number, limit = 2000, nowMs = Date.now()): Array<{
    recordingId: string;
    eventType: string;
    playbackOrigin: string;
    selectionMode?: 'direct' | 'automatic';
    listenedMs: number | null;
    occurredAt: number;
    sessionId: string | null;
  }> {
    const rows = this.db
      .prepare(`
        SELECT recording_id, event_type, playback_origin, selection_mode, listened_ms, occurred_at, session_id
        FROM taste_events
        WHERE account_domain = ?
          AND exclude_from_learning = 0
          AND occurred_at BETWEEN ? AND ?
          AND (event_type IN ('heart','manual_skip','play_start')
            OR (event_type='effective_listen' AND COALESCE(listened_ms,1)>0)
            OR (event_type='replay' AND listened_ms>0))
        ORDER BY occurred_at DESC, rowid DESC
        LIMIT ?
      `)
      .all(accountDomain, cutoffMs, nowMs, limit) as Array<{
        recording_id: string;
        event_type: string;
        playback_origin: string;
        selection_mode: 'direct' | 'automatic' | null;
        listened_ms: number | null;
        occurred_at: number;
        session_id: string | null;
      }>;
    rows.reverse();
    return rows.map(r => ({
      recordingId: r.recording_id,
      eventType: r.event_type,
      playbackOrigin: r.playback_origin,
      ...(r.selection_mode ? { selectionMode: r.selection_mode } : {}),
      listenedMs: r.listened_ms,
      occurredAt: r.occurred_at,
      sessionId: r.session_id,
    }));
  }

  getProfileSummary(
    accountDomain: string,
    indexVersion?: string,
    topGenres?: readonly { genre: string; weight: number }[],
    indexStats?: { trackCount: number; cueTrackCount: number } | null,
    nowMs = Date.now(),
  ): MousaTasteProfileSummary {
    const heartCounts = this.db
      .prepare(`
        SELECT entity_level, COUNT(DISTINCT recording_id) AS cnt
        FROM heart_ledger
        WHERE account_domain = ? AND state = 'active'
        GROUP BY entity_level
      `)
      .all(accountDomain) as Array<{ entity_level: string; cnt: number }>;

    const activeTrackHearts = heartCounts.find(r => r.entity_level === 'track')?.cnt ?? 0;
    const activeAlbumHearts = heartCounts.find(r => r.entity_level === 'album')?.cnt ?? 0;
    const blockedRecordings = (
      this.db
        .prepare('SELECT COUNT(*) AS cnt FROM blocked_recordings WHERE account_domain = ?')
        .get(accountDomain) as { cnt: number }
    ).cnt;
    const totalEffectiveListens = (
      this.db
        .prepare(`
          SELECT COUNT(*) AS cnt FROM taste_events
          WHERE account_domain = ? AND exclude_from_learning = 0 AND occurred_at <= ?
            AND ((event_type='effective_listen' AND COALESCE(listened_ms,1)>0)
              OR (event_type='replay' AND listened_ms>0))
        `)
        .get(accountDomain,nowMs) as { cnt: number }
    ).cnt;

    const langStats = this.getLanguageFeedbackStats(accountDomain, nowMs).map(s => ({
      language: s.language,
      listened: s.listened,
      hearted: s.hearted,
      heartRate: s.listened > 0 ? Number((s.hearted / s.listened).toFixed(4)) : 0,
    }));

    const artistRows = this.db
      .prepare(`
        SELECT r.artists_json, COUNT(DISTINCT h.recording_id) AS cnt
        FROM heart_ledger h
        JOIN recording_identities r ON r.recording_id = h.recording_id
        WHERE h.account_domain = ? AND h.state = 'active'
        GROUP BY r.primary_artist_key
        ORDER BY cnt DESC
        LIMIT 12
      `)
      .all(accountDomain) as Array<{ artists_json: string; cnt: number }>;

    const topArtists = artistRows.map(r => ({
      artist: safeJsonParse<string[]>(r.artists_json, ['未知艺人'])[0] ?? '未知艺人',
      weight: r.cnt,
    }));

    return {
      accountDomain,
      activeTrackHearts,
      activeAlbumHearts,
      blockedRecordings,
      totalEffectiveListens,
      languageStats: langStats,
      topArtists,
      ...(topGenres && topGenres.length > 0 ? { topGenres: [...topGenres] } : {}),
      ...(indexStats ? { indexedTrackCount: indexStats.trackCount, indexedCueTrackCount: indexStats.cueTrackCount } : {}),
      ...(indexVersion ? { indexVersion } : {}),
    };
  }

  getCloudTasteCache<T>(cacheKey: string, nowMs = Date.now()): T | undefined {
    try {
      const row = this.db
        .prepare('SELECT payload_json, expires_at FROM cloud_taste_cache WHERE cache_key = ?')
        .get(cacheKey) as { payload_json?: string; expires_at?: number } | undefined;
      if (!row || typeof row.payload_json !== 'string' || typeof row.expires_at !== 'number') return undefined;
      if (row.expires_at <= nowMs) return undefined;
      return JSON.parse(row.payload_json) as T;
    } catch {
      return undefined;
    }
  }

  setCloudTasteCache(cacheKey: string, payload: unknown, ttlMs: number, nowMs = Date.now()): void {
    try {
      const json = JSON.stringify(payload);
      if (json.length > 2 * 1024 * 1024) return;
      this.db
        .prepare(`
          INSERT INTO cloud_taste_cache (cache_key, payload_json, fetched_at, expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(cache_key) DO UPDATE SET
            payload_json = excluded.payload_json,
            fetched_at = excluded.fetched_at,
            expires_at = excluded.expires_at
        `)
        .run(cacheKey, json, nowMs, nowMs + Math.max(60_000, ttlMs));
    } catch {
      // non-fatal cache write
    }
  }

  pruneExpiredCloudTasteCache(nowMs = Date.now()): void {
    try {
      this.db.prepare('DELETE FROM cloud_taste_cache WHERE expires_at <= ?').run(nowMs);
    } catch {
      // ignore
    }
  }
}
