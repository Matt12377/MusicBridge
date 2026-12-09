import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAudioDspConfig } from '@music-bridge/contracts';
import { AudioEngineCoordinator } from '../src/audio-engine/coordinator.js';
import { AudioDspStore } from '../src/audio-engine/dsp-store.js';
import { AudioEngineProcess } from '../src/audio-engine/engine-process.js';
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
    const streamed = Buffer.from(await response.arrayBuffer());
    assert.equal(streamed.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(streamed.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(streamed.readUInt16LE(34), 24); // 24-bit output!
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
    const logger = createLogger('silent');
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
    initCfg.volumeLeveling.maxBoostDb = 12;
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
    lvlCfg.volumeLeveling.maxBoostDb = 12;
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

    const logger = createLogger('silent');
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
  const logger = createLogger({ level: 'error' });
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
