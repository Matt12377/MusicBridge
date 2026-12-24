export {
  detectActualAudioFormat,
  executeLosslessCueSplit,
  resolveCueSplitOutputSpec,
  sanitizeTrackFileName,
  type CueSplitAudioOutputSpec,
} from './cue-splitter.js';
export { parseAudioHeaderDuration, type ParsedAudioHeader } from './duration-scanner.js';
export { hasRepairableMojibake, repairMojibake, type MojibakeRepairResult } from './mojibake.js';
export {
  extractAlbumAndEdition,
  inferEditionAndClassification,
  inferMissingTrackMetadata,
  type ExtractedAlbumEdition,
  type InferredTrackMetadata,
} from './path-metadata-parser.js';
export {
  LibraryGovernanceService,
  type GovernanceNeteaseAlbumSearchPort,
  type LibraryGovernanceServiceOptions,
} from './service.js';
export {
  LibraryGovernanceStore,
  normalizeArtistAliasKey,
  type ArtworkOverrideRecord,
  type DurationCacheRecord,
  type GovernanceRecordingAliasRecord,
  type GovernanceSuppressionRecord,
  type PrimaryEditionRecord,
  type RecognitionKeyMappingRecord,
  type ReleaseEvidenceRecord,
  type ReleaseRecognitionRecord,
  type ReleaseRecognitionState,
  type TrackGovernanceOverlayRecord,
} from './store.js';
export {
  barcodesEquivalent,
  buildReleaseHardEvidence,
  computeCdDiscIds,
  decodeCueOrLogBytes,
  extractCueHardEvidence,
  extractFolderHardHints,
  extractRipLogHardEvidence,
  extractTrackExtendedTags,
  isValidGtinCheckDigit,
  normalizeBarcode,
  normalizeCatalogNumber,
  normalizeGtin14,
  normalizeIsrc,
  normalizeMediaType,
  normalizeReleaseCountry,
  normalizeUuid,
  probeDirectorySidecarDigestAsync,
  readDirectoryCueSheetsReadonlyAsync,
  readDirectoryCueSheetsReadonlySync,
  readDirectoryRipLogsReadonly,
  readDirectoryRipLogsReadonlyAsync,
  readDirectorySidecarDigestAsync,
  readDirectorySidecarDigestSync,
  recomputeCueDiscIdsWithTotalSeconds,
  type CdTocSpec,
  type ComputedDiscIds,
  type CueHardEvidence,
  type CueHardEvidenceTrack,
  type ReleaseEvidenceTrackInput,
  type ReleaseHardEvidence,
  type RipLogHardEvidence,
  type RipLogTocTrack,
  type TrackExtendedHardTags,
} from './release-evidence.js';
export {
  buildSuppressionKey,
  classifyOverlayRuleLayer,
  LAYER_PRIORITY,
  resolveGovernanceField,
  resolveGovernanceFields,
  type FieldCandidate,
  type FieldResolveContext,
  type GovernanceFieldLayer,
  type GovernanceResolvedFieldName,
  type ResolvedFieldResult,
} from './field-resolver.js';
export {
  detectClassicalComposer,
  detectClassicalProfile,
  detectCompilationProfile,
  extractClassicalWorkNumbers,
  type ClassicalProfile,
} from './classical-rules.js';
export {
  classifyFormatFamily,
  normalizeAlbumDir,
  organizeTracksIntoReleaseUnits,
  type OrganizerTrackInput,
  type ReleaseScriptProfile,
  type ReleaseUnitCandidate,
  type ReleaseUnitDisc,
  type ReleaseUnitKind,
} from './release-organizer.js';
export {
  buildFieldPatchesFromRecognition,
  normalizeCompareKey,
  recognizeReleaseUnit,
  stripEditionNoise,
  verifyReleaseCandidateStructure,
  type ExternalReleaseCandidate,
  type ExternalReleaseDisc,
  type ExternalReleaseTrack,
  type LookupCallDiagnostics,
  type RecognitionMatchMethod,
  type ReleaseEvidenceTier,
  type ReleaseRecognitionCandidateSummary,
  type ReleaseRecognitionOutcome,
  type ReleaseSourceHealthSnapshot,
  type ReleaseSourceKind,
  type ReleaseSourceLookupPort,
  type SourceHealthStatus,
  type StructuralVerificationResult,
  type TrackAlignmentDetail,
  type TrackFieldProposal,
  type UpstreamLookupStatus,
} from './release-matcher.js';
export {
  createExternalReleaseLookupPort,
  mapDiscogsReleaseToCandidate,
  mapMusicBrainzReleaseToCandidate,
  type GovernanceExternalSourceConfig,
} from './release-sources.js';
export { GovernanceOverlayProjector } from './overlay-projector.js';
export {
  extractEmbeddedCoverFromAudio,
  inspectImageHeaderBuffer,
  scanLocalCoverCandidates,
} from './local-cover-extractor.js';
export {
  generateStandardCueText,
  parseTolerantCueFile,
  parseTolerantCueText,
  type TolerantCueResult,
  type TolerantCueTrack,
} from './tolerant-cue-parser.js';
export {
  alignFolderTracksToAlbum,
  detectAudioSilenceValleys,
  snapTracklistToSilenceValleys,
  type SilenceScanResult,
  type SilenceValley,
} from './virtual-cue-matcher.js';
export {
  classifyTrackDualAxis,
  applyAlbumMajorityConsistency,
  lookupMusicBrainzAlbumGenre,
  type TrackGenreInput,
} from './genre-classifier.js';
export {
  computeSacdMasterAssetId,
  countSiblingDsfTracks,
  detectSacdExtractBinary,
  extractSacdIsoToDsf,
  probeSacdIsoFile,
  type SacdIsoProbeResult,
} from './sacd-iso-scanner.js';
