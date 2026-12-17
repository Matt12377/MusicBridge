import { createHash } from 'node:crypto';
import { isLocalCatalogText, type LocalAlbumSummary } from '@music-bridge/contracts';
import { albumCreditKey, artistDigest, normalizeCredit, readAlbumReviews, readReviewSource, type AlbumCreditInput } from './album-artist-credits.js';

// 独立于旧的补缺清单。仅匹配逐版核过的条目，不能据目录、客串顺序或同名曲推断。
export interface ReviewedAlbumRole {
  ref: string;
  proof: string;
  evidence: string;
  kind: 'lead' | 'joint' | 'various' | 'master';
  basis: 'lineup' | 'release' | 'cue' | 'tag';
  artists: string[];
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const hex = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
export const roleTarget = hash;

export function roleHeader(album: LocalAlbumSummary): string {
  return hash(JSON.stringify([album.editionId, album.title, album.year, album.versionLabel,
    album.trackCount, album.masterKind ?? null, album.artists]));
}

export function roleProof(input: AlbumCreditInput, album: LocalAlbumSummary, prior: readonly string[]): string {
  return hash(JSON.stringify([1, albumCreditKey(input), album.masterKind ?? null, album.artists, [...prior].sort()]));
}

function validName(name: unknown): name is string {
  return isLocalCatalogText(name) && name.length <= 160 && name.trim() === name
    && /[\p{L}\p{N}]/u.test(name) && !/[\uFFFD\u202A-\u202E\u2066-\u2069\\]|(?:^|\/)\.\.(?:\/|$)/u.test(name)
    && !/^(?:HASH\(0x.*\)|unknown(?: artist)?|未知(?:艺人|艺术家)?|Various(?: Artists)?|V\.?\s*A\.?|佚名)$/iu.test(name);
}

function validRole(row: unknown): row is ReviewedAlbumRole {
  if (!row || typeof row !== 'object' || Object.keys(row).length !== 6) return false;
  const r = row as Partial<ReviewedAlbumRole>;
  if (!hex(r.ref) || !hex(r.proof) || !hex(r.evidence) || !Array.isArray(r.artists)
    || !r.artists.length || r.artists.length > 8 || !r.artists.every(validName)
    || new Set(r.artists.map(normalizeCredit)).size !== r.artists.length) return false;
  if (r.basis !== 'lineup' && r.basis !== 'cue' && r.basis !== 'release' && r.basis !== 'tag') return false;
  if (r.kind === 'master') return r.basis === 'cue' && (r.artists.length === 1 || !r.artists.includes('群星'));
  if (r.kind === 'various') return r.basis !== 'lineup' && r.artists.length === 1 && r.artists[0] === '群星';
  return !r.artists.includes('群星') && (r.kind === 'lead' ? r.artists.length === 1 : r.kind === 'joint' && r.artists.length > 1);
}

export function readAlbumPolicies(directory: string | null): ReturnType<typeof readAlbumReviews>
  & { roles: ReadonlyMap<string, ReviewedAlbumRole> } {
  const reviews = readAlbumReviews(directory);
  const roles = new Map<string, ReviewedAlbumRole>();
  const empty = { ...reviews, roles: new Map<string, ReviewedAlbumRole>() };
  if (!directory) return empty;
  const raw = readReviewSource(directory, 'album-artist-roles.v1.json') as
    { version?: unknown; entries?: unknown; checksum?: unknown } | null;
  if (raw?.version !== 1 || !Array.isArray(raw.entries) || !raw.entries.length || raw.entries.length > 10000
    || !hex(raw.checksum) || !raw.entries.every(validRole)) return empty;
  // 校验和防止拷贝不完整。逐项还要核对原始归属、版本、整轨状态和全部成员。
  if (hash(JSON.stringify(raw.entries)) !== raw.checksum) return empty;
  for (const row of raw.entries) {
    if (roles.has(row.ref)) return empty;
    roles.set(row.ref, row);
  }
  return { ...reviews, roles, revision: reviews.revision + ':roles-1:' + raw.checksum };
}

export function matchesReviewedRole(
  role: ReviewedAlbumRole, input: AlbumCreditInput, album: LocalAlbumSummary, prior: readonly string[],
  normalizedTags: (tags: string[]) => string[],
): boolean {
  const members = input.members;
  if (!members.length || members.length !== input.trackCount || new Set(members.map(m => m.id)).size !== members.length
    || members.some(m => !m.id || !m.fileRevision || m.albumArtists.length > 0)
    || prior.length === 1 || roleTarget(input.albumId) !== role.ref || roleProof(input, album, prior) !== role.proof) return false;
  // 有分轨的整轨仅在来源页署名，不给本人多算一张专辑。
  if (role.kind === 'master') return !prior.length && members.every(m => !m.taggedAlbumArtist);
  if (album.masterKind === 'whole-disc-split') return false;
  const credited = new Set(members.flatMap(m => m.performers.map(artistDigest)));
  const selected = new Set(role.artists.map(artistDigest));
  if (role.basis === 'lineup' && ![...selected].every(id => credited.has(id))) return false;
  const tags = members.map(m => m.taggedAlbumArtist);
  if (tags.some(Boolean) || role.basis === 'tag') {
    // 部分旧库有 albumArtist，但结构化数组为空。只补整版一致且经核准的标签。
    if (role.basis !== 'tag' || tags.some(t => !t || normalizeCredit(t) !== normalizeCredit(tags[0]!))) return false;
    const expected = normalizedTags([tags[0]!]).map(artistDigest);
    if (!expected.length || !expected.every(id => selected.has(id))) return false;
    if (![...selected].every(id => expected.includes(id) || credited.has(id))) return false;
  }
  return true;
}
