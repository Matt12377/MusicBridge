import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { RECORDING_PCM_24_96_STEREO, isExecutionHistory } from '@music-bridge/contracts';
import { bundledRecordingConverter } from './helpers/bundled-recording-converter.js';
import { executionFixture } from './helpers/execution-fixture.js';
import { recordingProfileContent } from './helpers/recording-profile-fixture.js';

for (const container of ['dsf', 'dff'] as const) test(`固定录音转换器将 ${container} 经冻结母版发布为双面 Direct 24/96，并保留源和实际帧谱系`, async t => {
  const converter = await bundledRecordingConverter(t);
  if (!converter) return;
  const name = `synthetic-balanced-dsd64.${container}`;
  const bytes = await readFile(new URL('./fixtures/mbrs003/dsd/' + name, import.meta.url));
  const f = await executionFixture(t, { sourceFile: { name, bytes }, converter });
  await assert.rejects(f.preview(), /转换/u);
  const content = recordingProfileContent();
  const profile = f.repository.recordingProfiles.save({ commandId: randomUUID(), userConfirmed: true,
    content: { ...content, executionFormat: { ...content.executionFormat, ...RECORDING_PCM_24_96_STEREO } } });
  const session = f.repository.recordingProfiles.saveSession({ commandId: randomUUID(), draftId: f.draft.draftId,
    expectedRevision: f.session.revision, profileVersionId: profile.id, overrides: {}, userConfirmed: true });
  const selection = { ...f.selection, mode: 'direct-converted' as const, sessionRevision: session.revision };
  const proposal = await f.execution.preview({ ...selection, readId: randomUUID() });
  assert.deepEqual(await readdir(f.target), []);
  const request = { ...selection, commandId: randomUUID(), proposalFingerprint: proposal.proposalFingerprint, userConfirmed: true as const };
  const job = await f.execution.start(request); await f.execution.idle();
  const history = f.execution.list(f.draft.draftId);
  assert.equal(history.jobs[0]?.state, 'completed', JSON.stringify(history.jobs));
  assert.ok(isExecutionHistory(history));
  const asset = history.assets[0]!;
  assert.equal(asset.audio.length, 2);
  const conversions = asset.audio.flatMap(side => 'segments' in side ? side.segments.flatMap(s => s.conversion ? [s.conversion] : []) : []);
  assert.equal(conversions.length, 3);
  for (const conversion of conversions) {
    assert.equal(conversion.plan.input.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(conversion.plan.input.technical.sampleRate, 2_822_400);
    assert.equal(conversion.plan.input.technical.sampleFrames, 32_768);
    assert.deepEqual(conversion.decoded, { codec: container === 'dsf' ? 'dsd_lsbf_planar' : 'dsd_msbf',
      sampleRate: 352_800, channelCount: 2, sampleFormat: 'fltp', frameCount: 4096, wholeInputConsumed: true });
    assert.equal(conversion.plan.format.sampleRate, 96000);
    assert.equal(conversion.plan.format.outputSampleFormat, 'pcm-s24le');
    assert.ok(Math.abs(conversion.audio.frameCount - 32768 * 96000 / 2822400) <= 1);
    assert.ok(conversion.plan.processing.parameters.some(p => p.name === 'dsd-decimation' && p.value === 8));
  }
  assert.equal((await f.execution.verify({ assetId: job.id, readId: randomUUID() })).state, 'verified');
  assert.deepEqual(await readFile(f.file), bytes);
});
