import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveMousaAiHubPilotConfig } from '../src/main/local-library-workbench/providers/ai-hub-pilot.js';
import { createLocalNameTransport } from '../src/main/local-library-workbench/providers/name-transport.js';
import { readEmbeddedLyricsCandidatesFromFileSync } from '../src/main/mobile-one-media-materials.js';

function makeSynchsafe(n: number): Buffer {
  return Buffer.from([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);
}

test('AI Hub pilot rejects non-loopback plaintext http:// URLs and allows loopback http:// or https://', async () => {
  assert.equal(
    resolveMousaAiHubPilotConfig({
      MOUSA_AI_HUB_ENABLED: '1',
      MOUSA_AI_HUB_URL: 'http://192.168.1.99:8080',
      MOUSA_AI_HUB_APP_KEY: 'secret-key',
    }).enabled,
    false,
  );
  assert.equal(
    resolveMousaAiHubPilotConfig({
      MOUSA_AI_HUB_ENABLED: '1',
      MOUSA_AI_HUB_URL: 'http://evil.example.com',
      MOUSA_AI_HUB_APP_KEY: 'secret-key',
    }).enabled,
    false,
  );
  assert.equal(
    resolveMousaAiHubPilotConfig({
      MOUSA_AI_HUB_ENABLED: '1',
      MOUSA_AI_HUB_URL: 'http://127.0.0.1:8787',
      MOUSA_AI_HUB_APP_KEY: 'secret-key',
    }).enabled,
    true,
  );
  assert.equal(
    resolveMousaAiHubPilotConfig({
      MOUSA_AI_HUB_ENABLED: '1',
      MOUSA_AI_HUB_URL: 'https://hub.internal.example',
      MOUSA_AI_HUB_APP_KEY: 'secret-key',
    }).enabled,
    true,
  );

  // Defense-in-depth inside name-transport configuredEndpoint as well
  let fetchCalled = false;
  const transport = createLocalNameTransport({
    getConfiguration: async () => ({
      baseUrl: 'http://10.0.0.5:8787',
      model: 'cap:mousa.name_suggest',
      requiresSecret: true,
      aiHub: { priority: 'interactive', privacy: 'local_only' },
    }),
    resolveSecret: async () => 'secret-key',
    fetch: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  await assert.rejects(
    transport.suggest({ backend: 'vllm', systemPrompt: 's', userPrompt: 'u' }, new AbortController().signal),
  );
  assert.equal(fetchCalled, false, 'must never transmit Bearer secret to non-loopback plaintext http://');
  await transport.close();
});

test('readEmbeddedLyricsCandidatesFromFileSync handles ID3v2.4 Data Length Indicator and RF64 WAV', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-one-lyr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. ID3v2.4 USLT frame with Data Length Indicator bit (frameFlags2 = 0x01)
  const usltBody = Buffer.concat([
    Buffer.from([0x03]), // UTF-8
    Buffer.from('eng', 'ascii'),
    Buffer.from([0x00]), // empty description
    Buffer.from('[00:05.00]Hello ID3v2.4 DLI', 'utf8'),
  ]);
  const dliPrefix = makeSynchsafe(usltBody.length);
  const framePayload = Buffer.concat([dliPrefix, usltBody]);
  const frameHdr = Buffer.concat([
    Buffer.from('USLT', 'ascii'),
    makeSynchsafe(framePayload.length),
    Buffer.from([0x00, 0x01]), // frameFlags2 = 0x01 (Data Length Indicator)
  ]);
  const id3Body = Buffer.concat([frameHdr, framePayload]);
  const id3Tag = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([4, 0, 0]), makeSynchsafe(id3Body.length), id3Body]);
  const mp3Path = path.join(dir, 'dli.mp3');
  fs.writeFileSync(mp3Path, Buffer.concat([id3Tag, Buffer.from([0xff, 0xfb, 0x90, 0x00])]));

  const mp3Lyrics = readEmbeddedLyricsCandidatesFromFileSync(mp3Path);
  assert.equal(mp3Lyrics.length, 1);
  assert.equal(mp3Lyrics[0], '[00:05.00]Hello ID3v2.4 DLI');

  // 2. RF64 WAVE with ds64 chunk + data chunk + trailing id3 chunk
  const ds64Body = Buffer.alloc(28);
  ds64Body.writeBigUInt64LE(128n, 0); // riffSize
  ds64Body.writeBigUInt64LE(16n, 8); // dataSize
  const ds64Chunk = Buffer.concat([Buffer.from('ds64', 'ascii'), Buffer.from([28, 0, 0, 0]), ds64Body]);
  const dataChunk = Buffer.concat([Buffer.from('data', 'ascii'), Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.alloc(16)]);
  const id3ChunkSize = Buffer.alloc(4);
  id3ChunkSize.writeUInt32LE(id3Tag.length, 0);
  const id3Pad = id3Tag.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const id3Chunk = Buffer.concat([Buffer.from('id3 ', 'ascii'), id3ChunkSize, id3Tag, id3Pad]);
  const rf64File = Buffer.concat([
    Buffer.from('RF64', 'ascii'),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from('WAVE', 'ascii'),
    ds64Chunk,
    dataChunk,
    id3Chunk,
  ]);
  const rf64Path = path.join(dir, 'big.wav');
  fs.writeFileSync(rf64Path, rf64File);

  const rf64Lyrics = readEmbeddedLyricsCandidatesFromFileSync(rf64Path);
  assert.equal(rf64Lyrics.length, 1);
  assert.equal(rf64Lyrics[0], '[00:05.00]Hello ID3v2.4 DLI');
});
