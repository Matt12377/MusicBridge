import dgram from 'node:dgram';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { isStrictPrivateLanIpv4 } from '@music-bridge/contracts';
import type { StoredManualUpnpDevice } from '../audio-engine/dsp-store.js';

export interface DiscoveredUpnpRenderer extends StoredManualUpnpDevice {
  manual: boolean;
  online: boolean;
}

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;

export function isPrivateIpv4(ip: string): boolean {
  return isStrictPrivateLanIpv4(ip);
}

export function listLocalPrivateLanIpv4s(): string[] {
  const ifaces = networkInterfaces();
  const addrs: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && isPrivateIpv4(info.address)) {
        addrs.push(info.address);
      }
    }
  }
  return [...new Set(addrs)];
}

export function findLocalLanIpv4ForPeer(peerIp: string): string | null {
  const peerParts = peerIp.split('.').map(Number);
  if (peerParts.length !== 4) return null;
  const ifaces = networkInterfaces();
  let fallback: string | null = null;

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal || !isPrivateIpv4(info.address)) continue;
      if (!fallback) fallback = info.address;
      const addrParts = info.address.split('.').map(Number);
      const maskParts = info.netmask.split('.').map(Number);
      if (addrParts.length === 4 && maskParts.length === 4) {
        const sameSubnet = addrParts.every((oct, i) => (oct & maskParts[i]!) === (peerParts[i]! & maskParts[i]!));
        if (sameSubnet) return info.address;
      }
    }
  }
  return fallback;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'");
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?${tagName}>`, 'iu');
  const match = xml.match(re);
  if (!match?.[1]) return null;
  return decodeXmlEntities(match[1].trim());
}

/**
 * Strictly validates that resolved service controlURL stays HTTP and on the EXACT same LAN device host
 * (blocks SSRF redirection to 127.0.0.1, 169.254.169.254, or public internet hosts!).
 */
function resolveSafeSameOriginServiceUrl(baseUrl: string, controlUrl: string, expectedHost: string): string | null {
  try {
    const resolved = new URL(controlUrl, baseUrl);
    if (resolved.protocol !== 'http:') return null;
    if (resolved.hostname !== expectedHost || !isPrivateIpv4(resolved.hostname)) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts the deepest <device> block that declares MediaRenderer or AVTransport so composite devices
 * (e.g., Aurender running both MediaServer + MediaRenderer) expose the Renderer's own friendlyName & UDN.
 */
function selectRendererDeviceBlock(xml: string): string {
  const deviceBlocks = [...xml.matchAll(/<(?:[a-z0-9_-]+:)?device(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?device>/giu)];
  for (let i = deviceBlocks.length - 1; i >= 0; i--) {
    const body = deviceBlocks[i]?.[1] ?? '';
    if (/urn:schemas-upnp-org:(?:device:MediaRenderer|service:AVTransport):/iu.test(body)) {
      return body;
    }
  }
  return xml;
}

export function parseUpnpDeviceDescription(
  xml: string,
  locationUrl: string,
): Omit<DiscoveredUpnpRenderer, 'manual' | 'online'> | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(locationUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'http:' || !isPrivateIpv4(parsedUrl.hostname)) return null;

  // Respect <URLBase> only if it stays on the exact same LAN host!
  const rawUrlBase = extractXmlTag(xml, 'URLBase');
  let effectiveBase = locationUrl;
  if (rawUrlBase) {
    try {
      const baseParsed = new URL(rawUrlBase);
      if (baseParsed.protocol === 'http:' && baseParsed.hostname === parsedUrl.hostname) {
        effectiveBase = baseParsed.toString();
      }
    } catch {
      // ignore invalid URLBase
    }
  }

  const rendererBlock = selectRendererDeviceBlock(xml);
  const serviceBlocks = [
    ...rendererBlock.matchAll(/<(?:[a-z0-9_-]+:)?service(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?service>/giu),
  ];
  let avTransportControlUrl: string | null = null;
  let renderingControlUrl: string | null = null;

  for (const match of serviceBlocks) {
    const block = match[1] ?? '';
    const serviceType = extractXmlTag(block, 'serviceType') ?? '';
    const controlUrl = extractXmlTag(block, 'controlURL');
    if (!controlUrl) continue;
    if (/urn:schemas-upnp-org:service:AVTransport:/iu.test(serviceType)) {
      avTransportControlUrl = resolveSafeSameOriginServiceUrl(effectiveBase, controlUrl, parsedUrl.hostname);
    } else if (/urn:schemas-upnp-org:service:RenderingControl:/iu.test(serviceType)) {
      renderingControlUrl = resolveSafeSameOriginServiceUrl(effectiveBase, controlUrl, parsedUrl.hostname);
    }
  }

  if (!avTransportControlUrl) return null;

  const friendlyName =
    extractXmlTag(rendererBlock, 'friendlyName') ??
    extractXmlTag(xml, 'friendlyName') ??
    `UPnP 渲染器 (${parsedUrl.hostname})`;
  const manufacturer = extractXmlTag(rendererBlock, 'manufacturer') ?? extractXmlTag(xml, 'manufacturer') ?? '';
  const modelName = extractXmlTag(rendererBlock, 'modelName') ?? extractXmlTag(xml, 'modelName') ?? '';
  const udn =
    extractXmlTag(rendererBlock, 'UDN') ??
    extractXmlTag(xml, 'UDN') ??
    `uuid:mousa-upnp-${parsedUrl.hostname.replace(/\./gu, '-')}-${parsedUrl.port || 80}`;
  const fingerprint = `${friendlyName} ${manufacturer} ${modelName}`;
  const isAurender = /aurender/iu.test(fingerprint);
  const isOpenHomeOrGapless = isAurender || /openhome|upmpdcli|bubble|lumin|dcs|linn|naim|wiim|eversolo|hifi\s*rose/iu.test(fingerprint);

  return {
    udn,
    friendlyName,
    manufacturer,
    modelName,
    host: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : 80,
    locationUrl,
    avTransportControlUrl,
    renderingControlUrl,
    supportsGapless: isOpenHomeOrGapless,
    supportsDsd: isAurender,
  };
}

export async function fetchUpnpDeviceDescription(
  locationUrl: string,
  timeoutMs = 3_000,
): Promise<Omit<DiscoveredUpnpRenderer, 'manual' | 'online'> | null> {
  let parsed: URL;
  try {
    parsed = new URL(locationUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || !isPrivateIpv4(parsed.hostname)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetch(locationUrl, {
      method: 'GET',
      redirect: 'error', // Strictly block 301/302/307 SSRF pivots!
      signal: controller.signal,
      headers: { Accept: 'application/xml, text/xml;q=0.9' },
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > 512 * 1024) return null;
    return parseUpnpDeviceDescription(text, locationUrl);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverLanUpnpRenderers(timeoutMs = 2_500): Promise<DiscoveredUpnpRenderer[]> {
  const locations = new Set<string>();
  const lanInterfaces = listLocalPrivateLanIpv4s();
  const ifaceList = lanInterfaces.length > 0 ? lanInterfaces : [undefined];

  // Send M-SEARCH across EVERY local private IPv4 interface (fixes multi-homed Ethernet + Wi-Fi + Tailscale Macs!)
  await Promise.all(
    ifaceList.map(
      (ifaceAddr) =>
        new Promise<void>((resolve) => {
          const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          const timer = setTimeout(() => {
            try { socket.close(); } catch { /* ignore */ }
            resolve();
          }, timeoutMs);
          timer.unref();

          socket.on('error', () => {
            clearTimeout(timer);
            try { socket.close(); } catch { /* ignore */ }
            resolve();
          });

          socket.on('message', (msg) => {
            const text = msg.toString('utf8');
            const locMatch = text.match(/^LOCATION:\s*(\S+)/imu);
            if (locMatch?.[1]) {
              locations.add(locMatch[1].trim());
            }
          });

          socket.bind(0, ifaceAddr, () => {
            try {
              if (ifaceAddr) socket.setMulticastInterface(ifaceAddr);
            } catch {
              // ignore if OS disallows multicast on a specific interface
            }
            const targets = [
              'urn:schemas-upnp-org:device:MediaRenderer:1',
              'urn:schemas-upnp-org:service:AVTransport:1',
            ];
            for (const st of targets) {
              const packet = Buffer.from(
                `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_MULTICAST}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`,
                'utf8',
              );
              socket.send(packet, SSDP_PORT, SSDP_MULTICAST);
            }
          });
        }),
    ),
  );

  const found: DiscoveredUpnpRenderer[] = [];
  const seenUdn = new Set<string>();
  const fetched = await Promise.all([...locations].slice(0, 24).map((loc) => fetchUpnpDeviceDescription(loc)));
  for (const item of fetched) {
    if (!item || seenUdn.has(item.udn)) continue;
    seenUdn.add(item.udn);
    found.push({ ...item, manual: false, online: true });
  }
  return found;
}

function probeTcpPortOpen(host: string, port: number, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export async function probeManualUpnpRenderer(options: {
  host: string;
  port?: number;
  descriptionPath?: string;
  displayName?: string;
}): Promise<DiscoveredUpnpRenderer | null> {
  const host = options.host.trim();
  if (!isPrivateIpv4(host)) return null;

  // 1. Direct explicit port + path fast path
  if (options.port && options.descriptionPath) {
    const cleanPath = options.descriptionPath.startsWith('/') ? options.descriptionPath : `/${options.descriptionPath}`;
    const desc = await fetchUpnpDeviceDescription(`http://${host}:${options.port}${cleanPath}`, 3_500);
    if (desc) {
      return {
        ...desc,
        friendlyName: options.displayName?.trim() || desc.friendlyName,
        manual: true,
        online: true,
      };
    }
    return null;
  }

  // 2. Try unicast SSDP directly to target IP (1.2s, finds dynamic port on Aurender N200!)
  const ssdpLoc = await new Promise<string | null>((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4' });
    const timer = setTimeout(() => {
      try { socket.close(); } catch { /* ignore */ }
      resolve(null);
    }, 1_200);
    timer.unref();
    socket.on('error', () => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(null);
    });
    socket.on('message', (msg) => {
      const m = msg.toString('utf8').match(/^LOCATION:\s*(\S+)/imu);
      if (m?.[1]) {
        clearTimeout(timer);
        try { socket.close(); } catch { /* ignore */ }
        resolve(m[1].trim());
      }
    });
    socket.bind(0, () => {
      const packet = Buffer.from(
        `M-SEARCH * HTTP/1.1\r\nHOST: ${host}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n`,
        'utf8',
      );
      socket.send(packet, SSDP_PORT, host);
    });
  });

  if (ssdpLoc) {
    const desc = await fetchUpnpDeviceDescription(ssdpLoc, 2_500);
    if (desc && desc.host === host) {
      return {
        ...desc,
        friendlyName: options.displayName?.trim() || desc.friendlyName,
        manual: true,
        online: true,
      };
    }
  }

  // 3. Fast concurrent TCP pre-check across ALL 9 candidate ports (never truncated by slice(0, 24)!)
  const ports = options.port ? [options.port] : [49152, 49153, 49154, 49494, 58050, 8200, 1400, 8080, 80];
  const paths = [
    '/description.xml',
    '/devicedesc.xml',
    '/DeviceDescription.xml',
    '/MediaRenderer/desc.xml',
    '/upnp/rendertransportdesc.xml',
    '/xml/device_description.xml',
    '/rootDesc.xml',
  ];

  const openChecks = await Promise.all(
    ports.map(async (p) => ({ port: p, open: await probeTcpPortOpen(host, p, 450) })),
  );
  const openPorts = openChecks.filter((c) => c.open).map((c) => c.port);
  if (openPorts.length === 0) return null;

  // Bounded-concurrency HTTP description fetch across ONLY open ports (completes in <3s, well under 10s IPC timeout!)
  const urls: string[] = [];
  for (const p of openPorts) {
    for (const rel of paths) {
      urls.push(`http://${host}:${p}${rel}`);
    }
  }

  const deadline = Date.now() + 5_000;
  let found: Omit<DiscoveredUpnpRenderer, 'manual' | 'online'> | null = null;
  let cursor = 0;
  const worker = async () => {
    while (!found && Date.now() < deadline) {
      const idx = cursor++;
      if (idx >= urls.length) break;
      const remaining = Math.max(400, Math.min(1_200, deadline - Date.now()));
      const desc = await fetchUpnpDeviceDescription(urls[idx]!, remaining);
      if (desc && !found) {
        found = desc;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, () => worker()));

  if (found) {
    const resolved: Omit<DiscoveredUpnpRenderer, 'manual' | 'online'> = found;
    return {
      ...resolved,
      friendlyName: options.displayName?.trim() || resolved.friendlyName,
      manual: true,
      online: true,
    };
  }
  return null;
}
