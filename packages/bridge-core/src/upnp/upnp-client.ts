import { isPrivateIpv4 } from './ssdp-discovery.js';

const AV_TRANSPORT_NS = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_NS = 'urn:schemas-upnp-org:service:RenderingControl:1';

export interface UpnpTrackMetadata {
  title: string;
  artist: string;
  album: string;
  durationMs?: number;
  mimeType: string;
  seekable?: boolean;
  sampleRateHz?: number;
  bitsPerSample?: number;
  channels?: number;
  sizeBytes?: number;
  artworkUrl?: string;
}

export interface UpnpPositionInfo {
  trackDurationMs: number;
  relTimeMs: number;
  trackUri: string;
}

export interface UpnpTransportInfo {
  state: 'PLAYING' | 'PAUSED_PLAYBACK' | 'STOPPED' | 'TRANSITIONING' | 'NO_MEDIA_PRESENT' | 'UNKNOWN';
  status: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'");
}

function formatUpnpTime(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function parseUpnpTimeToMs(value: string | null): number {
  if (!value) return 0;
  const match = value.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/u);
  if (!match) return 0;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  const frac = match[4] ? Number(`0.${match[4]}`) * 1000 : 0;
  return Math.round((h * 3600 + m * 60 + s) * 1000 + frac);
}

function readTag(xml: string, tagName: string): string | null {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?${tagName}>`, 'iu');
  const m = xml.match(re);
  return m?.[1] ? decodeXmlEntities(m[1].trim()) : null;
}

export function buildDidlLiteMetadata(uri: string, meta: UpnpTrackMetadata): string {
  // Align DLNA.ORG_OP accurately with HTTP stream seekability (01 = byte-seekable passthrough, 00 = live DSP stream)
  const opFlags = meta.seekable === false ? '00' : '01';
  const protocolInfo = `http-get:*:${meta.mimeType}:DLNA.ORG_OP=${opFlags};DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`;
  const resAttrs: string[] = [`protocolInfo="${escapeXml(protocolInfo)}"`];
  if (meta.durationMs && meta.durationMs > 0) {
    resAttrs.push(`duration="${formatUpnpTime(meta.durationMs)}"`);
  }
  if (meta.sampleRateHz && meta.sampleRateHz > 0) {
    resAttrs.push(`sampleFrequency="${meta.sampleRateHz}"`);
  }
  if (meta.bitsPerSample && meta.bitsPerSample > 0) {
    resAttrs.push(`bitsPerSample="${meta.bitsPerSample}"`);
  }
  if (meta.channels && meta.channels > 0) {
    resAttrs.push(`nrAudioChannels="${meta.channels}"`);
  }
  if (meta.sizeBytes && meta.sizeBytes > 0) {
    resAttrs.push(`size="${meta.sizeBytes}"`);
  }

  return [
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
    ' xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">',
    '<item id="mousa-1" parentID="0" restricted="1">',
    `<dc:title>${escapeXml(meta.title)}</dc:title>`,
    `<dc:creator>${escapeXml(meta.artist)}</dc:creator>`,
    `<upnp:artist>${escapeXml(meta.artist)}</upnp:artist>`,
    `<upnp:album>${escapeXml(meta.album)}</upnp:album>`,
    meta.artworkUrl ? `<upnp:albumArtURI>${escapeXml(meta.artworkUrl)}</upnp:albumArtURI>` : '',
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>',
    `<res ${resAttrs.join(' ')}>${escapeXml(uri)}</res>`,
    '</item></DIDL-Lite>',
  ].join('');
}

async function soapRequest(
  controlUrl: string,
  serviceNs: string,
  action: string,
  bodyFields: Record<string, string>,
  timeoutMs = 5_000,
  expectedHost?: string,
): Promise<string> {
  const parsed = new URL(controlUrl);
  // Strict RFC1918 LAN check + Audit #18 same-device host verification — NEVER allow SSRF or cross-host pivots!
  if (parsed.protocol !== 'http:' || !isPrivateIpv4(parsed.hostname)) {
    throw new Error('UPnP 控制地址必须位于私有局域网 IPv4（RFC1918）');
  }
  if (expectedHost && parsed.hostname !== expectedHost) {
    throw new Error(`UPnP 控制地址主机(${parsed.hostname})与目标设备主机(${expectedHost})不一致，已拒绝发送`);
  }

  const inner = Object.entries(bodyFields)
    .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
    .join('');

  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${serviceNs}">${inner}</u:${action}></s:Body>` +
    '</s:Envelope>';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetch(controlUrl, {
      method: 'POST',
      redirect: 'error', // Strictly block 307/302 SSRF pivots!
      signal: controller.signal,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${serviceNs}#${action}"`,
      },
      body: envelope,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`UPnP ${action} 失败（HTTP ${res.status}）`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export class UpnpRendererClient {
  private readonly expectedHost: string;

  constructor(
    private readonly avTransportUrl: string,
    private readonly renderingControlUrl: string | null,
    expectedHost?: string,
  ) {
    const avParsed = new URL(avTransportUrl);
    if (avParsed.protocol !== 'http:' || !isPrivateIpv4(avParsed.hostname)) {
      throw new Error('UPnP AVTransport 控制地址必须位于私有局域网 IPv4（RFC1918）');
    }
    this.expectedHost = expectedHost ?? avParsed.hostname;
    if (avParsed.hostname !== this.expectedHost) {
      throw new Error(`UPnP AVTransport 主机(${avParsed.hostname})与设备主机(${this.expectedHost})不一致`);
    }
    if (renderingControlUrl) {
      const rcParsed = new URL(renderingControlUrl);
      if (rcParsed.protocol !== 'http:' || !isPrivateIpv4(rcParsed.hostname) || rcParsed.hostname !== this.expectedHost) {
        throw new Error(`UPnP RenderingControl 主机(${rcParsed.hostname})与设备主机(${this.expectedHost})不一致`);
      }
    }
  }

  async setAvTransportUri(uri: string, metadata: UpnpTrackMetadata): Promise<void> {
    const didl = buildDidlLiteMetadata(uri, metadata);
    await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'SetAVTransportURI', {
      InstanceID: '0',
      CurrentURI: uri,
      CurrentURIMetaData: didl,
    }, 5_000, this.expectedHost);
  }

  async setNextAvTransportUri(uri: string, metadata: UpnpTrackMetadata): Promise<boolean> {
    try {
      const didl = uri ? buildDidlLiteMetadata(uri, metadata) : '';
      await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'SetNextAVTransportURI', {
        InstanceID: '0',
        NextURI: uri,
        NextURIMetaData: didl,
      }, 5_000, this.expectedHost);
      return true;
    } catch {
      return false;
    }
  }

  async play(): Promise<void> {
    await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'Play', {
      InstanceID: '0',
      Speed: '1',
    }, 5_000, this.expectedHost);
  }

  async pause(): Promise<void> {
    await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'Pause', {
      InstanceID: '0',
    }, 5_000, this.expectedHost);
  }

  async stop(): Promise<void> {
    await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'Stop', {
      InstanceID: '0',
    }, 5_000, this.expectedHost);
  }

  async seekMs(positionMs: number): Promise<void> {
    await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'Seek', {
      InstanceID: '0',
      Unit: 'REL_TIME',
      Target: formatUpnpTime(positionMs),
    }, 5_000, this.expectedHost);
  }

  async getTransportInfo(): Promise<UpnpTransportInfo> {
    const xml = await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'GetTransportInfo', {
      InstanceID: '0',
    }, 5_000, this.expectedHost);
    const rawState = (readTag(xml, 'CurrentTransportState') ?? 'UNKNOWN').toUpperCase();
    const state: UpnpTransportInfo['state'] =
      rawState === 'PLAYING' ||
      rawState === 'PAUSED_PLAYBACK' ||
      rawState === 'STOPPED' ||
      rawState === 'TRANSITIONING' ||
      rawState === 'NO_MEDIA_PRESENT'
        ? rawState
        : 'UNKNOWN';
    return {
      state,
      status: readTag(xml, 'CurrentTransportStatus') ?? 'OK',
    };
  }

  async getPositionInfo(): Promise<UpnpPositionInfo> {
    const xml = await soapRequest(this.avTransportUrl, AV_TRANSPORT_NS, 'GetPositionInfo', {
      InstanceID: '0',
    }, 5_000, this.expectedHost);
    return {
      trackDurationMs: parseUpnpTimeToMs(readTag(xml, 'TrackDuration')),
      relTimeMs: parseUpnpTimeToMs(readTag(xml, 'RelTime')),
      trackUri: readTag(xml, 'TrackURI') ?? '',
    };
  }

  async getVolume(): Promise<{ volume: number; muted: boolean } | null> {
    if (!this.renderingControlUrl) return null;
    try {
      const volXml = await soapRequest(this.renderingControlUrl, RENDERING_CONTROL_NS, 'GetVolume', {
        InstanceID: '0',
        Channel: 'Master',
      }, 5_000, this.expectedHost);
      const muteXml = await soapRequest(this.renderingControlUrl, RENDERING_CONTROL_NS, 'GetMute', {
        InstanceID: '0',
        Channel: 'Master',
      }, 5_000, this.expectedHost);
      const vol = Number(readTag(volXml, 'CurrentVolume') ?? '100');
      const mutedRaw = (readTag(muteXml, 'CurrentMute') ?? '0').toLowerCase();
      return {
        volume: Number.isFinite(vol) ? Math.max(0, Math.min(100, vol)) : 100,
        muted: mutedRaw === '1' || mutedRaw === 'true',
      };
    } catch {
      return null;
    }
  }

  async setVolume(volume: number): Promise<void> {
    if (!this.renderingControlUrl) return;
    await soapRequest(this.renderingControlUrl, RENDERING_CONTROL_NS, 'SetVolume', {
      InstanceID: '0',
      Channel: 'Master',
      DesiredVolume: String(Math.max(0, Math.min(100, Math.round(volume)))),
    }, 5_000, this.expectedHost);
  }

  async setMute(muted: boolean): Promise<void> {
    if (!this.renderingControlUrl) return;
    await soapRequest(this.renderingControlUrl, RENDERING_CONTROL_NS, 'SetMute', {
      InstanceID: '0',
      Channel: 'Master',
      DesiredMute: muted ? '1' : '0',
    }, 5_000, this.expectedHost);
  }
}
