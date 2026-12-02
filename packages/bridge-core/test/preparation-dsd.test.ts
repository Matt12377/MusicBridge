import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isAudioConversionReceipt, isPreparationProposal } from '@music-bridge/contracts';
import type { FfmpegConverter } from '../src/recording/audio-converter.js';
import { createPreparationCoordinator } from '../src/recording/preparation-coordinator.js';
import { planPreparationZip } from '../src/recording/preparation-export-files.js';
import { bundledRecordingConverter } from './helpers/bundled-recording-converter.js';
import { preparationFixture } from './helpers/preparation-fixture.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function setup(t: test.TestContext, extension: 'dsf' | 'dff', converter?: FfmpegConverter) {
  const name = `synthetic-balanced-dsd64.${extension}`;
  const bytes = await readFile(new URL(`./fixtures/mbrs003/dsd/${name}`, import.meta.url));
  const f = await preparationFixture(t, { sourceFile: { name, bytes } });
  const freeze = await f.freeze();
  await f.versions.idle();
  assert.equal(f.versions.job(freeze.id).job?.state, 'completed');
  const coordinator = createPreparationCoordinator({
    store: f.repository.preparations, sourceStore: f.repository.sources, sources: f.sources, ...(converter ? { converter } : {}),
  });
  f.registerDependentCleanup(() => coordinator.close());
  const destination = path.join(f.directory, 'logic-output');
  await mkdir(destination);
  const target = await coordinator.authorize(randomUUID(), destination);
  const layout = f.versions.list(f.draft.draftId).layouts[0]!;
  const selection = { layoutVersionId: layout.id, destinationId: target.id };
  return { ...f, coordinator, destination, selection, bytes };
}

test('DSD64 Logic 缺录音转换器时于预览阻断，目标始终为空', async t => {
  const f = await setup(t, 'dsf');
  await assert.rejects(f.coordinator.preview(f.selection), /录音转换器/u);
  assert.deepEqual(await readdir(f.destination), []);
  assert.equal(f.coordinator.list(f.draft.draftId).jobs.length, 0);
});

for (const extension of ['dsf', 'dff'] as const) {
  test(`DSD64 ${extension} 通过随包录音转换器生成 Logic 24/96 工作副本，逐帧核对并保留原始谱系`, async t => {
    const converter = await bundledRecordingConverter(t);
    if (!converter) return;
    const f = await setup(t, extension, converter);
    const proposal = await f.coordinator.preview(f.selection);
    assert.ok(isPreparationProposal(proposal));
    assert.equal(proposal.dsdWorkingCopies, 3);
    assert.equal(proposal.bytes, f.bytes.length * 3);
    assert.deepEqual(await readdir(f.destination), []);
    const request = { ...f.selection, commandId: randomUUID(), proposalFingerprint: proposal.proposalFingerprint, userConfirmed: true as const };
    const job = await f.coordinator.start(request);
    await f.coordinator.idle();
    const completed = f.coordinator.job(job.id).job;
    assert.equal(completed?.state, 'completed', completed?.failure);
    assert.deepEqual(await f.coordinator.start(request), completed);
    assert.deepEqual(await readFile(f.file), f.bytes);
    const { absolutePath } = await f.coordinator.context(job.id);
    const manifest = JSON.parse(await readFile(path.join(absolutePath, 'Manifest.json'), 'utf8'));
    const lineage = JSON.parse(await readFile(path.join(absolutePath, 'SourceLineage.json'), 'utf8'));
    assert.equal(manifest.executionReady, false);
    let totalBytes = 0;
    for (const [index, trackId] of f.draft.trackIds.entries()) {
      const receipt = manifest.conversions[trackId];
      assert.ok(isAudioConversionReceipt(receipt));
      const entry = lineage[index];
      assert.equal(entry.trackId, trackId);
      assert.equal(entry.sourceBindingId, f.repository.sources.linked(f.draft.draftId, trackId)!.id);
      assert.equal(entry.sha256, sha(f.bytes));
      assert.equal(entry.technical.container, extension.toUpperCase());
      assert.deepEqual(entry.conversion, receipt);
      assert.deepEqual(receipt.plan.converter, converter.identity);
      assert.equal(receipt.plan.input.sha256, sha(f.bytes));
      assert.equal(receipt.decoded.sampleRate, 352800);
      assert.equal(receipt.decoded.frameCount, 4096);
      const wav = await readFile(path.join(absolutePath, entry.workingCopy));
      const fmt = wav.indexOf('fmt '), data = wav.indexOf('data');
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      assert.ok(fmt >= 12 && data > fmt);
      assert.equal(wav.readUInt16LE(fmt + 10), 2);
      assert.equal(wav.readUInt32LE(fmt + 12), 96000);
      assert.equal(wav.readUInt16LE(fmt + 22), 24);
      const pcmBytes = wav.readUInt32LE(data + 4);
      assert.equal(pcmBytes, receipt.audio.frameCount * 6);
      assert.ok(Math.abs(receipt.audio.frameCount - 32768 * 96000 / 2822400) <= 1);
      assert.equal(sha(wav.subarray(data + 8, data + 8 + pcmBytes)), receipt.audio.pcmSha256);
      assert.equal(sha(wav), receipt.audio.sha256);
      assert.notEqual(sha(wav), sha(f.bytes));
      if (index === 0) t.diagnostic(`${extension}，解码 ${receipt.decoded.frameCount} 帧，PCM ${receipt.audio.frameCount} 帧，PCM SHA-256 ${receipt.audio.pcmSha256}`);
      totalBytes += wav.length;
    }
    assert.equal(f.coordinator.list(f.draft.draftId).workspaces[0]?.bytes, totalBytes);
    const projection = f.repository.sourceProtection.snapshot();
    // 与直接复制的 Logic 目录相同，工作副本未保存物理签名时，源写入审计仍须保守处理。
    assert.deepEqual(projection.issues.filter(issue => issue !== 'PHYSICAL_HISTORY_UNKNOWN'), []);
    assert.ok(projection.references.some(ref => ref.kind === 'PREPARATION' && ref.sha256 === sha(f.bytes)));
    assert.ok(projection.references.some(ref => ref.kind === 'PREPARATION' && ref.sha256 === lineage[0].conversion.audio.sha256));
    const zip = await planPreparationZip(f.repository.preparations.job(job.id)!, new AbortController().signal);
    assert.ok(zip.entries.some(entry => entry.name === 'SourceLineage.json'));
  });
}
