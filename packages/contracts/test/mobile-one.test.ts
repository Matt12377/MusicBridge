import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MOBILE_ONE_BATCH3_CONTRACT_VERSION,
  MOBILE_ONE_BATCH4_CONTRACT_VERSION,
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_ERROR_CODES,
  MOBILE_ONE_LIMITS,
  MOBILE_ONE_LOUDNESS_REFERENCE,
  isMobileOneArtworkBatchRequest,
  isMobileOneConflictResolveRequest,
  isMobileOneCoverDesignUpsertRequest,
  isMobileOneEditionQueryRequest,
  isMobileOneHeartEditionPreferenceRequest,
  isMobileOneHeartSetRequest,
  isMobileOneIdempotencyKey,
  isMobileOneInboxReceiptBatchRequest,
  isMobileOneInboxReceiptRequest,
  isMobileOneInboxRemoveRequest,
  isMobileOneInboxSendRequest,
  isMobileOneLoudnessBatchRequest,
  isMobileOneLyricsBatchRequest,
  isMobileOnePlaylistFollowRequest,
  isMobileOnePlaylistUnfollowRequest,
  isMobileOneQueueMutateRequest,
  isMobileOneRecordingDraftRequest,
  isMobileOneRecordingPlanPreviewRequest,
  isMobileOneRelayControlRequest,
  isMobileOneRelayTempUploadRequest,
  isMobileOneRelayTempUploadSessionCreateRequest,
  isMobileOneRelayVolumeAttempt,
  isMobileOneSavedPlaylistCreateRequest,
  isMobileOneSavedPlaylistUpdateRequest,
  isMobileOneSha256,
  isMobileOneTapeSessionUpsertRequest,
  isValidMobileOneTapeLengthMinutes,
} from '../src/mobile-one.js';
import {
  isMasterDraft,
  isMasterDraftSummary,
  isMasterDraftTapeIntent,
  isMasterDraftTrackSourceIdentity,
} from '../src/master-drafts.js';
import { validateIpcInternalRequest, validateIpcRequest } from '../src/validator.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(here, '../mobile/one-v1/fixtures/batch1-samples.json');
const batch2FixturePath = path.resolve(here, '../mobile/one-v1/fixtures/batch2-samples.json');
const batch3FixturePath = path.resolve(here, '../mobile/one-v1/fixtures/batch3-samples.json');
const batch4FixturePath = path.resolve(here, '../mobile/one-v1/fixtures/batch4-samples.json');
const c19FixturePath = path.resolve(here, '../mobile/one-v1/fixtures/c19-home-materials-samples.json');

test('Mousa One Batch 1 首轮脱敏样例满足所有闭集请求校验与原件不变量', () => {
  const samples = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, any>;
  assert.equal(samples.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(samples.redacted, true);

  assert.equal(isMobileOneEditionQueryRequest(samples.editions_chuguang_a_and_d.request.body), true);
  assert.equal(isMobileOneHeartSetRequest(samples.heart_set_explicit_a.request.body), true);
  assert.equal(isMobileOneIdempotencyKey(samples.heart_set_explicit_a.request.headers['Idempotency-Key']), true);
  assert.equal(isMobileOneLoudnessBatchRequest(samples.loudness_batch_with_cue_and_unmeasured.request.body), true);

  const [itemA, itemD] = samples.editions_chuguang_a_and_d.response.items;
  assert.equal(itemA.original.byteSize, 2_491_272);
  assert.equal(itemA.audio.totalFrames, 4_233_600);
  assert.equal(samples.original_meta_a.response.audio.totalFrames, 4_233_600, 'original_meta_a.audio.totalFrames 必须与 editions 一致');
  assert.equal(samples.inbox_page_heart_a_only.response.items[0].edition.audio.totalFrames, 4_233_600, 'inbox_page_heart_a_only.edition.audio.totalFrames 必须与 editions 一致');
  assert.equal(itemD.original.byteSize, 2_035_230);
  assert.equal(itemD.audio.totalFrames, 2_880_000);
  assert.equal(isMobileOneSha256(itemA.original.sha256), true);
  assert.equal(isMobileOneSha256(itemD.original.sha256), true);
  assert.notEqual(itemA.trackId, itemD.trackId);
  assert.notEqual(itemA.versionId, itemD.versionId);

  // 断点续传两段之和严格等于原件总字节长度
  const part1Len = Number(samples.original_range_resume_131072.part1.responseHeaders['Content-Length']);
  const part2Len = Number(samples.original_range_resume_131072.part2.responseHeaders['Content-Length']);
  assert.equal(part1Len, 131_072);
  assert.equal(part2Len, 2_360_200);
  assert.equal(part1Len + part2Len, itemA.original.byteSize);

  // 响度参考常数与 iOS / One 约定一致
  assert.deepEqual(samples.capabilities_bound_one.response.loudnessReference, MOBILE_ONE_LOUDNESS_REFERENCE);

  // 错误样例均属于闭集错误码
  const errorSet = new Set<string>(MOBILE_ONE_ERROR_CODES);
  for (const [code, entry] of Object.entries<any>(samples.errors)) {
    assert.ok(errorSet.has(code), `未知错误码 ${code}`);
    assert.equal(entry.body.code, code);
  }
});

test('Mousa One 请求校验器严格拒绝未知字段、非法 SHA-256、空批与越界输入', () => {
  assert.equal(isMobileOneSha256('BC871BA5BE339D3AD774C0C61846B41F9D9102EF6F1DD7165B999A8A70D1F58B'), false, '禁止大写十六进制');
  assert.equal(isMobileOneSha256('bc871ba5be339d3ad774c0c61846b41f9d9102ef6f1dd7165b999a8a70d1f58b'), true);

  assert.equal(isMobileOneEditionQueryRequest({}), false);
  assert.equal(isMobileOneEditionQueryRequest({ titleQuery: '初光', extra: 1 }), false);
  assert.equal(isMobileOneEditionQueryRequest({ trackIds: Array.from({ length: 101 }, (_, i) => `t-${i}`) }), false);

  assert.equal(isMobileOneHeartSetRequest({ liked: true }), false);
  assert.equal(isMobileOneHeartSetRequest({ recordingId: 'rec:1', liked: true, unknown: true }), false);
  assert.equal(isMobileOneHeartSetRequest({ recordingId: 'rec:1', liked: true, expectedHeartRevision: 'hr:absent' }), true);
  assert.equal(isMobileOneHeartSetRequest({ recordingId: 'rec:1', liked: false, clientTimestampMs: -1 }), false);

  assert.equal(isMobileOneHeartEditionPreferenceRequest({ recordingId: 'rec:1', trackId: null, expectedHeartRevision: 'hr:1234' }), true);
  assert.equal(isMobileOneHeartEditionPreferenceRequest({ recordingId: 'rec:1', trackId: 't-1', extra: 1 }), false);

  assert.equal(isMobileOneInboxSendRequest({ items: [] }), false);
  assert.equal(isMobileOneInboxSendRequest({ items: [{ trackId: 't-1', versionId: 'v-1', contentRevision: 'c-1' }] }), true);

  assert.equal(isMobileOneInboxRemoveRequest({ trackId: 't-1', versionId: 'v-1', reasonKind: 'heart' }), false, '不能用 remove 绕过红心取消');
  assert.equal(isMobileOneInboxRemoveRequest({ trackId: 't-1', versionId: 'v-1', reasonKind: 'manual_send' }), true);

  assert.equal(isMobileOneInboxReceiptRequest({
    itemId: 'oi:1', trackId: 't-1', versionId: 'v-1', contentRevision: 'c-1',
    state: 'verified_playable', receivedBytes: 2491272,
    verifiedSha256: 'bc871ba5be339d3ad774c0c61846b41f9d9102ef6f1dd7165b999a8a70d1f58b',
    verifiedTotalFrames: 4233600,
    verifiedSampleRateHz: 44100,
    verifiedBitsPerSample: 16,
    verifiedChannels: 2,
    devicePlayable: true,
  }), true);
  assert.equal(isMobileOneInboxReceiptRequest({
    itemId: 'oi:1', trackId: 't-1', versionId: 'v-1', contentRevision: 'c-1',
    state: 'transferred_unverified', receivedBytes: 2035230,
    verifiedSha256: '788e240aac39836b59d837c25158ce0e2b40e81c88d86424e3d937662d18bc3d',
    devicePlayable: false,
    errorCode: 'UNSUPPORTED_DEVICE_SPEC',
  }), true);
  assert.equal(isMobileOneInboxReceiptRequest({
    itemId: 'oi:1', trackId: 't-1', versionId: 'v-1', contentRevision: 'c-1',
    state: 'verified_playable', verifiedTotalFrames: 0,
  }), false);
  assert.equal(isMobileOneInboxReceiptRequest({
    itemId: 'oi:1', trackId: 't-1', versionId: 'v-1', contentRevision: 'c-1',
    state: 'unknown_state',
  }), false);
});

test('Mousa One Batch 2 脱敏样例与校验器覆盖增量目录、歌单跟进、冲突复核与超 5,000 共享队列', () => {
  const b2 = JSON.parse(readFileSync(batch2FixturePath, 'utf8')) as Record<string, any>;
  assert.equal(b2.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(b2.redacted, true);

  assert.equal(isMobileOnePlaylistFollowRequest(b2.playlist_follow_partial_isolation.request.body), true);
  assert.equal(isMobileOnePlaylistUnfollowRequest(b2.playlist_unfollow.request.body), true);
  assert.equal(isMobileOneQueueMutateRequest(b2.queue_mutate_6000_chunk_and_shuffle_round.request.body), true);
  assert.equal(isMobileOneConflictResolveRequest(b2.conflict_resolve.request.body), true);
  assert.equal(b2.queue_mutate_6000_chunk_and_shuffle_round.response.head.totalEntries, 6000);

  const errorSet = new Set<string>(MOBILE_ONE_ERROR_CODES);
  for (const [code, entry] of Object.entries<any>(b2.errors)) {
    assert.ok(errorSet.has(code), `未知 Batch 2 错误码 ${code}`);
    assert.equal(entry.body.code, code);
  }

  assert.equal(isMobileOnePlaylistFollowRequest({ playlistId: 'p1', playlistTitle: '', source: 'local', items: [] }), false);
  assert.equal(isMobileOnePlaylistFollowRequest({ playlistId: 'p1', playlistTitle: '歌单', source: 'invalid', items: [] }), false);
  assert.equal(isMobileOneQueueMutateRequest({ action: 'unknown' }), false);
  assert.equal(isMobileOneQueueMutateRequest({ action: 'set_modes', shuffleMode: 'round', extra: 1 }), false);
  assert.equal(isMobileOneConflictResolveRequest({ conflictId: 'cf:1', resolution: 'invalid' }), false);
});

test('Mousa One Batch 3 (one-v1.3.0) 与 Batch 4 (one-v1.4.0) 脱敏样例、禁音量与闭集校验器', () => {
  const b3 = JSON.parse(readFileSync(batch3FixturePath, 'utf8')) as Record<string, any>;
  const b4 = JSON.parse(readFileSync(batch4FixturePath, 'utf8')) as Record<string, any>;
  assert.equal(b3.contractVersion, MOBILE_ONE_BATCH3_CONTRACT_VERSION);
  assert.equal(b4.contractVersion, MOBILE_ONE_BATCH4_CONTRACT_VERSION);
  assert.equal(b3.redacted, true);
  assert.equal(b4.redacted, true);

  // Batch 3 validators & LS28 forbidden volume detection
  assert.equal(b3.relay_state_n200_playing.response.volumeControl, false);
  assert.equal(b3.relay_state_n200_playing.response.volumePolicy, 'ls28_manual_only');
  assert.equal(isMobileOneRelayControlRequest(b3.relay_control_takeover_keeps_n200_and_saves_bookmark.request.body), true);
  assert.equal(isMobileOneRelayControlRequest(b3.relay_control_return_to_headphones_captures_position.request.body), true);
  assert.equal(isMobileOneRelayTempUploadRequest(b3.relay_temp_upload_one_exclusive.request.body), true);
  assert.equal(isMobileOneTapeSessionUpsertRequest(b3.tape_session_upsert.request.body), true);

  assert.equal(isMobileOneRelayVolumeAttempt({ action: 'volume_up' }), true);
  assert.equal(isMobileOneRelayVolumeAttempt({ action: 'set_volume', volume: 50 }), true);
  assert.equal(isMobileOneRelayVolumeAttempt({ action: 'play', volumeDb: -6 }), true);
  assert.equal(isMobileOneRelayControlRequest({ action: 'volume_up' }), false);
  assert.equal(isMobileOneRelayControlRequest({ action: 'play', extraField: true }), false);

  // Batch 4 validators
  assert.equal(isMobileOneCoverDesignUpsertRequest(b4.cover_design_upsert.request.body), true);
  assert.equal(isMobileOneRecordingDraftRequest(b4.recording_draft_december_night_c60.request.body), true);
  assert.equal(isMobileOneRecordingDraftRequest(b4.recording_draft_overflow_20_12_20_c60.request.body), true);
  assert.equal(isMobileOneCoverDesignUpsertRequest({ targetKind: 'tape_session', targetId: 't', strategy: 'auto', primaryTitle: 'A', spineText: 'B', paletteHex: ['not-hex'] }), false);
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'submit_for_recording', title: 'X', format: 'cassette', tapeLengthMinutes: 77, tracks: [] }), false);

  const errorSet = new Set<string>(MOBILE_ONE_ERROR_CODES);
  for (const [code, entry] of [...Object.entries<any>(b3.errors), ...Object.entries<any>(b4.errors)]) {
    assert.ok(errorSet.has(code), `未知错误码 ${code}`);
    assert.equal(entry.body.code, code);
  }

  // C7 批量回执闭集校验与上限不变量
  assert.equal(MOBILE_ONE_LIMITS.maxReceiptBatchSize, 100);
  const validReceipt = {
    itemId: 'oi:1',
    trackId: 't-1',
    versionId: 'v-1',
    contentRevision: 'c-1',
    state: 'verified_playable',
    receivedBytes: 1234,
    verifiedSha256: 'bc871ba5be339d3ad774c0c61846b41f9d9102ef6f1dd7165b999a8a70d1f58b',
    devicePlayable: true,
  };
  assert.equal(isMobileOneInboxReceiptBatchRequest({ items: [validReceipt] }), true);
  assert.equal(isMobileOneInboxReceiptBatchRequest({ items: [] }), false);
  assert.equal(isMobileOneInboxReceiptBatchRequest({ items: [validReceipt], extra: true }), false);
  assert.equal(isMobileOneInboxReceiptBatchRequest({ items: Array.from({ length: 101 }, () => validReceipt) }), false);

  // C9 歌单曲位分页上限、游标失效错误码与可选 sourceRevision 校验
  assert.equal(MOBILE_ONE_LIMITS.maxPlaylistFollowItemsPageSize, 100);
  assert.ok(errorSet.has('PLAYLIST_CURSOR_EXPIRED'));
  assert.equal(
    isMobileOnePlaylistFollowRequest({
      playlistId: 'pl-weekend',
      playlistTitle: '周末听歌',
      source: 'personal',
      sourceRevision: 'rev:2',
      items: [{ trackId: 'local:t1' }],
    }),
    true,
  );
  assert.equal(
    isMobileOnePlaylistFollowRequest({
      playlistId: 'pl-weekend',
      playlistTitle: '周末听歌',
      source: 'personal',
      sourceRevision: null,
      items: [],
    }),
    true,
  );
  assert.equal(
    isMobileOnePlaylistFollowRequest({
      playlistId: 'pl-weekend',
      playlistTitle: '周末听歌',
      source: 'personal',
      sourceRevision: 123,
      items: [],
    }),
    false,
  );

  // C10 队列暂存错误码、TTL 上限与显式清空 / 总数校验字段
  assert.ok(errorSet.has('QUEUE_STAGING_INVALID'));
  assert.equal(MOBILE_ONE_LIMITS.queueStagingTtlMs, 15 * 60 * 1000);
  assert.equal(isMobileOneQueueMutateRequest({ action: 'replace_all', confirmClear: true }), true);
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: 'qs:1',
      expectedTotalEntries: 5003,
      confirmClear: false,
    }),
    true,
  );
  assert.equal(isMobileOneQueueMutateRequest({ action: 'replace_all', confirmClear: 'yes' }), false);
  assert.equal(isMobileOneQueueMutateRequest({ action: 'replace_all', expectedTotalEntries: -1 }), false);
  assert.equal(
    isMobileOneQueueMutateRequest({ action: 'replace_all', expectedTotalEntries: MOBILE_ONE_LIMITS.maxQueueEntries + 1 }),
    false,
  );

  // C11 冲突结案：select_edition 必须携带 selectedTrackId，非 select_edition 禁止携带 selected* 字段，并包含 CONFLICT_ALREADY_RESOLVED
  assert.ok(errorSet.has('CONFLICT_ALREADY_RESOLVED'));
  assert.equal(isMobileOneConflictResolveRequest({ conflictId: 'cf:1', resolution: 'select_edition' }), false);
  assert.equal(
    isMobileOneConflictResolveRequest({
      conflictId: 'cf:1',
      resolution: 'select_edition',
      selectedTrackId: 'local:a',
      selectedVersionId: 'ver:a',
      selectedContentRevision: 'rev:a',
    }),
    true,
  );
  assert.equal(
    isMobileOneConflictResolveRequest({
      conflictId: 'cf:1',
      resolution: 'keep_server',
      selectedTrackId: 'local:a',
    }),
    false,
  );

  // C13 全库固定随机队列上限（250,000）与单片/单窗有界保护
  assert.equal(MOBILE_ONE_LIMITS.maxQueueEntries, 250_000);
  assert.equal(MOBILE_ONE_LIMITS.maxQueueMutateBatch, 1_000);
  assert.equal(MOBILE_ONE_LIMITS.maxQueueWindowLimit, 200);
  assert.equal(MOBILE_ONE_LIMITS.maxQueuePageBytes, 512 * 1024);
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: 'qs:full-lib',
      expectedTotalEntries: 149_750,
      confirmClear: false,
    }),
    true,
  );
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: 'qs:max-cap',
      expectedTotalEntries: 250_000,
      confirmClear: false,
    }),
    true,
  );
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: 'qs:over-cap',
      expectedTotalEntries: 250_001,
      confirmClear: false,
    }),
    false,
  );
  const sampleQueueEntry = {
    entryId: 'qe-1',
    source: 'local',
    trackId: 'mt:1',
    versionId: 'lv:1',
    contentRevision: 'lc:1',
    title: '初光',
    artist: 'Mousa One',
  };
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'replace_all',
      replaceStage: 'start',
      entries: Array.from({ length: 1_001 }, () => sampleQueueEntry),
    }),
    false,
  );

  // C14 顺序修订、流式分片临时上传能力上限与内部 playback.playTempRelay 隔离校验
  assert.equal(MOBILE_ONE_LIMITS.maxRelayTempUploadBytes, 4 * 1024 * 1024);
  assert.equal(MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes, 256 * 1024 * 1024);
  assert.equal(MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes, 1 * 1024 * 1024);
  assert.ok(errorSet.has('RELAY_UPLOAD_SESSION_INVALID'));
  assert.ok(errorSet.has('RELAY_UPLOAD_OFFSET_MISMATCH'));
  assert.ok(errorSet.has('RELAY_UPLOAD_INCOMPLETE'));
  assert.equal(
    isMobileOneRelayTempUploadSessionCreateRequest({
      title: '初光（24/96 母带）',
      artists: ['Mousa One'],
      album: '本机独占',
      container: 'flac',
      durationMs: 240_000,
      sha256: 'bc871ba5be339d3ad774c0c61846b41f9d9102ef6f1dd7165b999a8a70d1f58b',
      byteSize: 85 * 1024 * 1024,
    }),
    true,
  );
  assert.equal(
    isMobileOneRelayTempUploadSessionCreateRequest({
      title: '超限母带',
      artists: ['Mousa One'],
      container: 'wav',
      durationMs: 600_000,
      sha256: 'bc871ba5be339d3ad774c0c61846b41f9d9102ef6f1dd7165b999a8a70d1f58b',
      byteSize: MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes + 1,
    }),
    false,
  );
  assert.equal(
    isMobileOneRelayControlRequest({
      action: 'handoff_to_home',
      followSharedQueue: true,
      queueEntryId: 'qe-1',
      target: { trackId: 'local:1' },
    }),
    true,
  );
  assert.equal(
    isMobileOneRelayControlRequest({
      action: 'takeover_remote',
      followSharedQueue: true,
    }),
    false,
  );
  const tempRelayReq = {
    version: 1,
    id: 'req-c14-1',
    command: 'playback.playTempRelay',
    payload: {
      mediaUrl: `http://127.0.0.1:45678/one-temp/${'a'.repeat(48)}`,
      uploadId: 'tu:1',
      title: '独占母带',
      artists: ['Mousa One'],
      album: '',
      formatHint: 'flac',
      durationMs: 96_000,
      positionMs: 0,
    },
  };
  assert.equal(validateIpcRequest(tempRelayReq).ok, false, '公开 IPC 禁止调用 playback.playTempRelay');
  assert.equal(validateIpcInternalRequest(tempRelayReq).ok, true, '内部可信通道允许合法 127.0.0.1/one-temp URL');
  assert.equal(
    validateIpcInternalRequest({
      ...tempRelayReq,
      payload: { ...tempRelayReq.payload, mediaUrl: 'http://192.168.1.9:8080/evil.flac' },
    }).ok,
    false,
    '内部通道亦禁止非 127.0.0.1 /one-temp SSRF URL',
  );

  // C15 严格接力控制前置条件、错误码与共享队列 expectedEntriesRevision 校验
  assert.ok(errorSet.has('RELAY_CONTROL_OWNED_BY_OTHER'));
  assert.ok(errorSet.has('RELAY_PICKUP_UNVERIFIED'));
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'set_cursor',
      expectedEntriesRevision: 'qe:3:abcdef0123456789',
      currentEntryId: 'qe-1',
      positionMs: 12_300,
    }),
    true,
  );
  assert.equal(
    isMobileOneQueueMutateRequest({
      action: 'set_cursor',
      expectedEntriesRevision: '',
      currentEntryId: 'qe-1',
      positionMs: 12_300,
    }),
    false,
  );
  assert.equal(
    isMobileOneRelayControlRequest({
      action: 'return_to_headphones',
      strictControl: true,
      expectedControlRevision: 'rc:2:123456789abc',
      expectedRelayInstanceId: 'ri:inst-1',
      expectedOutputTargetId: 'upnp-udn:uuid:n200-1',
      expectedZoneId: 'mousa-upnp:n200-1',
      expectedTrackId: 'mt:ds:tr1:g1',
      expectedVersionId: 'lv:v1',
      expectedContentRevision: 'lc:r1',
      expectedTempUploadId: null,
      expectedQueueEntryId: 'occ-1',
      expectedQueueRevision: 'q:1:abc',
      expectedEntriesRevision: 'qe:1:def',
      expectedTrackGeneration: 'tg:1:aaaa1111',
    }),
    true,
  );
  assert.equal(
    isMobileOneRelayControlRequest({
      action: 'return_to_headphones',
      strictControl: 'yes',
    }),
    false,
  );
  assert.equal(
    isMobileOneRelayVolumeAttempt({
      action: 'pause',
      strictControl: true,
      volumeDb: -10,
    }),
    true,
  );

  // C17 多带长（1..360 整数与空值自动建议）、收藏偏好、试排、保存个人歌单与新错误码校验
  assert.equal(MOBILE_ONE_LIMITS.minTapeLengthMinutes, 1);
  assert.equal(MOBILE_ONE_LIMITS.maxTapeLengthMinutes, 360);
  assert.deepEqual([...MOBILE_ONE_LIMITS.commonTapeLengths], [46, 54, 60, 74, 90, 100, 120]);
  for (const validLen of [1, 19, 45, 46, 54, 60, 74, 75, 90, 100, 120, 360]) {
    assert.equal(isValidMobileOneTapeLengthMinutes(validLen), true, `valid length ${validLen}`);
  }
  for (const badLen of [0, -1, 361, 60.5, Number.NaN, '60', null, undefined]) {
    assert.equal(isValidMobileOneTapeLengthMinutes(badLen), false, `invalid length ${String(badLen)}`);
  }
  const sampleDraftTrack = { trackId: 'local:t1', versionId: 'lv:1', contentRevision: 'lc:1', title: '初光', durationMs: 96_000 };
  // C54 / C74 / C75 / 极值 C1 / C360 / 空值自动建议均合法
  for (const len of [1, 46, 54, 60, 74, 75, 90, 120, 360, null, undefined]) {
    assert.equal(
      isMobileOneRecordingDraftRequest({
        mode: 'save_draft',
        title: '多带长测试',
        format: 'cassette',
        ...(len !== undefined ? { tapeLengthMinutes: len } : {}),
        tracks: [sampleDraftTrack],
      }),
      true,
    );
  }
  // 非法数值、显式模式缺带长、显式分面缺分界均拒绝
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'save_draft', title: 'X', format: 'cassette', tapeLengthMinutes: 0, tracks: [sampleDraftTrack] }), false);
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'save_draft', title: 'X', format: 'cassette', tapeLengthMinutes: 361, tracks: [sampleDraftTrack] }), false);
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'save_draft', title: 'X', format: 'cassette', tapeLengthMinutes: 74.5, tracks: [sampleDraftTrack] }), false);
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'save_draft', title: 'X', format: 'cassette', lengthSelectionMode: 'explicit', tapeLengthMinutes: null, tracks: [sampleDraftTrack] }), false);
  assert.equal(isMobileOneRecordingDraftRequest({ mode: 'save_draft', title: 'X', format: 'cassette', tapeLengthMinutes: 74, splitMode: 'explicit', tracks: [sampleDraftTrack] }), false);
  // 试排与收藏偏好合法
  assert.equal(
    isMobileOneRecordingPlanPreviewRequest({
      format: 'cassette',
      tapeLengthMinutes: null,
      lengthSelectionMode: 'auto_suggest',
      preferredCollection: { modelId: 'm1', skuId: 's1', packaging: 'opened', lengthMinutes: 74 },
      tracks: [sampleDraftTrack],
    }),
    true,
  );
  // 磁带历史支持到 360
  assert.equal(
    isMobileOneTapeSessionUpsertRequest({
      kind: 'mixtape',
      title: '超长带历史',
      listenedAtMs: 1_800_000_000_000,
      tapeLengthMinutes: 360,
      tracks: [{ position: 1, trackId: 't1', versionId: 'v1', contentRevision: 'c1', title: 'A', artists: ['X'], album: 'Y', durationMs: 96_000 }],
    }),
    true,
  );
  assert.equal(
    isMobileOneTapeSessionUpsertRequest({
      kind: 'mixtape',
      title: '越界历史',
      listenedAtMs: 1_800_000_000_000,
      tapeLengthMinutes: 361,
      tracks: [{ position: 1, trackId: 't1', versionId: 'v1', contentRevision: 'c1', title: 'A', artists: ['X'], album: 'Y', durationMs: 96_000 }],
    }),
    false,
  );
  // 显式保存个人歌单请求校验
  assert.equal(
    isMobileOneSavedPlaylistCreateRequest({
      title: '我的精选盒带',
      sourceTapeSessionId: 'ts:1',
      tapeLengthMinutes: 74,
      tracks: [{ trackId: 't1', versionId: 'v1', contentRevision: 'c1', title: '初光', artists: ['A'], album: 'B', durationMs: 96_000 }],
    }),
    true,
  );
  assert.equal(
    isMobileOneSavedPlaylistUpdateRequest({
      expectedPlaylistRevision: 'sp:1:abc',
      title: '编辑后的精选盒带',
    }),
    true,
  );
  assert.ok(errorSet.has('PHYSICAL_SHELF_CURSOR_EXPIRED'));
  assert.ok(errorSet.has('COLLECTION_CURSOR_EXPIRED'));
  assert.ok(errorSet.has('PLAYLIST_REVISION_CONFLICT'));
  assert.ok(errorSet.has('PLAYLIST_TRACK_LIMIT_EXCEEDED'));
  assert.ok(errorSet.has('JCARD_ASSET_UNAVAILABLE'));

  // C18 MasterDraft 扩展字段与兼容校验（local/netease + sourceIdentity + tapeIntent）
  const sampleTapeIntent = {
    format: 'cassette',
    requestedTapeLengthMinutes: null,
    effectiveTapeLengthMinutes: 74,
    recommendedTapeLengthMinutes: 74,
    lengthSelectionMode: 'auto_suggest',
    splitMode: 'explicit',
    splitAfter: 1,
    defaultGapMs: 2000,
    leadInMs: 0,
    tailMs: 0,
    preferredCollection: { modelId: 'm-1', skuId: 's-1', packaging: 'opened', lengthMinutes: 74 },
    recommendedModel: {
      modelId: 'm-1',
      skuId: 's-1',
      brand: 'TDK',
      name: 'SA-X 74',
      packaging: 'opened',
      lengthMinutes: 74,
    },
    estimatedBasis: 'tape_plan_estimate',
    sourceVerificationRequired: true,
    origin: 'mac_standalone',
    sourceDraftId: 'dr_mac_test1',
  };
  assert.equal(isMasterDraftTapeIntent(sampleTapeIntent), true);
  assert.equal(isMasterDraftTapeIntent({ ...sampleTapeIntent, effectiveTapeLengthMinutes: 361 }), false);
  assert.equal(isMasterDraftTapeIntent({ ...sampleTapeIntent, sourceVerificationRequired: false }), false);
  assert.equal(isMasterDraftTapeIntent({ ...sampleTapeIntent, extraKey: 1 }), false);
  const sampleSourceId = {
    trackId: 'local:t1',
    versionId: 'v1',
    contentRevision: 'rev1',
    sourceStatus: 'verified_local',
  };
  assert.equal(isMasterDraftTrackSourceIdentity(sampleSourceId), true);
  assert.equal(isMasterDraftTrackSourceIdentity({ ...sampleSourceId, sourceStatus: 'bogus' }), false);
  assert.equal(
    isMasterDraft({
      id: '11111111-1111-4111-8111-111111111111',
      title: 'C74 精选',
      programType: 'compilation',
      revision: 1,
      status: 'draft',
      sourceLockEligible: false,
      trackCount: 2,
      estimatedDurationMs: 3_122_000,
      tapeIntent: sampleTapeIntent,
      tracks: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          source: 'local',
          metadata: { title: '初光', durationMs: 1_200_000 },
          sourceIdentity: sampleSourceId,
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          source: 'netease',
          metadata: { title: '在线曲', durationMs: 720_000 },
          sourceIdentity: { ...sampleSourceId, trackId: 'netease:2', sourceStatus: 'online_only' },
        },
      ],
    }),
    true,
  );
  // 旧版 Roon 草稿（无 tapeIntent / sourceIdentity）保持 100% 兼容
  assert.equal(
    isMasterDraftSummary({
      id: '44444444-4444-4444-8444-444444444444',
      title: 'Legacy Roon',
      programType: 'compilation',
      revision: 1,
      status: 'draft',
      sourceLockEligible: false,
      trackCount: 1,
      estimatedDurationMs: 240_000,
    }),
    true,
  );

  // C19 首页、按版小封面批量、按版歌词批量与错误码闭集校验
  const c19 = JSON.parse(readFileSync(c19FixturePath, 'utf8'));
  assert.equal(c19.contractVersion, 'one-v1.2.0');
  assert.ok(errorSet.has('ALBUM_NOT_FOUND'));
  assert.ok(errorSet.has('ARTWORK_NOT_FOUND'));
  assert.ok(errorSet.has('ARTWORK_UNAUTHORIZED'));
  assert.equal(isMobileOneArtworkBatchRequest(c19.artwork_batch.request.body), true);
  assert.equal(isMobileOneArtworkBatchRequest({}), false);
  assert.equal(isMobileOneArtworkBatchRequest({ albumIds: [], tracks: [] }), false);
  assert.equal(isMobileOneArtworkBatchRequest({ albumIds: ['a'], extra: true }), false);
  assert.equal(
    isMobileOneArtworkBatchRequest({ albumIds: Array.from({ length: 101 }, (_, i) => `alb:${i}`) }),
    false,
  );
  assert.equal(isMobileOneLyricsBatchRequest(c19.lyrics_batch.request.body), true);
  assert.equal(isMobileOneLyricsBatchRequest({ tracks: [] }), false);
  assert.equal(isMobileOneLyricsBatchRequest({ tracks: [{ trackId: 't1', extra: 1 }] }), false);
  assert.equal(
    isMobileOneLyricsBatchRequest({ tracks: Array.from({ length: 101 }, (_, i) => ({ trackId: `t:${i}` })) }),
    false,
  );
});
