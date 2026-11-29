import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureMobileTailscaleAddress, detectMobileTailscaleAddress } from '../src/main/mobile-tailscale-address.js';

const local = ['127.0.0.1', '10.99.0.1', '100.100.100.10'];
const running = { BackendState: 'Running', Self: { TailscaleIPs: ['fd7a:115c:a1e0::1', '100.100.100.10'] },
  AuthURL: 'https://invalid.example/synthetic-only', Peer: { synthetic: { HostName: 'not-returned' } } };

test('Tailscale prerequisite projection returns only an actual Self CGNAT IPv4, not peers or account data', () => {
  assert.equal(captureMobileTailscaleAddress(running, local), '100.100.100.10');
  assert.equal(captureMobileTailscaleAddress({ ...running, BackendState: 'NeedsLogin' }, local), null);
  assert.equal(captureMobileTailscaleAddress(running, ['127.0.0.1', '10.99.0.1']), null);
  assert.equal(captureMobileTailscaleAddress({ BackendState: 'Running', Self: { TailscaleIPs: ['10.99.0.1', '127.0.0.1', '100.63.255.255', '100.128.0.1'] } }, local), null);
});

test('Tailscale prerequisite projection rejects malformed, sparse, accessor and oversized address evidence without invoking getters', () => {
  let reads = 0;
  const accessor = { BackendState: 'Running', get Self() { reads++; return running.Self; } };
  const addresses = ['100.100.100.10']; Object.defineProperty(addresses, '0', { enumerable: true, get() { reads++; return '100.100.100.10'; } });
  for (const value of [null, [], {}, accessor, { BackendState: 'Running', Self: { TailscaleIPs: addresses } },
    { BackendState: 'Running', Self: { TailscaleIPs: new Array(2) } },
    { BackendState: 'Running', Self: { TailscaleIPs: new Array(17).fill('100.100.100.10') } }]) {
    assert.equal(captureMobileTailscaleAddress(value, local), null);
  }
  assert.equal(reads, 0);
});

test('Tailscale prerequisite probe has no subprocess reason when the OS has no CGNAT interface', async () => {
  assert.equal(await detectMobileTailscaleAddress(['127.0.0.1', '10.99.0.1']), null);
});

test('Tailscale prerequisite probe passes TAILSCALE_BE_CLI=1 so GUI-bundled macOS binary runs in CLI mode', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mousa-ts-cli-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const script = path.join(dir, 'tailscale-stub');
  await writeFile(script, [
    '#!/bin/sh',
    'if [ "$TAILSCALE_BE_CLI" != "1" ]; then exit 2; fi',
    'if [ "$1" = "status" ] && [ "$2" = "--json" ]; then',
    '  printf \'{"BackendState":"Running","Self":{"TailscaleIPs":["100.100.100.10"]}}\'',
    '  exit 0',
    'fi',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o700 });
  await chmod(script, 0o700);
  const found = await detectMobileTailscaleAddress(['127.0.0.1', '100.100.100.10'], { candidates: [script] });
  assert.equal(found, '100.100.100.10');
});
