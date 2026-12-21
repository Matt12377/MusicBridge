import type { MobileOneOriginalIneligibleReason, MobileOneResolutionState } from '@music-bridge/contracts';
import {
  classifyOneOriginalFormat,
  isOneSourceFileSignatureCompatibleWithRoot,
} from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import type { MobileOneCatalogTrackRecord } from './mobile-one-backend.js';

export type TrackMetadataEligibility =
  | { readonly eligible: true; readonly contentType: string }
  | { readonly eligible: false; readonly reason: MobileOneOriginalIneligibleReason };

function isAuthorizedLocal(track: MobileOneCatalogTrackRecord): boolean {
  if (track.source !== 'local') return false;
  if (track.rootAuthorized === true) return true;
  if (track.rootAuthorized === false) return false;
  // Legacy / synthetic catalog records that omit `rootAuthorized` rely on `available`.
  return track.available;
}

/**
 * Single source of truth for whether a catalog track is eligible for direct original delivery
 * based on its metadata, authorization, physical root signature, availability, and format classification.
 */
export function classifyTrackMetadataEligibility(track: MobileOneCatalogTrackRecord): TrackMetadataEligibility {
  if (track.source !== 'local') {
    return { eligible: false, reason: 'online_only' };
  }
  const classified = classifyOneOriginalFormat(track.audio, track.isCueSegment);
  if (!classified.eligible) {
    return { eligible: false, reason: classified.reason };
  }
  if (
    !track.available ||
    track.rootAuthorized === false ||
    !track.localTrackUuid ||
    !track.assetId ||
    !track.fileRevision ||
    !track.sourceRootPath ||
    !track.relativePath
  ) {
    return { eligible: false, reason: 'source_unavailable' };
  }
  if (!isOneSourceFileSignatureCompatibleWithRoot(track.sourceRootIdentity, track.expectedFileSignature)) {
    return { eligible: false, reason: 'source_unavailable' };
  }
  return { eligible: true, contentType: classified.contentType };
}

export function isTrackOriginalEligible(track: MobileOneCatalogTrackRecord): boolean {
  return classifyTrackMetadataEligibility(track).eligible;
}

export interface HeartEditionDecision {
  readonly resolutionState: MobileOneResolutionState;
  /** Deliverable local original when `resolutionState === 'resolved_original'`, otherwise `null`. */
  readonly selected: MobileOneCatalogTrackRecord | null;
  /**
   * Preserved exact local edition when a single authorized local edition is temporarily unavailable
   * (e.g. unconfirmed NAS remount) so existing `itemId` / receipts stay intact across recovery.
   */
  readonly preservedEdition: MobileOneCatalogTrackRecord | null;
  /**
   * Track metadata to display in `/home` or `/daily35` cards (preserves album/artwork preview even
   * when `resolutionState` is `source_unavailable`, `unsupported_format`, or `online_only`; always
   * `null` for `edition_selection_required` and `specified_version_unavailable`).
   */
  readonly displayTrack: MobileOneCatalogTrackRecord | null;
  readonly ambiguousCandidates: MobileOneCatalogTrackRecord[];
  readonly candidateFingerprint: string;
}

/**
 * Single source of truth shared by `/inbox`, `/inbox/send`, `/home`, and `/daily35` for resolving
 * a member's heart / recording edition selection.
 *
 * Invariants:
 * 1. Explicit user preference is NEVER silently substituted with another sibling edition.
 * 2. When no explicit preference exists, having `>= 2` authorized local editions for the same
 *    recording ALWAYS returns `edition_selection_required` — even when one sibling is temporarily
 *    unavailable (e.g. unconfirmed remount) or a not-yet-supported format (DSD / CUE segment).
 *    Each candidate carries its truthful `original.eligible` and `ineligibleReason`.
 *    (A single authorized local edition alongside a Netease online entry still resolves uniquely.)
 * 3. When zero eligible local originals exist, authorized local states (`source_unavailable` /
 *    `unsupported_format` including DSD/CUE) take precedence over `online_only` so a Netease entry
 *    for the same recording never masks a local original that is temporarily offline or unsupported.
 */
export function resolveHeartEditionDecision(
  candidates: readonly MobileOneCatalogTrackRecord[],
  explicitPref: { trackId: string; versionId: string; contentRevision: string } | null,
  heartSources?: readonly { sourceKind: string }[],
): HeartEditionDecision {
  const candidateFingerprint = [...candidates]
    .map((c) => `${c.trackId}|${c.versionId}|${c.contentRevision}|${c.fileRevision ?? ''}|${c.available ? 1 : 0}`)
    .sort()
    .join(';');

  const annotated = candidates.map((c) => ({ track: c, elig: classifyTrackMetadataEligibility(c) }));
  const eligibleLocals = annotated.filter((a) => a.track.source === 'local' && a.elig.eligible).map((a) => a.track);
  const authorizedLocals = annotated.filter((a) => isAuthorizedLocal(a.track)).map((a) => a.track);
  const formatEligibleAuthorizedLocals = annotated
    .filter(
      (a) =>
        a.track.source === 'local' &&
        a.track.rootAuthorized === true &&
        !a.track.isCueSegment &&
        classifyOneOriginalFormat(a.track.audio, false).eligible,
    )
    .map((a) => a.track);

  if (explicitPref) {
    const exact = annotated.find(
      (a) => a.track.trackId === explicitPref.trackId && a.track.versionId === explicitPref.versionId,
    );
    if (exact && exact.elig.eligible) {
      return {
        resolutionState: 'resolved_original',
        selected: exact.track,
        preservedEdition: exact.track,
        displayTrack: exact.track,
        ambiguousCandidates: [],
        candidateFingerprint,
      };
    }
    if (
      exact &&
      exact.track.source === 'local' &&
      exact.track.rootAuthorized === true &&
      !exact.elig.eligible &&
      exact.elig.reason === 'source_unavailable'
    ) {
      // 指定同版仍存在于已授权启用库中，仅因重挂未确认/来源暂缺不可取：保留同版身份与可恢复暂缺，绝不代换兄弟版！
      return {
        resolutionState: 'source_unavailable',
        selected: null,
        preservedEdition: exact.track,
        displayTrack: exact.track,
        ambiguousCandidates: [],
        candidateFingerprint,
      };
    }
    // 严禁按歌名或其它版本自动代换！
    return {
      resolutionState: 'specified_version_unavailable',
      selected: null,
      preservedEdition: null,
      displayTrack: null,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  // 多版选版保护：同录音存在 >= 2 份已授权本地候选时（含重挂暂缺、DSD、CUE 分轨或非标准格式），
  // 绝不把仅存的 1 份合格 FLAC/WAV 误判为唯一版，由用户显式选版并诚实呈现各版可交付状态。
  if (eligibleLocals.length >= 2 || (eligibleLocals.length === 1 && authorizedLocals.length >= 2)) {
    return {
      resolutionState: 'edition_selection_required',
      selected: null,
      preservedEdition: null,
      displayTrack: null,
      ambiguousCandidates: [...authorizedLocals],
      candidateFingerprint,
    };
  }

  if (eligibleLocals.length === 1) {
    const only = eligibleLocals[0]!;
    return {
      resolutionState: 'resolved_original',
      selected: only,
      preservedEdition: only,
      displayTrack: only,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  // eligibleLocals.length === 0：本地可恢复暂缺与本地暂不支持格式（DSD/CUE/压缩）优先于在线源，绝不被 netease 遮蔽！
  if (formatEligibleAuthorizedLocals.length > 0) {
    return {
      resolutionState: 'source_unavailable',
      selected: null,
      preservedEdition: formatEligibleAuthorizedLocals.length === 1 ? formatEligibleAuthorizedLocals[0]! : null,
      displayTrack: formatEligibleAuthorizedLocals[0]!,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  const formatIneligibleLocal = annotated.find(
    (a) =>
      a.track.source === 'local' &&
      a.track.rootAuthorized !== false &&
      a.track.available &&
      !a.elig.eligible &&
      (a.elig.reason === 'unsupported_format' ||
        a.elig.reason === 'cue_segment_not_yet_supported' ||
        a.elig.reason === 'dsd_raw_not_yet_supported'),
  );
  if (formatIneligibleLocal) {
    return {
      resolutionState: 'unsupported_format',
      selected: null,
      preservedEdition: null,
      displayTrack: formatIneligibleLocal.track,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  if (authorizedLocals.length > 0) {
    return {
      resolutionState: 'source_unavailable',
      selected: null,
      preservedEdition: null,
      displayTrack: authorizedLocals[0]!,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  const onlineCandidate = candidates.find((c) => c.source === 'netease') ?? null;
  if (onlineCandidate) {
    return {
      resolutionState: 'online_only',
      selected: null,
      preservedEdition: null,
      displayTrack: onlineCandidate,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  if (candidates.length === 0 && heartSources?.some((s) => s.sourceKind === 'netease')) {
    return {
      resolutionState: 'online_only',
      selected: null,
      preservedEdition: null,
      displayTrack: null,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  const anyLocal = candidates.find((c) => c.source === 'local') ?? null;
  return {
    resolutionState: 'source_unavailable',
    selected: null,
    preservedEdition: null,
    displayTrack: anyLocal,
    ambiguousCandidates: [],
    candidateFingerprint,
  };
}
