import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultAudioDspConfig,
  createDefaultAudioStudioToneConfig,
  isAudioDspConfig,
} from '@music-bridge/contracts';
import { AudioEngineCoordinator } from '../src/audio-engine/coordinator.js';
import { AudioDspStore } from '../src/audio-engine/dsp-store.js';
import { AudioEngineProcess, serializeDspForNative } from '../src/audio-engine/engine-process.js';
import { AudioLoudnessStore, computeEffectiveLevelingDb } from '../src/audio-engine/loudness-store.js';
import { RoonAudioInputAdapter } from '../src/roon/adapter.js';
import { createLogger } from '../src/shared/logger.js';
import { parseUpnpDeviceDescription } from '../src/upnp/ssdp-discovery.js';
import { buildDidlLiteMetadata, parseUpnpTimeToMs, UpnpRendererClient } from '../src/upnp/upnp-client.js';
import { UpnpMediaServer } from '../src/upnp/upnp-media-server.js';
import { UpnpOutputAdapter } from '../src/upnp/upnp-output-adapter.js';

const TMP_BASE = '/Volumes/LifeWeave/Developer/CommandLine/tmp';

function makeTmpDir(prefix: string): string {
  return mkdtempSync(path.join(TMP_BASE, prefix));
}

function makeSyntheticStereoWav(sr: number, seconds: number, amplitude: number, freqHz = 997): Buffer {
  const frames = Math.floor(sr * seconds);
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sr) * 32767);
    const clamped = Math.max(-32768, Math.min(32767, sample));
    buf.writeInt16LE(clamped, 44 + i * 4);
    buf.writeInt16LE(clamped, 44 + i * 4 + 2);
  }
  return buf;
}

test('AudioDspStore persists custom presets, device bindings, and rejects IR path traversal', () => {
  const dir = makeTmpDir('mb-dsp-store-');
  try {
    const store = new AudioDspStore(dir);
    assert.ok(store.listPresets().length >= 4);

    const cfg = createDefaultAudioDspConfig();
    cfg.peq.enabled = true;
    cfg.loudness.enabled = true;
    cfg.loudness.tier = 'night';

    const saved = store.savePreset({ name: '我的客厅 Spendor', description: 'ARC LS28', config: cfg });
    store.bindDevicePreset('mousa-upnp:aurender-n200', saved.id);

    const reloaded = new AudioDspStore(dir);
    assert.equal(reloaded.getActivePresetId(), saved.id);
    assert.equal(reloaded.getDevicePresetBindings()['mousa-upnp:aurender-n200'], saved.id);
    assert.equal(reloaded.resolveSafeIrPath('../outside.wav'), null);
    assert.equal(reloaded.resolveSafeIrPath('/etc/passwd'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EBU R128 loudness store & leveling gain guard prevent clipping and support Auto/Album/Track + NetEase fallback', () => {
  const dir = makeTmpDir('mb-loudness-');
  try {
    const store = new AudioLoudnessStore(dir);
    store.upsertTrack({
      trackKey: 'track:1',
      albumKey: 'album:mahler',
      fileSignature: 'sig-1',
      integratedLufs: -24.0,
      truePeakDbtp: -1.0,
      sampleRateHz: 96000,
      durationMs: 300000,
      analyzedAt: '2026-12-08T00:00:00Z',
    });
    store.upsertTrack({
      trackKey: 'track:2',
      albumKey: 'album:pop',
      fileSignature: 'sig-2',
      integratedLufs: -8.0,
      truePeakDbtp: -0.2,
      sampleRateHz: 44100,
      durationMs: 210000,
      analyzedAt: '2026-12-08T00:00:00Z',
    });

    const cfg = createDefaultAudioDspConfig();
    cfg.volumeLeveling.enabled = true;
    cfg.volumeLeveling.targetLufs = -18;
    cfg.volumeLeveling.preventClipping = true;
    cfg.volumeLeveling.neteaseFallbackGainDb = -6;

    // Quiet classical (-24 LUFS) with -1.0 dBTP: raw gain would be +6 dB, but True Peak guard caps to +0.5 dB!
    const classicalGain = computeEffectiveLevelingDb({
      config: cfg,
      track: store.getTrack('track:1'),
      album: store.getAlbumSummary('album:mahler'),
      isNetease: false,
      preferAlbumMode: true,
    });
    assert.equal(classicalGain, 0.5);

    // Loud pop (-8 LUFS) attenuated cleanly to -10 dB!
    const popGain = computeEffectiveLevelingDb({
      config: cfg,
      track: store.getTrack('track:2'),
      album: store.getAlbumSummary('album:pop'),
      isNetease: false,
      preferAlbumMode: false,
    });
    assert.equal(popGain, -10);

    // Un-analyzed NetEase online track gets safe fallback attenuation
    const neteaseGain = computeEffectiveLevelingDb({
      config: cfg,
      track: null,
      album: null,
      isNetease: true,
      preferAlbumMode: false,
    });
    assert.equal(neteaseGain, -6);

    // Pure Direct forces 0 dB bypass
    cfg.output.pureDirect = true;
    assert.equal(
      computeEffectiveLevelingDb({
        config: cfg,
        track: store.getTrack('track:2'),
        album: null,
        isNetease: false,
        preferAlbumMode: false,
      }),
      0,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UPnP device description parser extracts Aurender N200 AVTransport/RenderingControl & DIDL-Lite', () => {
  const xml = `<?xml version="1.0"?>
  <root xmlns="urn:schemas-upnp-org:device-1-0">
    <device>
      <friendlyName>Aurender N200</friendlyName>
      <manufacturer>Aurender</manufacturer>
      <modelName>N200</modelName>
      <UDN>uuid:12345678-aaaa-bbbb-cccc-001122334455</UDN>
      <serviceList>
        <service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/upnp/control/AVTransport1</controlURL>
        </service>
        <service>
          <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
          <controlURL>/upnp/control/RenderingControl1</controlURL>
        </service>
      </serviceList>
    </device>
  </root>`;

  const parsed = parseUpnpDeviceDescription(xml, 'http://192.168.1.88:49152/description.xml');
  assert.ok(parsed);
  assert.equal(parsed.friendlyName, 'Aurender N200');
  assert.equal(parsed.supportsDsd, true);
  assert.equal(parsed.avTransportControlUrl, 'http://192.168.1.88:49152/upnp/control/AVTransport1');
  assert.equal(parsed.renderingControlUrl, 'http://192.168.1.88:49152/upnp/control/RenderingControl1');

  // Non-private public IP must be rejected!
  assert.equal(parseUpnpDeviceDescription(xml, 'http://8.8.8.8:49152/description.xml'), null);

  const didl = buildDidlLiteMetadata('http://192.168.1.10:55555/upnp-stream/abc.wav', {
    title: 'Kind of Blue',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
    durationMs: 562000,
    mimeType: 'audio/wav',
    sampleRateHz: 96000,
    bitsPerSample: 24,
    channels: 2,
  });
  assert.ok(didl.includes('audio/wav'));
  assert.ok(didl.includes('sampleFrequency="96000"'));
  assert.equal(parseUpnpTimeToMs('0:09:22.500'), 562500);
});

test('UpnpMediaServer enforces peer IP allowlist and streams live 64-bit DSP WAV through native engine', async () => {
  const enginePath = path.resolve(process.cwd(), '../../apps/desktop/native/audio-engine/darwin-arm64/bin/mousa-audio-engine');
  const logger = createLogger('error');
  const engine = new AudioEngineProcess(enginePath, logger);
  if (!engine.isAvailable()) return; // skip if binary not built yet

  const dir = makeTmpDir('mb-upnp-stream-');
  const wavPath = path.join(dir, 'tone.wav');
  const wavData = makeSyntheticStereoWav(48000, 1.0, 0.1);
  writeFileSync(wavPath, wavData);

  // Also test native --analyze-loudness directly on the WAV file!
  const loudness = await engine.analyzeLoudnessFile(wavPath);
  assert.ok(loudness);
  assert.ok(Math.abs(loudness.integratedLufs - -20.0) < 0.2, `expected -20 LUFS got ${loudness.integratedLufs}`);

  // Start a loopback source server simulating StreamGateway
  const srcServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(wavData.length), 'Accept-Ranges': 'bytes' });
    res.end(wavData);
  });
  await new Promise<void>((r) => srcServer.listen(0, '127.0.0.1', r));
  const srcAddr = srcServer.address();
  assert.ok(srcAddr && typeof srcAddr !== 'string');

  const mediaServer = new UpnpMediaServer(engine, logger);
  try {
    await mediaServer.ensureListeningForPeer('127.0.0.1');
    const dspCfg = createDefaultAudioDspConfig();
    dspCfg.peq.enabled = true;
    dspCfg.peq.bands = dspCfg.peq.bands.map((b, i) => (i === 1 ? { ...b, gainDb: 3.0 } : b));

    const { token, publicUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-wav',
      sourceLoopbackUrl: `http://127.0.0.1:${srcAddr.port}/local-stream/tone.wav`,
      formatHint: 'wav',
      mimeType: 'audio/wav',
      dspConfig: dspCfg,
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'test-upnp-dsp-session',
    });

    const response = await fetch(publicUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    const contentLengthHeader = response.headers.get('content-length');
    assert.ok(contentLengthHeader && Number(contentLengthHeader) > 44, `dsp-wav 必须携带精确 Content-Length（实测 ${contentLengthHeader}）`);
    assert.equal(response.headers.get('accept-ranges'), null, 'dsp-wav 不得发送 Accept-Ranges: none 以免触发 MPD Range 重试');
    const streamed = Buffer.from(await response.arrayBuffer());
    assert.equal(streamed.length, Number(contentLengthHeader), 'dsp-wav 实际响应字节数必须严格等于 Content-Length');
    assert.equal(streamed.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(streamed.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(streamed.readUInt16LE(34), 24); // 24-bit output!
    assert.equal(streamed.readUInt32LE(40) + 44, streamed.length);
    assert.ok(streamed.length > 44 + 48000 * 6 * 0.5);

    // Revoked token returns 404
    mediaServer.revokeStream(token);
    const revokedRes = await fetch(publicUrl);
    assert.equal(revokedRes.status, 404);
  } finally {
    await mediaServer.shutdown();
    await engine.shutdown();
    await new Promise<void>((r) => srcServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UPnP SSRF hardening rejects loopback, link-local, and cross-origin controlURL', () => {
  const xml = `<?xml version="1.0"?>
  <root xmlns="urn:schemas-upnp-org:device-1-0">
    <device>
      <friendlyName>Aurender N200</friendlyName>
      <UDN>uuid:test-ssrf</UDN>
      <serviceList>
        <service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/upnp/control/AVTransport1</controlURL>
        </service>
      </serviceList>
    </device>
  </root>`;

  assert.equal(parseUpnpDeviceDescription(xml, 'http://127.0.0.1:49152/description.xml'), null);
  assert.equal(parseUpnpDeviceDescription(xml, 'http://169.254.169.254:80/latest/meta-data'), null);

  const crossOriginXml = xml.replace(
    '/upnp/control/AVTransport1',
    'http://192.168.1.99:9999/evil',
  );
  assert.equal(parseUpnpDeviceDescription(crossOriginXml, 'http://192.168.1.88:49152/description.xml'), null);
});

test('Dual-Mac portable state & loudness relativePath sync skip local CoreAudio UID bindings', () => {
  const dirA = makeTmpDir('mb-sync-a-');
  const dirB = makeTmpDir('mb-sync-b-');
  try {
    const storeA = new AudioDspStore(dirA);
    const cfg = createDefaultAudioDspConfig();
    cfg.peq.enabled = true;
    const saved = storeA.savePreset({ name: 'Spendor Classic 100', config: cfg });
    storeA.bindDevicePreset('mousa-dac:RME-MacA-UID', saved.id);
    storeA.upsertManualUpnpDevice({
      udn: 'uuid:aurender-n200-test',
      friendlyName: 'Aurender N200',
      manufacturer: 'Aurender',
      modelName: 'N200',
      host: '192.168.1.88',
      port: 49152,
      locationUrl: 'http://192.168.1.88:49152/description.xml',
      avTransportControlUrl: 'http://192.168.1.88:49152/upnp/control/AVTransport1',
      renderingControlUrl: 'http://192.168.1.88:49152/upnp/control/RenderingControl1',
      supportsGapless: true,
      supportsDsd: true,
    });

    const exported = storeA.exportPortableState();
    const storeB = new AudioDspStore(dirB);
    const imported = storeB.importPortableState(exported);
    assert.equal(imported.presetsImported, 1);
    assert.equal(imported.upnpImported, 1);
    assert.equal(Object.keys(storeB.getDevicePresetBindings()).length, 0);

    const loudA = new AudioLoudnessStore(dirA);
    loudA.upsertTrack({
      trackKey: 'track:a1',
      albumKey: 'album:test',
      relativePath: 'Classical/Mahler/01.flac',
      fileSignature: 'sig-a',
      integratedLufs: -22.5,
      truePeakDbtp: -1.4,
      sampleRateHz: 96000,
      durationMs: 360000,
      analyzedAt: '2026-12-08T00:00:00Z',
    });
    const loudExport = loudA.exportByRelativePath();
    assert.ok(loudExport['Classical/Mahler/01.flac']);

    const loudB = new AudioLoudnessStore(dirB);
    const count = loudB.importByRelativePath(loudExport, (rel) =>
      rel === 'Classical/Mahler/01.flac' ? 'track:b99' : undefined,
    );
    assert.equal(count, 1);
    const recB = loudB.getTrack('track:b99');
    assert.ok(recB);
    assert.equal(recB.integratedLufs, -22.5);
    loudA.close();
    loudB.close();
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('Batch 1b: #01 preset preserves softwareVolumeDb, #R01 CUE per-segment loudness beats parent disc, #04 recording lock blocks playback, #17 clean shutdown', async () => {
  const dir = makeTmpDir('mb-batch1b-');
  try {
    const logger = createLogger('error');
    const roon = new RoonAudioInputAdapter(logger);
    const coordinator = new AudioEngineCoordinator({
      binaryPath: null,
      dataDirectory: dir,
      roon,
      logger,
    });

    // #01: Set softwareVolumeDb = -40 dB, then apply built-in "客厅暖声" preset -> MUST stay -40 dB!
    const initCfg = coordinator.getSnapshot().config;
    initCfg.output.softwareVolumeDb = -40;
    initCfg.volumeLeveling.enabled = true;
    initCfg.volumeLeveling.mode = 'track';
    initCfg.volumeLeveling.targetLufs = -18;
    coordinator.updateConfig(initCfg);

    const warmPreset = coordinator.store.listPresets().find((p) => p.builtIn && !p.config.output.pureDirect);
    assert.ok(warmPreset, 'built-in non-pure-direct preset must exist');
    const afterPreset = coordinator.applyPreset(warmPreset.id);
    assert.equal(afterPreset.config.output.softwareVolumeDb, -40, 'applying tone preset must NEVER reset softwareVolumeDb');

    // Re-enable track leveling at -18 LUFS for R01 test
    const lvlCfg = coordinator.getSnapshot().config;
    lvlCfg.output.pureDirect = false;
    lvlCfg.volumeLeveling.enabled = true;
    lvlCfg.volumeLeveling.mode = 'track';
    lvlCfg.volumeLeveling.targetLufs = -18;
    coordinator.updateConfig(lvlCfg);

    // #R01: Put whole-disc measurement (-14 LUFS -> -4 dB) AND two distinct CUE segments (-23 LUFS -> +5 dB, -10 LUFS -> -8 dB)
    const parentId = '11111111-1111-4111-8111-111111111199';
    coordinator.loudnessStore.upsertTrack({
      trackKey: `track:${parentId}`,
      albumKey: 'album:disc',
      relativePath: 'Artist/Disc/disc.wav',
      fileSignature: 'sig-disc',
      integratedLufs: -14.0,
      truePeakDbtp: -1.0,
      sampleRateHz: 44100,
      durationMs: 3600000,
      analyzedAt: '2026-12-09T00:00:00Z',
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: `track:${parentId}@1000-5000`,
      albumKey: 'album:disc',
      relativePath: 'Artist/Disc/disc.wav@1000-5000',
      fileSignature: 'sig-seg1',
      integratedLufs: -23.0,
      truePeakDbtp: -8.0,
      sampleRateHz: 44100,
      durationMs: 4000,
      analyzedAt: '2026-12-09T00:00:00Z',
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: `track:${parentId}@5000-11000`,
      albumKey: 'album:disc',
      relativePath: 'Artist/Disc/disc.wav@5000-11000',
      fileSignature: 'sig-seg2',
      integratedLufs: -10.0,
      truePeakDbtp: -0.5,
      sampleRateHz: 44100,
      durationMs: 6000,
      analyzedAt: '2026-12-09T00:00:00Z',
    });

    const seg1Info = coordinator.resolveTrackLevelingInfo({
      mediaUrl: 'http://127.0.0.1:38502/local-stream/1',
      iconUrl: '',
      metadata: { id: parentId, title: 'Seg1', artists: ['Artist'], album: 'Disc', durationMs: 4000 },
      relativePath: 'Artist/Disc/disc.wav@1000-5000',
      cueSegmentId: 'cue:snap:1',
      segmentStartMs: 1000,
      segmentEndMs: 5000,
    });
    const seg2Info = coordinator.resolveTrackLevelingInfo({
      mediaUrl: 'http://127.0.0.1:38502/local-stream/2',
      iconUrl: '',
      metadata: { id: parentId, title: 'Seg2', artists: ['Artist'], album: 'Disc', durationMs: 6000 },
      relativePath: 'Artist/Disc/disc.wav@5000-11000',
      cueSegmentId: 'cue:snap:2',
      segmentStartMs: 5000,
      segmentEndMs: 11000,
    });
    assert.ok(Math.abs(seg1Info.levelingDb - 5.0) < 0.05, `seg1 expected +5 dB got ${seg1Info.levelingDb}`);
    assert.equal(seg1Info.sourceTruePeakDb, -8.0);
    assert.ok(Math.abs(seg2Info.levelingDb - (-8.0)) < 0.05, `seg2 expected -8 dB got ${seg2Info.levelingDb}`);
    assert.equal(seg2Info.sourceTruePeakDb, -0.5);

    // #04: While recordingPureDirectLock is held, native playback MUST be rejected with CONFLICT
    await coordinator.setRecordingPureDirectLock(true);
    await assert.rejects(
      () =>
        coordinator.nativeAdapter.play({
          mediaUrl: 'http://127.0.0.1:38502/local-stream/1',
          iconUrl: '',
          metadata: { id: parentId, title: 'Blocked', artists: ['A'], album: 'B' },
        }),
      /独占本机 DAC|CONFLICT/,
    );
    await coordinator.setRecordingPureDirectLock(false);

    // #17: Shutdown must clear delayed telemetry timer and NEVER throw database is not open after 220ms
    await coordinator.shutdown();
    await new Promise((r) => setTimeout(r, 240));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 1b: #08 UPnP volume validates zone/output and rejects without mutating cached volume when device refuses', async () => {
  // Find a local RFC1918 IPv4 address so UpnpRendererClient's strict SSRF guard permits our mock SOAP server
  let lanIp: string | undefined;
  for (const entries of Object.values(networkInterfaces())) {
    for (const e of entries ?? []) {
      if (e.family === 'IPv4' && !e.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(e.address)) {
        lanIp = e.address;
        break;
      }
    }
    if (lanIp) break;
  }
  const bindHost = lanIp ?? '127.0.0.1';
  const dir = makeTmpDir('mb-upnp-vol-');
  const soapCalls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      soapCalls.push(`${req.url}::${req.headers.soapaction ?? ''}`);
      if (String(req.headers.soapaction ?? '').includes('SetVolume')) {
        res.writeHead(500, { 'Content-Type': 'text/xml' });
        res.end('<s:Fault><faultstring>UPnPError 501</faultstring></s:Fault>');
        return;
      }
      if (String(req.headers.soapaction ?? '').includes('GetVolume')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end('<CurrentVolume>80</CurrentVolume>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<ok/>');
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, bindHost, () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const port = addr.port;

    const logger = createLogger('error');
    const store = new AudioDspStore(dir);
    store.upsertManualUpnpDevice({
      udn: 'uuid:mock-n200',
      friendlyName: 'Mock N200',
      manufacturer: 'Aurender',
      modelName: 'N200',
      host: bindHost,
      port,
      locationUrl: `http://${bindHost}:${port}/desc.xml`,
      avTransportControlUrl: `http://${bindHost}:${port}/avt`,
      renderingControlUrl: `http://${bindHost}:${port}/rc`,
      supportsGapless: true,
      supportsDsd: false,
    });
    const engine = new AudioEngineProcess(null, logger);
    const upnp = new UpnpOutputAdapter(engine, store, logger);
    const listed = upnp.listUpnpDevices();
    assert.equal(listed.length, 1);
    const zoneId = listed[0]!.zoneId;
    await upnp.selectZone(zoneId);
    // Wait briefly for initial GetVolume (80)
    await new Promise((r) => setTimeout(r, 100));
    const initialVol = upnp.getVolume().outputs[0]?.value;
    if (lanIp) {
      assert.equal(initialVol, 80, 'initial UPnP GetVolume should populate 80');
    }

    // 1. Stale zoneId MUST be rejected BEFORE hitting SOAP!
    const callsBeforeStale = soapCalls.length;
    await assert.rejects(
      () => upnp.setVolume({ zoneId: 'mousa-upnp:uuid:old-device', outputId: 'uuid:old-device', how: 'absolute', value: 10 }),
      /已切换|过期/,
    );
    assert.equal(soapCalls.length, callsBeforeStale, 'stale zone request must not reach current renderer');

    // 2. Renderer rejects SetVolume(10) -> MUST throw AND preserve confirmed volume!
    await assert.rejects(
      () => upnp.setVolume({ zoneId, outputId: 'uuid:mock-n200', how: 'absolute', value: 10 }),
      /拒绝调整音量/,
    );
    assert.equal(upnp.getVolume().outputs[0]?.value, initialVol, 'failed SetVolume must preserve last confirmed volume');

    await upnp.shutdown();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 3b (#18 & #14): UPnP same-host validation on import/send & gapless queueNext/cancelQueuedNext wiring', async () => {
  const dir = makeTmpDir('mousa-batch3b-');
  const logger = createLogger('error');
  try {
    const store = new AudioDspStore(dir);

    // #18a: importPortableState MUST reject cross-host AVTransport or RenderingControl URLs on LAN!
    const imported = store.importPortableState({
      manualUpnpDevices: [
        {
          udn: 'uuid:bad-avt',
          friendlyName: 'Cross-Host AVT',
          manufacturer: 'Test',
          modelName: 'Test',
          host: '192.168.1.50',
          port: 49152,
          locationUrl: 'http://192.168.1.50:49152/desc.xml',
          avTransportControlUrl: 'http://192.168.1.99:49152/avt', // DIFFERENT LAN HOST!
          renderingControlUrl: 'http://192.168.1.50:49152/rc',
          supportsGapless: true,
          supportsDsd: false,
        },
        {
          udn: 'uuid:bad-rc',
          friendlyName: 'Cross-Host RC',
          manufacturer: 'Test',
          modelName: 'Test',
          host: '192.168.1.50',
          port: 49152,
          locationUrl: 'http://192.168.1.50:49152/desc.xml',
          avTransportControlUrl: 'http://192.168.1.50:49152/avt',
          renderingControlUrl: 'http://192.168.1.99:49152/rc', // DIFFERENT LAN HOST!
          supportsGapless: true,
          supportsDsd: false,
        },
        {
          udn: 'uuid:good-same-host',
          friendlyName: 'Aurender N200',
          manufacturer: 'Aurender',
          modelName: 'N200',
          host: '192.168.1.50',
          port: 49152,
          locationUrl: 'http://192.168.1.50:49152/desc.xml',
          avTransportControlUrl: 'http://192.168.1.50:49152/avt',
          renderingControlUrl: 'http://192.168.1.50:49152/rc',
          supportsGapless: true,
          supportsDsd: false,
        },
      ],
    });
    assert.equal(imported.upnpImported, 1, '同 LAN 不同主机的控制地址导入时必须被严格跳过');
    assert.equal(store.listManualUpnpDevices()[0]?.udn, 'uuid:good-same-host');

    // #18b: UpnpRendererClient constructor enforces same-host match with expectedHost!
    assert.throws(
      () => new UpnpRendererClient('http://192.168.1.99:49152/avt', null, '192.168.1.50'),
      /不一致/,
    );
    assert.throws(
      () => new UpnpRendererClient('http://192.168.1.50:49152/avt', 'http://192.168.1.99:49152/rc', '192.168.1.50'),
      /不一致/,
    );

    // #18c: Imported manual UPnP devices start `online: false` until verified by discovery
    const engine = new AudioEngineProcess(null, logger);
    const upnp = new UpnpOutputAdapter(engine, store, logger);
    assert.equal(upnp.listUpnpDevices()[0]?.online, false, '导入的手动设备在重新发现确认前不应误报 online=true');
    await upnp.shutdown();

    // #14: Verify NativeCoreAudioAdapter queueNext & cancelQueuedNext forward directly to engine-process
    const sentOps: Array<{ op: string; mediaUrl?: string }> = [];
    const fakeDevices = [
      { uid: 'dac-uid-1', zoneId: 'mousa-dac:dac-uid-1', name: 'RME ADI-2', sampleRates: [44100, 48000, 96000], channels: 2, supportsHogMode: true, supportsIntegerMode: true, supportsDop: true, isDefault: true },
    ];
    const fakeEngine = {
      isAvailable: () => true,
      addListener: () => () => undefined,
      queueNext: (cmd: { mediaUrl: string }) => {
        sentOps.push({ op: 'queue_next', mediaUrl: cmd.mediaUrl });
        return true;
      },
      cancelNext: () => {
        sentOps.push({ op: 'cancel_next' });
        return true;
      },
      play: async () => true,
      stop: () => true,
      stopAndWait: async () => true,
      refreshDevices: async () => fakeDevices,
      getDevices: () => fakeDevices,
      setTelemetry: () => undefined,
      updateDsp: () => true,
      shutdown: async () => undefined,
    } as unknown as AudioEngineProcess;
    const { NativeCoreAudioAdapter } = await import('../src/audio-engine/native-output-adapter.js');
    const nativeAdapter = new NativeCoreAudioAdapter(fakeEngine, store);
    await nativeAdapter.start();
    const zoneId = nativeAdapter.listZones()[0]!.zoneId;
    nativeAdapter.selectZone(zoneId);
    // Simulate an active session so queueNext is eligible
    (nativeAdapter as unknown as { activeSessionId: string }).activeSessionId = 'ca-active-1';
    const queued = await nativeAdapter.queueNext({
      mediaUrl: 'http://127.0.0.1:38502/stream/next-track',
      iconUrl: '',
      metadata: { id: 'next-1', title: 'Next Track', artists: ['Artist'], album: 'Album', durationMs: 200000 },
    });
    assert.equal(queued, true);
    await nativeAdapter.cancelQueuedNext();
    assert.deepEqual(sentOps, [
      { op: 'queue_next', mediaUrl: 'http://127.0.0.1:38502/stream/next-track' },
      { op: 'cancel_next' },
    ]);
    await nativeAdapter.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit D01/D02/D03: live volume survives gapless B handoff, staging never mutates A auto-leveling, and Native+UPnP promote B cleanly', async () => {
  const dir = makeTmpDir('mousa-d01-d03-');
  const logger = createLogger('error');
  const { createServer: createNetServer } = await import('node:net');
  const { spawn } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const { NativeCoreAudioAdapter } = await import('../src/audio-engine/native-output-adapter.js');

  try {
    // ── D01: Real native engine double-track LPCM loopback reproduction ──
    const binPath = path.resolve(
      process.cwd(),
      '../../apps/desktop/native/audio-engine/darwin-arm64/bin/mousa-audio-engine',
    );
    if (existsSync(binPath)) {
      // 48 kHz stereo, amplitude 0.25, 4.0s & 1.2s (>1.15 MB of 24-bit LPCM for A so socket backpressure holds A mid-stream!)
      const wavABuf = makeSyntheticStereoWav(48000, 4.0, 0.25, 997);
      const wavBBuf = makeSyntheticStereoWav(48000, 1.2, 0.25, 997);
      const wavHttpServer = createServer((req, res) => {
        const body = req.url?.includes('trackB') ? wavBBuf : wavABuf;
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': body.length });
        res.end(body);
      });
      await new Promise<void>((r) => wavHttpServer.listen(0, '127.0.0.1', () => r()));
      const wavHttpPort = (wavHttpServer.address() as { port: number }).port;

      const streams = new Map<string, Buffer[]>();
      let trackABytes = 0;
      const trackAHolder: { socket: import('node:net').Socket | null } = { socket: null };
      let triggered100k = false;
      let resolveTrackA100k!: () => void;
      let rejectTrackA100k!: (err: Error) => void;
      const trackA100kReady = new Promise<void>((res, rej) => {
        resolveTrackA100k = res;
        rejectTrackA100k = rej;
      });

      const lpcmServer = createNetServer((socket) => {
        let headerBuf = Buffer.alloc(0);
        let streamId: string | null = null;
        socket.on('data', (chunk) => {
          if (streamId === null) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const nl = headerBuf.indexOf(0x0a);
            if (nl >= 0) {
              const headerLine = headerBuf.subarray(0, nl).toString('utf8').trim();
              const parts = headerLine.split(/\s+/u);
              streamId = parts[1] ?? 'unknown';
              if (streamId === 'sess-A') trackAHolder.socket = socket;
              if (!streams.has(streamId)) streams.set(streamId, []);
              const rest = headerBuf.subarray(nl + 1);
              if (rest.length > 0) {
                streams.get(streamId)!.push(rest);
                if (streamId === 'sess-A') {
                  trackABytes += rest.length;
                  if (!triggered100k && trackABytes >= 100_000) {
                    triggered100k = true;
                    socket.pause();
                    resolveTrackA100k();
                  }
                }
              }
            }
          } else {
            streams.get(streamId)!.push(chunk);
            if (streamId === 'sess-A') {
              trackABytes += chunk.length;
              if (!triggered100k && trackABytes >= 100_000) {
                triggered100k = true;
                socket.pause();
                resolveTrackA100k();
              }
            }
          }
        });
      });
      await new Promise<void>((resolve) => lpcmServer.listen(0, '127.0.0.1', () => resolve()));
      const lpcmPort = (lpcmServer.address() as { port: number }).port;

      const child = spawn(binPath, ['--daemon'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const rl = createInterface({ input: child.stdout });
      const events: Array<Record<string, unknown>> = [];
      let resolveReady!: () => void;
      let resolveBDone!: () => void;
      let rejectBDone!: (err: Error) => void;
      const readyP = new Promise<void>((r) => { resolveReady = r; });
      const bDoneP = new Promise<void>((res, rej) => {
        resolveBDone = res;
        rejectBDone = rej;
      });
      const d01Timer = setTimeout(() => {
        const err = new Error(`D01 LPCM test timed out (trackABytes=${trackABytes}, events=${JSON.stringify(events.slice(-6))})`);
        rejectTrackA100k(err);
        rejectBDone(err);
      }, 15_000);
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          events.push(msg);
          if (msg.event === 'ready') resolveReady();
          if (msg.event === 'error') {
            const err = new Error(`engine error: ${JSON.stringify(msg)}`);
            rejectTrackA100k(err);
            rejectBDone(err);
          }
          if (msg.event === 'ended' && msg.sessionId === 'sess-B') resolveBDone();
        } catch { /* ignore */ }
      });

      try {
        const send = (obj: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(obj)}\n`);
        await readyP;

        // 1. Play A at 0 dB
        send({
          op: 'play',
          sessionId: 'sess-A',
          mediaUrl: `http://127.0.0.1:${wavHttpPort}/trackA.wav`,
          formatHint: 'wav',
          outputMode: 'lpcm-stream',
          lpcmPort,
          lpcmStreamId: 'sess-A',
          dsp: { pureDirect: false, softwareVolumeDb: 0, headroomMode: 'manual', manualHeadroomDb: 0, ditherMode: 'none' },
        });
        await trackA100kReady;

        // 2. Queue B with OLD 0 dB snapshot, THEN attenuate live software volume to -40 dB while A is paused mid-stream!
        send({
          op: 'queue_next',
          sessionId: 'sess-B',
          mediaUrl: `http://127.0.0.1:${wavHttpPort}/trackB.wav`,
          formatHint: 'wav',
          outputMode: 'lpcm-stream',
          lpcmPort,
          lpcmStreamId: 'sess-B',
          dsp: { pureDirect: false, softwareVolumeDb: 0, headroomMode: 'manual', manualHeadroomDb: 0, ditherMode: 'none' },
        });
        send({
          op: 'update_dsp',
          dsp: { pureDirect: false, softwareVolumeDb: -40, headroomMode: 'manual', manualHeadroomDb: 0, ditherMode: 'none' },
        });
        await new Promise((r) => setTimeout(r, 40));
        trackAHolder.socket?.resume();

        await bDoneP;
        send({ op: 'shutdown' });
        await new Promise<void>((r) => child.once('exit', () => r()));
      } finally {
        clearTimeout(d01Timer);
        if (!child.killed) child.kill();
        await new Promise<void>((r) => lpcmServer.close(() => r()));
        await new Promise<void>((r) => wavHttpServer.close(() => r()));
      }

      // Verify atomic track_promoted(sess-A -> sess-B) fired and ended(sess-A) did NOT!
      assert.ok(
        events.some((e) => e.event === 'track_promoted' && e.fromSessionId === 'sess-A' && e.toSessionId === 'sess-B'),
        'D03: 原生引擎无缝切歌必须发出 track_promoted(A -> B)',
      );
      assert.ok(
        !events.some((e) => e.event === 'ended' && e.sessionId === 'sess-A'),
        'D03: 无缝接管后不得对 A 发出终态 ended',
      );

      // Strip the 44-byte RIFF/WAVE header emitted by LpcmStreamOutput before reading 24-bit S24LE stereo frames!
      const peak24 = (wavBuf: Buffer, startFrame: number, frameCount: number): number => {
        const pcm = wavBuf.subarray(44);
        let max = 0;
        const start = Math.max(0, startFrame) * 6;
        const end = Math.min(pcm.length, start + frameCount * 6);
        for (let off = start; off + 3 <= end; off += 3) {
          let v = pcm[off]! | (pcm[off + 1]! << 8) | (pcm[off + 2]! << 16);
          if (v & 0x800000) v |= ~0xffffff;
          const norm = Math.abs(v) / 8388608;
          if (norm > max) max = norm;
        }
        return max;
      };
      const rawA = Buffer.concat(streams.get('sess-A') ?? []);
      const rawB = Buffer.concat(streams.get('sess-B') ?? []);
      const framesA = Math.floor(Math.max(0, rawA.length - 44) / 6);
      const framesB = Math.floor(Math.max(0, rawB.length - 44) / 6);
      assert.ok(framesB > 20_000, 'track B must output audio');
      const aStartPeak = peak24(rawA, 0, 1024);
      const aTailPeak = peak24(rawA, framesA - 9600, 4800);
      const bStartPeak = peak24(rawB, 0, 1024); // first ~21 ms of B!
      const bTailPeak = peak24(rawB, framesB - 9600, 4800);
      assert.ok(aStartPeak > 0.20 && aStartPeak < 0.30, `D01: A 起播应为 0.25（实测 ${aStartPeak.toFixed(5)}）`);
      assert.ok(aTailPeak < 0.004, `D01: A 尾段应已降至 -40 dB（实测 ${aTailPeak.toFixed(5)}）`);
      assert.ok(bStartPeak < 0.004, `D01: B 首帧必须保持 -40 dB，绝不可反弹到 0.25（实测 ${bStartPeak.toFixed(5)}）`);
      assert.ok(bTailPeak < 0.004, `D01: B 后段必须保持 -40 dB（实测 ${bTailPeak.toFixed(5)}）`);
    }

    // ── D02: Pre-staging B must NEVER mutate A's auto-leveling context! ──
    const roon = new RoonAudioInputAdapter(logger);
    const coordinator = new AudioEngineCoordinator({
      binaryPath: null,
      dataDirectory: path.join(dir, 'coord-d02'),
      roon,
      logger,
    });
    const cfgD02 = coordinator.getSnapshot().config;
    cfgD02.output.pureDirect = false;
    cfgD02.volumeLeveling.enabled = true;
    cfgD02.volumeLeveling.mode = 'auto';
    cfgD02.volumeLeveling.targetLufs = -18;
    coordinator.updateConfig(cfgD02);

    // Album X (track A = -26 LUFS, loud track X2 = -7 LUFS -> album X ≈ -10 LUFS)
    // Album Y (track B = -26 LUFS, loud track Y2 = -7 LUFS -> album Y ≈ -10 LUFS)
    coordinator.loudnessStore.upsertTrack({
      trackKey: 'track:tA', albumKey: 'album:album x::artx', relativePath: 'X/a.flac',
      fileSignature: 'sA', integratedLufs: -26, truePeakDbtp: -10, sampleRateHz: 48000, durationMs: 180000, analyzedAt: new Date().toISOString(),
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: 'track:tX2', albumKey: 'album:album x::artx', relativePath: 'X/x2.flac',
      fileSignature: 'sX2', integratedLufs: -7, truePeakDbtp: -1, sampleRateHz: 48000, durationMs: 180000, analyzedAt: new Date().toISOString(),
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: 'track:tB', albumKey: 'album:album y::arty', relativePath: 'Y/b.flac',
      fileSignature: 'sB', integratedLufs: -26, truePeakDbtp: -10, sampleRateHz: 48000, durationMs: 180000, analyzedAt: new Date().toISOString(),
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: 'track:tY2', albumKey: 'album:album y::arty', relativePath: 'Y/y2.flac',
      fileSignature: 'sY2', integratedLufs: -7, truePeakDbtp: -1, sampleRateHz: 48000, durationMs: 180000, analyzedAt: new Date().toISOString(),
    });

    const reqA = {
      mediaUrl: 'http://127.0.0.1:38502/local-stream/a',
      iconUrl: '',
      metadata: { id: 'tA', title: 'Track A', artists: ['ArtX'], album: 'Album X', durationMs: 180000 },
      preferAlbumLeveling: false,
    };
    const reqBAlbum = {
      mediaUrl: 'http://127.0.0.1:38502/local-stream/b',
      iconUrl: '',
      metadata: { id: 'tB', title: 'Track B', artists: ['ArtY'], album: 'Album Y', durationMs: 180000 },
      preferAlbumLeveling: true, // Even if B itself belongs to a multi-track album slice, staging B MUST NOT mutate A!
    };
    const lvlAStart = coordinator.resolveTrackLevelingInfo(reqA, { isLiveUpdate: false, commitActiveContext: true }).levelingDb;
    assert.equal(lvlAStart, 8, 'A 单曲在跨专辑队列中应按单曲模式获得 +8 dB');

    // Stage B with commitActiveContext: false -> B gets album gain (~-8 dB), A live update MUST STAY +8 dB!
    const lvlBStaged = coordinator.resolveTrackLevelingInfo(reqBAlbum, { isLiveUpdate: false, commitActiveContext: false }).levelingDb;
    assert.ok(lvlBStaged < 0, `预排 B 自身按专辑模式计算应为负增益（实测 ${lvlBStaged}）`);

    const lvlAAfterStage = coordinator.resolveTrackLevelingInfo(reqA, { isLiveUpdate: true }).levelingDb;
    assert.equal(lvlAAfterStage, 8, 'D02: 预排 B 后调整 A 音量/EQ，A 的响度补偿必须仍为 +8 dB，绝不可跳变为 -8 dB');
    await coordinator.shutdown();

    // ── D03 (Native): Adapter promotes B on track_promoted & preserves pause() control ──
    const storeD03 = new AudioDspStore(path.join(dir, 'dsp-d03'));
    let listener: { onState?: (sid: string, st: 'preparing' | 'playing' | 'paused') => void; onTrackPromoted?: (f: string, t: string) => void; onEnded?: (sid: string) => void } = {};
    let pauseCount = 0;
    let queuedSid = '';
    const fakeDevices = [
      { uid: 'dac-1', zoneId: 'mousa-dac:dac-1', name: 'RME ADI-2', sampleRates: [48000], channels: 2, supportsHogMode: true, supportsIntegerMode: true, supportsDop: true, isDefault: true },
    ];
    const mockEngine = {
      isAvailable: () => true,
      addListener: (l: typeof listener) => { listener = l; return () => undefined; },
      queueNext: (cmd: { sessionId: string }) => { queuedSid = cmd.sessionId; return true; },
      cancelNext: () => true,
      updateQueuedLeveling: () => true,
      play: async () => true,
      pause: () => { pauseCount += 1; },
      stop: () => true,
      stopAndWait: async () => true,
      refreshDevices: async () => fakeDevices,
      getDevices: () => fakeDevices,
      setTelemetry: () => undefined,
      updateDsp: () => true,
      shutdown: async () => undefined,
    } as unknown as AudioEngineProcess;
    const nat = new NativeCoreAudioAdapter(mockEngine, storeD03);
    await nat.start();
    nat.selectZone('mousa-dac:dac-1');
    const promotedEvents: string[] = [];
    let endedCount = 0;
    nat.setGaplessAdvanceHandler((ev) => promotedEvents.push(ev.request.metadata.title));
    nat.setTerminalHandler(() => { endedCount += 1; });
    (nat as unknown as { activeSessionId: string }).activeSessionId = 'ca-A';
    (nat as unknown as { transportState: string }).transportState = 'playing';

    await nat.queueNext(reqBAlbum);
    assert.ok(queuedSid.startsWith('ca-next-'));
    listener.onTrackPromoted?.('ca-A', queuedSid);
    listener.onState?.(queuedSid, 'playing');
    assert.equal(nat.getState().transportState, 'playing', 'D03: 原生无缝接管后状态应为 playing');
    assert.deepEqual(promotedEvents, ['Track B'], 'D03: gaplessAdvanceHandler 应原子上报 Track B');
    assert.equal(endedCount, 0, 'D03: 无缝接管不应触发终态 ended 导致主队列二次起播');
    await nat.pause();
    assert.equal(pauseCount, 1, 'D03: 切到 B 后暂停必须实际送达引擎（非 0 次）');
    await nat.shutdown();

    // ── D03 (UPnP): Mock renderer switching TrackURI to B promotes B & reports Track B title ──
    const ifaces = networkInterfaces();
    let lanIp: string | null = null;
    for (const entries of Object.values(ifaces)) {
      for (const e of entries ?? []) {
        if (e.family === 'IPv4' && !e.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(e.address)) {
          lanIp = e.address;
          break;
        }
      }
      if (lanIp) break;
    }
    if (lanIp) {
      let currentTrackUri = 'http://127.0.0.1/old-a';
      let currentRelTime = '00:01:58';
      let stagedNextUri = '';
      const upnpServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const soapAction = String(req.headers.soapaction ?? '');
          if (soapAction.includes('SetAVTransportURI')) {
            const m = body.match(/<CurrentURI>([^<]*)<\/CurrentURI>/u);
            if (m) currentTrackUri = m[1]!;
            res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:SetAVTransportURIResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>');
          } else if (soapAction.includes('SetNextAVTransportURI')) {
            const m = body.match(/<NextURI>([^<]*)<\/NextURI>/u);
            if (m) stagedNextUri = m[1]!;
            res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:SetNextAVTransportURIResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>');
          } else if (soapAction.includes('GetTransportInfo')) {
            res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><CurrentTransportState>PLAYING</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus></u:GetTransportInfoResponse></s:Body></s:Envelope>');
          } else if (soapAction.includes('GetPositionInfo')) {
            res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetPositionInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><TrackDuration>00:03:00</TrackDuration><RelTime>${currentRelTime}</RelTime><TrackURI>${currentTrackUri}</TrackURI></u:GetPositionInfoResponse></s:Body></s:Envelope>`);
          } else {
            res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><OK/></s:Body></s:Envelope>');
          }
        });
      });
      await new Promise<void>((r) => upnpServer.listen(0, lanIp!, () => r()));
      const upnpPort = (upnpServer.address() as { port: number }).port;
      try {
        const upnpStore = new AudioDspStore(path.join(dir, 'upnp-d03'));
        upnpStore.upsertManualUpnpDevice({
          udn: 'uuid:n200-d03',
          friendlyName: 'Mock N200 D03',
          manufacturer: 'Aurender',
          modelName: 'N200',
          host: lanIp,
          port: upnpPort,
          locationUrl: `http://${lanIp}:${upnpPort}/desc.xml`,
          avTransportControlUrl: `http://${lanIp}:${upnpPort}/avt`,
          renderingControlUrl: `http://${lanIp}:${upnpPort}/rc`,
          supportsGapless: true,
          supportsDsd: false,
        });
        const upnpEngine = new AudioEngineProcess(null, logger);
        const upnp = new UpnpOutputAdapter(upnpEngine, upnpStore, logger);
        const upnpZoneId = upnp.listUpnpDevices()[0]!.zoneId;
        await upnp.selectZone(upnpZoneId);
        const observedTitles: string[] = [];
        const upnpPromoted: string[] = [];
        let upnpEnded = 0;
        upnp.setTimeHandler((ev) => {
          if (ev.nowPlaying?.title) observedTitles.push(ev.nowPlaying.title);
        });
        upnp.setGaplessAdvanceHandler((ev) => upnpPromoted.push(ev.request.metadata.title));
        upnp.setTerminalHandler(() => { upnpEnded += 1; });

        await upnp.play(reqA);
        const qOk = await upnp.queueNext(reqBAlbum);
        assert.equal(qOk, true);
        assert.ok(stagedNextUri.length > 0);
        // Simulate renderer seamlessly switching TrackURI to B and resetting RelTime to 00:00:01!
        currentTrackUri = stagedNextUri;
        currentRelTime = '00:00:01';
        // Wait for one poll tick (~1s)
        await new Promise((r) => setTimeout(r, 1_350));
        assert.deepEqual(upnpPromoted, ['Track B'], 'D03 UPnP: 检测到 TrackURI 切到 B 时必须触发一次无缝接管');
        assert.equal(observedTitles.at(-1), 'Track B', 'D03 UPnP: 轮询上报的当前曲目标题必须立即更新为 Track B');
        assert.equal(upnpEnded, 0, 'D03 UPnP: 无缝切歌不应触发终态终止事件');
        await upnp.shutdown();
      } finally {
        await new Promise<void>((r) => upnpServer.close(() => r()));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('家庭调音不会覆盖房间校正，原声直通不会清除卷积、微调或软件音量', () => {
  const dir = makeTmpDir('mb-tone-independent-');
  try {
    const store = new AudioDspStore(dir);
    const cfg = createDefaultAudioDspConfig();
    cfg.output.softwareVolumeDb = -38;
    cfg.output.pureDirect = false;
    cfg.peq.enabled = true;
    cfg.convolution.enabled = true;
    cfg.convolution.irFileId = 'test-ir';
    store.updateConfig(cfg);
    const direct = store.applyPreset('builtin-pure-direct');
    assert.deepEqual(direct, { ...cfg, output: { ...cfg.output, pureDirect: true } });
    const warm = store.applyPreset('builtin-livingroom-warm');
    assert.equal(warm?.output.softwareVolumeDb, -38);
    assert.deepEqual(warm?.convolution, cfg.convolution);
    cfg.roomCorrection = {
      enabled: true, bypassed: false, bypassReason: null, mode: 'bound_daily', bindingId: null,
      candidateId: null, designDigest: null, executionDigestsByRate: {}, fixedHeadroomDb: -4,
      leftBands: [], rightBands: [], verificationScope: 'none',
    };
    store.updateConfig(cfg);
    assert.equal(store.applyPreset('builtin-late-night'), null);
    assert.deepEqual(store.getConfig(), cfg);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getTrackLoudness 支持 mt:/lt:/track:/裸UUID 与 relativePath 回退查询', async () => {
  const dir = makeTmpDir('mb-track-loudness-');
  try {
    const logger = createLogger('error');
    const roon = new RoonAudioInputAdapter(logger);
    const coordinator = new AudioEngineCoordinator({ binaryPath: null, dataDirectory: dir, roon, logger });

    const dsfUuid = '73c90bfa-3be6-4a53-8c66-e3045d25b4e8';
    const relPath = '陈洁丽/陈洁丽 黄金时代 新曲+精华 2021 [SACDISO]/15 陈洁丽 - 天舆地.dsf';
    coordinator.loudnessStore.upsertTrack({
      trackKey: `track:${dsfUuid}`,
      albumKey: 'album:黄金时代 新曲+精华::陈洁丽',
      relativePath: relPath,
      fileSignature: 'sig-dsf',
      integratedLufs: -28.1121,
      truePeakDbtp: -13.7013,
      sampleRateHz: 2822400,
      durationMs: 240000,
      analyzedAt: new Date().toISOString(),
    });
    coordinator.loudnessStore.upsertTrack({
      trackKey: 'rel:legacy/track.wav',
      albumKey: 'album:legacy::artist',
      relativePath: 'legacy/track.wav',
      fileSignature: 'sig-rel',
      integratedLufs: -12.345,
      truePeakDbtp: -0.42,
      sampleRateHz: 44100,
      durationMs: 200000,
      analyzedAt: new Date().toISOString(),
    });

    const dsUuid = '11111111-1111-4111-8111-111111111111';
    const edUuid = '22222222-2222-4222-8222-222222222222';
    for (const id of [
      `mt:${dsUuid}:${dsfUuid}:abcdef0123456789`,
      `lt:${dsUuid}:${dsfUuid}:${edUuid}`,
      `track:${dsfUuid}`,
      dsfUuid,
    ]) {
      const res = coordinator.getTrackLoudness(id);
      assert.equal(res.found, true, id);
      assert.equal(res.integratedLufs, -28.11);
      assert.equal(res.truePeakDbtp, -13.7);
      assert.equal(res.albumIntegratedLufs, -28.11);
    }

    const byRel = coordinator.getTrackLoudness('33333333-3333-4333-8333-333333333333', 'legacy/track.wav');
    assert.equal(byRel.found, true);
    assert.equal(byRel.integratedLufs, -12.34);
    assert.equal(byRel.truePeakDbtp, -0.42);

    assert.deepEqual(coordinator.getTrackLoudness('44444444-4444-4444-8444-444444444444'), { found: false });
    await coordinator.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UpnpMediaServer 对未知时长 WAV 按 durationMs 补齐 Content-Length、静音补尾，并忽略下游断开误报', async () => {
  const { createConnection } = await import('node:net');
  const dir = makeTmpDir('mb-upnp-cl-');
  const logger = createLogger('error');
  try {
    let listener: { onError?: (sid: string, msg: string) => void } = {};
    let mode: 'patch-and-pad' | 'startup-error' = 'patch-and-pad';
    const fakeEngine = {
      isAvailable: () => true,
      addListener: (l: typeof listener) => {
        listener = l;
        return () => {
          if (listener === l) listener = {};
        };
      },
      play: async (cmd: { sessionId: string; lpcmPort?: number; lpcmStreamId?: string }) => {
        if (mode === 'startup-error') {
          setTimeout(() => listener.onError?.(cmd.sessionId, 'AudioToolbox 无法识别该音频容器'), 10);
          return true;
        }
        const sock = createConnection({ host: '127.0.0.1', port: cmd.lpcmPort! }, () => {
          const sr = 44100;
          const unknownDataBytes = 2_147_483_388; // LpcmStreamOutput kAlignedStreamingWavBytes
          const hdr = Buffer.alloc(44);
          hdr.write('RIFF', 0, 'ascii');
          hdr.writeUInt32LE(unknownDataBytes + 36, 4);
          hdr.write('WAVE', 8, 'ascii');
          hdr.write('fmt ', 12, 'ascii');
          hdr.writeUInt32LE(16, 16);
          hdr.writeUInt16LE(1, 20);
          hdr.writeUInt16LE(2, 22);
          hdr.writeUInt32LE(sr, 24);
          hdr.writeUInt32LE(sr * 6, 28);
          hdr.writeUInt16LE(6, 32);
          hdr.writeUInt16LE(24, 34);
          hdr.write('data', 36, 'ascii');
          hdr.writeUInt32LE(unknownDataBytes, 40);
          // Send 1.0s duration metadata -> expected 44100*6 = 264600 bytes; send 120 bytes fewer to test silence padding!
          const pcm = Buffer.alloc(44100 * 6 - 120, 0x11);
          sock.write(`MOUSA-LPCM-V1 ${cmd.lpcmStreamId} ${sr} 24 2\n`);
          sock.write(hdr);
          sock.end(pcm);
        });
        return true;
      },
      stop: () => undefined,
      setTelemetry: () => undefined,
      getTelemetry: () => ({ state: 'idle' }),
      shutdown: async () => undefined,
    } as unknown as AudioEngineProcess;

    const mediaServer = new UpnpMediaServer(fakeEngine, logger);
    await mediaServer.ensureListeningForPeer('127.0.0.1');
    try {
      const { publicUrl } = mediaServer.registerStream({
        peerIp: '127.0.0.1',
        mode: 'dsp-wav',
        sourceLoopbackUrl: 'http://127.0.0.1:1/unused.ape',
        formatHint: 'ape',
        mimeType: 'audio/wav',
        durationMs: 1_000,
        dspConfig: createDefaultAudioDspConfig(),
        effectiveLevelingDb: 0,
        resolvedIrPath: null,
        sessionId: 'sess-ape-cl',
      });
      const res = await fetch(publicUrl);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String(44 + 44100 * 6));
      assert.equal(res.headers.get('accept-ranges'), null);
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(body.length, 44 + 44100 * 6);
      assert.equal(body.readUInt32LE(40), 44100 * 6);
      assert.equal(body.readUInt32LE(4), 44100 * 6 + 36);
      // Trailing 120 bytes must be zero-padded digital silence
      assert.ok(body.subarray(body.length - 120).every((b) => b === 0));

      // Startup decode failure before WAV header must return 502 cleanly
      mode = 'startup-error';
      const { publicUrl: errUrl } = mediaServer.registerStream({
        peerIp: '127.0.0.1',
        mode: 'dsp-wav',
        sourceLoopbackUrl: 'http://127.0.0.1:1/broken.flac',
        formatHint: 'flac',
        mimeType: 'audio/wav',
        durationMs: 1_000,
        dspConfig: createDefaultAudioDspConfig(),
        effectiveLevelingDb: 0,
        resolvedIrPath: null,
        sessionId: 'sess-broken',
      });
      const errRes = await fetch(errUrl);
      assert.equal(errRes.status, 502);
    } finally {
      await mediaServer.shutdown();
    }

    // UpnpOutputAdapter.handleEngineError must ignore downstream disconnect while honoring real decode errors
    let adapterListener: { onError?: (sid: string, msg: string) => void } = {};
    const adapterEngine = {
      isAvailable: () => true,
      addListener: (l: typeof adapterListener) => { adapterListener = l; return () => undefined; },
      stop: () => undefined,
      setTelemetry: () => undefined,
      getTelemetry: () => ({ state: 'playing' }),
      shutdown: async () => undefined,
    } as unknown as AudioEngineProcess;
    const store = new AudioDspStore(path.join(dir, 'dsp'));
    const upnp = new UpnpOutputAdapter(adapterEngine, store, logger);
    const terminals: string[] = [];
    upnp.setTerminalHandler((r) => terminals.push(r));
    (upnp as unknown as { activeSessionId: string }).activeSessionId = 'upnp-sess-1';
    (upnp as unknown as { transportState: string }).transportState = 'playing';

    adapterListener.onError?.('upnp-sess-1', 'UPnP 音频流下游已断开');
    assert.deepEqual(terminals, [], '下游 HTTP 断开不得立即触发 media_error');
    assert.equal((upnp as unknown as { activeSessionId?: string }).activeSessionId, 'upnp-sess-1');

    adapterListener.onError?.('upnp-sess-1', 'AudioToolbox 无法识别该音频容器');
    assert.deepEqual(terminals, ['media_error'], '真实解码失败必须立即触发 media_error');
    await upnp.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UpnpMediaServer dsp-flac 实机原生 24-bit 88.2kHz 无损 FLAC 推流端到端零失真 & dsp-wav Range:bytes=44- 对齐保护', async () => {
  const dir = makeTmpDir('mb-upnp-flac-e2e-');
  const logger = createLogger('error');
  const binPath = path.resolve(
    process.cwd(),
    '../../apps/desktop/native/audio-engine/darwin-arm64/bin/mousa-audio-engine',
  );
  const srcWav = makeSyntheticStereoWav(88200, 1.0, 0.4, 440);
  const srcServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(srcWav.length) });
    res.end(srcWav);
  });
  await new Promise<void>((resolve) => srcServer.listen(0, '127.0.0.1', () => resolve()));
  const srcAddr = srcServer.address();
  const srcPort = typeof srcAddr === 'object' && srcAddr ? srcAddr.port : 0;

  const engine = new AudioEngineProcess(binPath, logger);
  const mediaServer = new UpnpMediaServer(engine, logger);
  await mediaServer.ensureListeningForPeer('127.0.0.1');

  try {
    const dspCfg = createDefaultAudioDspConfig();
    dspCfg.output.pureDirect = false;
    dspCfg.studioTone = {
      ...createDefaultAudioStudioToneConfig(false),
      clearBass: 2.0,
      airAmount: 0.2,
    };
    assert.equal(isAudioDspConfig(dspCfg), true);

    const { publicUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-flac',
      sourceLoopbackUrl: `http://127.0.0.1:${srcPort}/sine88200.wav`,
      formatHint: 'wav',
      mimeType: 'audio/flac',
      durationMs: 1_000,
      dspConfig: dspCfg,
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'sess-flac-e2e',
    });

    const headRes = await fetch(publicUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'audio/flac');

    const res = await fetch(publicUrl);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/flac');
    const flacBuf = Buffer.from(await res.arrayBuffer());
    assert.equal(flacBuf.subarray(0, 4).toString('ascii'), 'fLaC');
    // STREAMINFO must be intact and patched with totalSamples = 88200
    const flacPath = path.join(dir, 'out.flac');
    const decWavPath = path.join(dir, 'dec.wav');
    writeFileSync(flacPath, flacBuf);
    execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI24', flacPath, decWavPath]);
    const decWav = readFileSync(decWavPath);
    assert.equal(decWav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(decWav.readUInt32LE(24), 88200, 'FLAC 解码采样率必须为 88200 Hz');
    assert.equal(decWav.readUInt16LE(34), 24, 'FLAC 解码位深必须为 24-bit');
    // Verify clean audio signal (no clipping, no full-scale white noise burst)
    const dataOffset = decWav.indexOf(Buffer.from('data')) + 8;
    const frameCount = Math.floor((decWav.length - dataOffset) / 6);
    assert.ok(frameCount >= 80000, `Expected ~88200 frames, got ${frameCount}`);
    let peak = 0;
    let maxStep = 0;
    let prev = 0;
    for (let i = 0; i < frameCount; i++) {
      const off = dataOffset + i * 6;
      let v = decWav[off]! | (decWav[off + 1]! << 8) | (decWav[off + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff;
      const f = v / 8388608;
      peak = Math.max(peak, Math.abs(f));
      if (i > 0) maxStep = Math.max(maxStep, Math.abs(f - prev));
      prev = f;
    }
    assert.ok(peak > 0.25 && peak <= 0.99, `Unexpected peak ${peak}`);
    // 440Hz sine @ 88.2kHz has tiny per-sample delta (~0.02); static/buzz has huge delta (>0.5)
    assert.ok(maxStep < 0.15, `Detected sample discontinuity / buzz: maxStep=${maxStep}`);

    // Defense-in-depth: dsp-wav Range: bytes=44- must strip the 44-byte RIFF header cleanly (206 Partial Content)
    const { publicUrl: wavUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-wav',
      sourceLoopbackUrl: `http://127.0.0.1:${srcPort}/sine88200.wav`,
      formatHint: 'wav',
      mimeType: 'audio/wav',
      durationMs: 1_000,
      dspConfig: createDefaultAudioDspConfig(),
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'sess-wav-range',
    });
    const rangeRes = await fetch(wavUrl, { headers: { Range: 'bytes=44-' } });
    assert.equal(rangeRes.status, 206);
    assert.match(rangeRes.headers.get('content-range') ?? '', /^bytes 44-/);
    const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBody.length % 6, 0, '24-bit stereo PCM body must stay 6-byte frame-aligned');
    assert.notEqual(rangeBody.subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    await mediaServer.shutdown();
    await engine.shutdown();
    await new Promise<void>((resolve) => srcServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AudioDspStore 与 serializeDspForNative 正确处理 studioTone、原声直通独立响度与 A/B 不落盘', () => {
  const dir = makeTmpDir('mb-studio-tone-store-');
  try {
    const store = new AudioDspStore(dir);
    const cfg = createDefaultAudioDspConfig();
    cfg.output.pureDirect = true;
    cfg.volumeLeveling.enabled = true;
    cfg.studioTone = {
      ...createDefaultAudioStudioToneConfig(true),
      comparingOriginal: true,
      clearBass: 3.5,
    };
    store.updateConfig(cfg);

    // Reload from disk: comparingOriginal MUST NOT persist across restarts
    const reloaded = new AudioDspStore(dir);
    const diskCfg = reloaded.getConfig();
    assert.equal(diskCfg.studioTone?.comparingOriginal, false);
    assert.equal(diskCfg.studioTone?.clearBass, 3.5);

    // serializeDspForNative keeps volumeLevelingGainDb active even when studioTone.directSource=true
    const serialized = serializeDspForNative(cfg, -4.2, null) as Record<string, unknown>;
    assert.equal(serialized.volumeLevelingEnabled, true);
    assert.equal(serialized.volumeLevelingGainDb, -4.2);
    assert.ok(serialized.studioTone && typeof serialized.studioTone === 'object');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UPnP dsp-flac 1.0x 实时限速让曲中动态修改 64-bit DSP 立即在后半段生效且零断流', async () => {
  const dir = makeTmpDir('mb-upnp-live-dsp-');
  const logger = createLogger('error');
  const binPath = path.resolve(
    process.cwd(),
    '../../apps/desktop/native/audio-engine/darwin-arm64/bin/mousa-audio-engine',
  );
  // 2.8s 88.2kHz 62Hz sine (lead buffer is 1.5s => paced over ~1.3s so mid-stream updateDsp alters the second half!)
  const srcWav = makeSyntheticStereoWav(88200, 2.8, 0.2, 62);
  const srcServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(srcWav.length) });
    res.end(srcWav);
  });
  await new Promise<void>((resolve) => srcServer.listen(0, '127.0.0.1', () => resolve()));
  const srcAddr = srcServer.address();
  const srcPort = typeof srcAddr === 'object' && srcAddr ? srcAddr.port : 0;

  const engine = new AudioEngineProcess(binPath, logger);
  const mediaServer = new UpnpMediaServer(engine, logger);
  await mediaServer.ensureListeningForPeer('127.0.0.1');

  try {
    const flatCfg = createDefaultAudioDspConfig();
    flatCfg.output.pureDirect = false;
    flatCfg.studioTone = createDefaultAudioStudioToneConfig(false);

    const { publicUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-flac',
      sourceLoopbackUrl: `http://127.0.0.1:${srcPort}/bass62.wav`,
      formatHint: 'wav',
      mimeType: 'audio/flac',
      durationMs: 2_800,
      dspConfig: flatCfg,
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'sess-live-dsp-pace',
    });

    const t0 = Date.now();
    // Apply +10 dB @ 62 Hz mid-stream (at 250ms while paced stream is still actively running!)
    const boostTimer = setTimeout(() => {
      const boosted = structuredClone(flatCfg);
      const tone = boosted.studioTone!;
      tone.bands = tone.bands.map((band, index) => index === 1 ? { ...band, gainDb: 10.0 } : band);
      engine.updateDsp(boosted, 0, null);
    }, 250);

    const res = await fetch(publicUrl);
    assert.equal(res.status, 200);
    const flacBuf = Buffer.from(await res.arrayBuffer());
    clearTimeout(boostTimer);
    const elapsedMs = Date.now() - t0;
    // 2.8s track with 1.5s lead buffer MUST take >= 900ms (proving 1.0x real-time pacing, NOT instant 50ms dump!)
    assert.ok(elapsedMs >= 900, `Expected real-time paced stream >= 900ms, got ${elapsedMs}ms`);

    const flacPath = path.join(dir, 'paced.flac');
    const decPath = path.join(dir, 'paced.wav');
    writeFileSync(flacPath, flacBuf);
    execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI24', flacPath, decPath]);
    const dec = readFileSync(decPath);
    const dataOff = dec.indexOf(Buffer.from('data')) + 8;
    const totalFrames = Math.floor((dec.length - dataOff) / 6);
    assert.ok(totalFrames > 220_000);

    const rmsWindow = (startFrame: number, endFrame: number): number => {
      let sum = 0;
      const n = Math.max(1, endFrame - startFrame);
      for (let i = startFrame; i < endFrame; i++) {
        const off = dataOff + i * 6;
        let v = dec[off]! | (dec[off + 1]! << 8) | (dec[off + 2]! << 16);
        if (v & 0x800000) v |= ~0xffffff;
        const f = v / 8388608;
        sum += f * f;
      }
      return Math.sqrt(sum / n);
    };
    const earlyRms = rmsWindow(10_000, 60_000);       // first 0.7s (before live boost)
    const lateRms = rmsWindow(totalFrames - 50_000, totalFrames - 5_000); // last 0.5s (after +10dB live boost!)
    const gainDb = 20 * Math.log10(lateRms / Math.max(1e-9, earlyRms));
    assert.ok(gainDb > 6.0, `Live mid-stream +10dB @ 62Hz boost must be clearly audible (>6dB), got ${gainDb.toFixed(2)} dB`);
  } finally {
    await mediaServer.shutdown();
    await engine.shutdown();
    await new Promise<void>((resolve) => srcServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UPnP 整曲预缓存 (full_cache) 全速灌流、曲中零断流切换发烧静默，且切回源直出保持本地租约不掉线', async () => {
  const dir = makeTmpDir('mousa-upnp-cache-');
  const logger = createLogger('error');
  const binPath = path.resolve(
    process.cwd(),
    '../../apps/desktop/native/audio-engine/darwin-arm64/bin/mousa-audio-engine',
  );
  const srcWav = makeSyntheticStereoWav(88200, 2.8, 0.2, 62);
  const srcServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(srcWav.length) });
    res.end(srcWav);
  });
  await new Promise<void>((resolve) => srcServer.listen(0, '127.0.0.1', () => resolve()));
  const srcAddr = srcServer.address();
  const srcPort = typeof srcAddr === 'object' && srcAddr ? srcAddr.port : 0;

  const engine = new AudioEngineProcess(binPath, logger);
  const mediaServer = new UpnpMediaServer(engine, logger);
  await mediaServer.ensureListeningForPeer('127.0.0.1');

  try {
    // 1. full_cache burst mode completes 2.8s 88.2kHz DSP FLAC in < 600ms (no 1.0x sleep!)
    const cacheCfg = createDefaultAudioDspConfig();
    cacheCfg.output.pureDirect = false;
    cacheCfg.output.upnpStreamingMode = 'full_cache';
    cacheCfg.studioTone = createDefaultAudioStudioToneConfig(false);
    cacheCfg.studioTone.bands = cacheCfg.studioTone.bands.map((band, index) => index === 1 ? { ...band, gainDb: 6.0 } : band);

    const { publicUrl: burstUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-flac',
      sourceLoopbackUrl: `http://127.0.0.1:${srcPort}/burst.wav`,
      formatHint: 'wav',
      mimeType: 'audio/flac',
      durationMs: 2_800,
      dspConfig: cacheCfg,
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'sess-full-cache-burst',
    });

    const tBurst = Date.now();
    const resBurst = await fetch(burstUrl);
    assert.equal(resBurst.status, 200);
    const burstBuf = Buffer.from(await resBurst.arrayBuffer());
    const burstElapsedMs = Date.now() - tBurst;
    assert.equal(burstBuf.subarray(0, 4).toString('ascii'), 'fLaC');
    assert.ok(burstElapsedMs < 650, `full_cache burst must finish rapidly (<650ms), got ${burstElapsedMs}ms`);
    assert.equal(mediaServer.hasActiveDspStream('sess-full-cache-burst'), false);

    // 2. Live zero-gap transition realtime_tune -> full_cache immediately un-paces the active stream!
    const liveCfg = createDefaultAudioDspConfig();
    liveCfg.output.pureDirect = false;
    liveCfg.output.upnpStreamingMode = 'realtime_tune';
    liveCfg.studioTone = createDefaultAudioStudioToneConfig(false);

    const { publicUrl: flipUrl } = mediaServer.registerStream({
      peerIp: '127.0.0.1',
      mode: 'dsp-flac',
      sourceLoopbackUrl: `http://127.0.0.1:${srcPort}/flip.wav`,
      formatHint: 'wav',
      mimeType: 'audio/flac',
      durationMs: 2_800,
      dspConfig: liveCfg,
      effectiveLevelingDb: 0,
      resolvedIrPath: null,
      sessionId: 'sess-live-to-cache',
    });

    const tFlip = Date.now();
    const flipTimer = setTimeout(() => {
      const switched = structuredClone(liveCfg);
      switched.output.upnpStreamingMode = 'full_cache';
      engine.updateDsp(switched, 0, null);
    }, 180);
    const resFlip = await fetch(flipUrl);
    assert.equal(resFlip.status, 200);
    const flipBuf = Buffer.from(await resFlip.arrayBuffer());
    clearTimeout(flipTimer);
    const flipElapsedMs = Date.now() - tFlip;
    assert.equal(flipBuf.subarray(0, 4).toString('ascii'), 'fLaC');
    assert.ok(flipElapsedMs < 800, `Switching realtime_tune -> full_cache mid-stream must burst-finish (<800ms), got ${flipElapsedMs}ms`);
    assert.ok(flipBuf.length > 50_000);

    // 3. UpnpOutputAdapter switching dsp-flac -> Direct Source passthrough:
    //    - preserves local file AssetLease isConfirmed() === true across reopen
    //    - sends clean Stop -> SetAVTransportURI -> Play -> (after PLAYING) Seek
    //    - emits updated direct passthrough telemetry without dropping playback!
    const { networkInterfaces } = await import('node:os');
    let lanIp: string | null = null;
    for (const addrs of Object.values(networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family === 'IPv4' && !a.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(a.address)) {
          lanIp = a.address;
          break;
        }
      }
      if (lanIp) break;
    }
    if (lanIp) {
      const soapLog: string[] = [];
      let curUri = '';
      let state: 'STOPPED' | 'PLAYING' = 'STOPPED';
      const upnpServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const action = String(req.headers.soapaction ?? '').split('#')[1]?.replace(/"/gu, '') ?? 'Unknown';
          if (action !== 'GetTransportInfo' && action !== 'GetPositionInfo') {
            soapLog.push(action);
          }
          if (action === 'Stop') {
            state = 'STOPPED';
          } else if (action === 'SetAVTransportURI') {
            const m = body.match(/<CurrentURI>([^<]*)<\/CurrentURI>/u);
            if (m) curUri = m[1]!;
          } else if (action === 'Play') {
            state = 'PLAYING';
          }
          res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
          if (action === 'GetTransportInfo') {
            res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><CurrentTransportState>${state}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus></u:GetTransportInfoResponse></s:Body></s:Envelope>`);
          } else if (action === 'GetPositionInfo') {
            res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetPositionInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><TrackDuration>00:05:34</TrackDuration><RelTime>00:00:08</RelTime><TrackURI>${curUri}</TrackURI></u:GetPositionInfoResponse></s:Body></s:Envelope>`);
          } else {
            res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><OK/></s:Body></s:Envelope>');
          }
        });
      });
      await new Promise<void>((r) => upnpServer.listen(0, lanIp!, () => r()));
      const upnpPort = (upnpServer.address() as { port: number }).port;
      const upnpStore = new AudioDspStore(path.join(dir, 'upnp-direct-switch'));
      const initCfg = createDefaultAudioDspConfig();
      initCfg.output.pureDirect = false;
      initCfg.studioTone = createDefaultAudioStudioToneConfig(false);
      upnpStore.updateConfig(initCfg);
      upnpStore.upsertManualUpnpDevice({
        udn: 'uuid:n200-direct-switch',
        friendlyName: 'Mock N200 DirectSwitch',
        manufacturer: 'Aurender',
        modelName: 'N200',
        host: lanIp,
        port: upnpPort,
        locationUrl: `http://${lanIp}:${upnpPort}/desc.xml`,
        avTransportControlUrl: `http://${lanIp}:${upnpPort}/avt`,
        renderingControlUrl: null,
        supportsGapless: true,
        supportsDsd: true,
      });
      const upnp = new UpnpOutputAdapter(engine, upnpStore, logger);
      try {
        const zoneId = upnp.listUpnpDevices()[0]!.zoneId;
        await upnp.selectZone(zoneId);
        let sessionCheck: (() => boolean) | undefined;
        let lastOutputFormat = '';
        upnp.setTelemetryHandler((t) => { lastOutputFormat = t.outputFormat ?? ''; });
        await upnp.play({
          mediaUrl: `http://127.0.0.1:${srcPort}/track.dsf`,
          iconUrl: '',
          formatHint: 'dsf',
          metadata: { id: 'dsf-1', title: '天舆地', artists: ['陈洁丽'], album: '黄金时代', durationMs: 334_000 },
          onLocalSession: (obs) => {
            if (obs.event === 'SESSION') sessionCheck = obs.isConfirmed;
          },
        });
        assert.equal(sessionCheck?.(), true, '初始起播后本地租约会话必须已确认');
        // Wait 1 poll tick so positionMs updates to 8000ms
        await new Promise((r) => setTimeout(r, 1_150));
        soapLog.length = 0;

        // Toggle Direct Source ON -> triggers dsp-flac -> passthrough (.dsf) reopen
        const directCfg = structuredClone(initCfg);
        directCfg.output.pureDirect = true;
        directCfg.studioTone = createDefaultAudioStudioToneConfig(true);
        upnpStore.updateConfig(directCfg);
        upnp.pushLiveDspUpdate(directCfg);
        await new Promise((r) => setTimeout(r, 600));

        assert.equal(sessionCheck?.(), true, '切到源直出重建流后，本地文件租约 isConfirmed() 必须保持为 true 绝不掉线');
        assert.ok(curUri.endsWith('.dsf'), `切到源直出后 TrackURI 应切换为原样 .dsf 直传（实测 ${curUri}）`);
        assert.deepEqual(
          soapLog.slice(0, 4),
          ['Stop', 'SetAVTransportURI', 'Play', 'Seek'],
          `切到源直出必须按 Stop -> SetAVTransportURI -> Play -> Seek 顺序执行（实测 ${JSON.stringify(soapLog)}）`,
        );
        assert.ok(lastOutputFormat.includes('原样无损直传'), `切到源直出后遥测应刷新为原样无损直传（实测 ${lastOutputFormat}）`);
        await upnp.shutdown();
      } finally {
        await new Promise<void>((r) => upnpServer.close(() => r()));
      }
    }
  } finally {
    await mediaServer.shutdown();
    await engine.shutdown();
    await new Promise<void>((resolve) => srcServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UPnP mid-PLAYING track switch clears NextURI & sends Stop before SetAVTransportURI (even on strict N200 renderer)', async () => {
  const { networkInterfaces } = await import('node:os');
  let lanIp: string | null = null;
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(a.address)) {
        lanIp = a.address;
        break;
      }
    }
    if (lanIp) break;
  }
  if (!lanIp) return;

  const dir = makeTmpDir('mousa-upnp-switch-');
  const soapLog: string[] = [];
  let state: 'STOPPED' | 'PLAYING' = 'STOPPED';
  let curUri = '';
  let nextUri = '';

  const upnpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const action = String(req.headers.soapaction ?? '').split('#')[1]?.replace(/"/gu, '') ?? 'Unknown';
      if (action !== 'GetTransportInfo' && action !== 'GetPositionInfo') {
        soapLog.push(action);
      }
      // Strict Aurender N200 rule: reject SetAVTransportURI if transport is still PLAYING!
      if (action === 'SetAVTransportURI' && state === 'PLAYING') {
        res.writeHead(500, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultstring>UPnPError 701 Transition not available</faultstring></s:Fault></s:Body></s:Envelope>');
        return;
      }
      if (action === 'Stop') {
        state = 'STOPPED';
      } else if (action === 'SetAVTransportURI') {
        const m = body.match(/<CurrentURI>([^<]*)<\/CurrentURI>/u);
        if (m) curUri = m[1]!;
      } else if (action === 'SetNextAVTransportURI') {
        const m = body.match(/<NextURI>([^<]*)<\/NextURI>/u);
        nextUri = m ? m[1]! : '';
      } else if (action === 'Play') {
        state = 'PLAYING';
      }
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      if (action === 'GetTransportInfo') {
        res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><CurrentTransportState>${state}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus></u:GetTransportInfoResponse></s:Body></s:Envelope>`);
      } else if (action === 'GetPositionInfo') {
        res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetPositionInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><TrackDuration>00:03:00</TrackDuration><RelTime>00:00:25</RelTime><TrackURI>${curUri}</TrackURI></u:GetPositionInfoResponse></s:Body></s:Envelope>`);
      } else {
        res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><OK/></s:Body></s:Envelope>');
      }
    });
  });

  await new Promise<void>((r) => upnpServer.listen(0, lanIp!, () => r()));
  const upnpPort = (upnpServer.address() as { port: number }).port;
  const logger = createLogger('error');
  const store = new AudioDspStore(path.join(dir, 'store'));
  store.upsertManualUpnpDevice({
    udn: 'uuid:n200-strict-switch',
    friendlyName: 'Strict N200',
    manufacturer: 'Aurender',
    modelName: 'N200',
    host: lanIp,
    port: upnpPort,
    locationUrl: `http://${lanIp}:${upnpPort}/desc.xml`,
    avTransportControlUrl: `http://${lanIp}:${upnpPort}/avt`,
    renderingControlUrl: null,
    supportsGapless: true,
    supportsDsd: true,
  });

  const engine = new AudioEngineProcess(null, logger);
  const upnp = new UpnpOutputAdapter(engine, store, logger);
  try {
    const zoneId = upnp.listUpnpDevices()[0]!.zoneId;
    upnp.selectZone(zoneId);

    // 1. Start Track A and pre-stage Track B as NextURI
    await upnp.play({
      mediaUrl: 'http://127.0.0.1:9999/local-a.flac',
      iconUrl: '',
      formatHint: 'flac',
      metadata: { id: 'a', title: 'Track A', artists: ['Artist A'], album: 'Album A', durationMs: 180_000 },
    });
    const queued = await upnp.queueNext({
      mediaUrl: 'http://127.0.0.1:9999/local-b.flac',
      iconUrl: '',
      formatHint: 'flac',
      metadata: { id: 'b', title: 'Track B', artists: ['Artist B'], album: 'Album A', durationMs: 180_000 },
    });
    assert.equal(queued, true);
    assert.ok(nextUri.length > 0, 'NextURI 应已预排');

    // 2. Switch directly to Track C while PLAYING (without calling stop() first!)
    soapLog.length = 0;
    await upnp.play({
      mediaUrl: 'http://127.0.0.1:9999/netease-c.flac',
      iconUrl: '',
      formatHint: 'flac',
      metadata: { id: 'c', title: 'Track C', artists: ['Artist C'], album: 'Album C', durationMs: 210_000 },
    });
    assert.equal(nextUri, '', '切歌前必须清空旧的 NextURI');
    assert.deepEqual(
      soapLog,
      ['SetNextAVTransportURI', 'Stop', 'SetAVTransportURI', 'Play'],
      `播中直切必须先清 NextURI 再 Stop -> SetAVTransportURI -> Play（实测 ${JSON.stringify(soapLog)}）`,
    );
    assert.equal(state, 'PLAYING');

    // 3. Call stop() while Track D is staged -> clears NextURI + sends Stop
    await upnp.queueNext({
      mediaUrl: 'http://127.0.0.1:9999/netease-d.flac',
      iconUrl: '',
      formatHint: 'flac',
      metadata: { id: 'd', title: 'Track D', artists: ['Artist D'], album: 'Album C', durationMs: 210_000 },
    });
    soapLog.length = 0;
    await upnp.stop();
    assert.equal(nextUri, '', 'stop() 必须同步清空远端 NextURI');
    assert.deepEqual(
      soapLog,
      ['SetNextAVTransportURI', 'Stop'],
      `stop() 必须先清 NextURI 再 Stop（实测 ${JSON.stringify(soapLog)}）`,
    );

    // 4. Simulate renderer externally PLAYING (e.g. Aurender Conductor) -> play() auto-recovers via Stop + retry!
    state = 'PLAYING';
    soapLog.length = 0;
    await upnp.play({
      mediaUrl: 'http://127.0.0.1:9999/netease-e.flac',
      iconUrl: '',
      formatHint: 'flac',
      metadata: { id: 'e', title: 'Track E', artists: ['Artist E'], album: 'Album E', durationMs: 200_000 },
    });
    assert.deepEqual(
      soapLog,
      ['SetAVTransportURI', 'Stop', 'SetAVTransportURI', 'Play'],
      `外部占播时应自动补 Stop 并重试切歌成功（实测 ${JSON.stringify(soapLog)}）`,
    );
    assert.equal(state, 'PLAYING');
  } finally {
    await upnp.shutdown();
    upnpServer.closeAllConnections?.();
    await new Promise<void>((r) => upnpServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
