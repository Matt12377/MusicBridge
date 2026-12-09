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
  type PrimaryEditionRecord,
  type TrackGovernanceOverlayRecord,
} from './store.js';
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
