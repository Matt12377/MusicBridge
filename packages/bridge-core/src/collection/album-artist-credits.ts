import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { LocalAlbumSummary, LocalLibraryTrackSummary } from '@music-bridge/contracts';

// 补缺只消费当前发行内的演出者，不根据目录、流行度、同名作品或别的版本借用署名。
export interface AlbumCreditInput {
  albumId: string;
  editionId: string | null;
  title: string;
  year: string | null;
  versionLabel: string | null;
  trackCount: number;
  members: Array<{
    id: string; fileRevision: string; title: string; album: string; artist: string;
    performers: string[]; albumArtists: string[]; taggedAlbumArtist: string;
  }>;
}
export interface AlbumCreditDecision { method: 'consensus' | 'review' | 'numbered'; artists: string[] }
type Reviews = ReadonlyMap<string, readonly string[]>;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const normalizeCredit = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('und');
export const artistDigest = (name: string) => digest(normalizeCredit(name));
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const policy = 'album-credit-3';

export function albumCreditInput(albumId: string, album: LocalAlbumSummary, rows: readonly Record<string, unknown>[]): AlbumCreditInput {
  return {
    albumId, editionId: album.editionId, title: album.title, year: album.year, versionLabel: album.versionLabel,
    trackCount: album.trackCount,
    members: rows.map(row => {
      const { track, asset, metadata } = JSON.parse(String(row.payload)) as LocalLibraryTrackSummary;
      return {
        id: track.id, fileRevision: asset.fileRevision, title: metadata.title ?? '', artist: metadata.artist ?? '',
        album: metadata.album ?? '', performers: JSON.parse(String(row.performers)) as string[],
        albumArtists: JSON.parse(String(row.album_artists)) as string[],
        taggedAlbumArtist: metadata.albumArtist?.trim() || metadata.albumArtists?.join('').trim() || '',
      };
    }),
  };
}

// 不绑定封面、歌词、访问顺序或索引生成号。成员、文件、发行、署名变化必须使核准失效。
export function albumCreditKey(input: AlbumCreditInput): string {
  const members = [...input.members].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return digest([1, input.albumId, input.editionId, input.title, input.year, input.versionLabel, input.trackCount,
    members.map(m => [m.id, m.fileRevision, m.title, m.album, m.artist, m.performers, m.albumArtists, m.taggedAlbumArtist])]);
}

const placeholder = /^(?:various(?: artists?)?|v\.?\s*a\.?|unknown(?: artist)?|soundtrack|n\/a|ost|群星|众星|眾星|合辑|合集|未知(?:艺人|歌手)?|佚名|[?？\uFFFD]+)$/iu;
const compilation = /(?:群星|合[辑輯集]|众星|眾星|原[声聲]|配[乐樂]|[电電]影|[电電][视視][剧劇]|交[响響][乐樂]|管弦|合唱[团團]|オムニバス|\b(?:various artists?|compilation|ost|soundtrack|orchestra|symphony|chorus|tribute to|anthology of)\b)/iu;
const composite = /(?:[、;,，；/|&＋+／]|\s(?:feat\.?|ft\.?|featuring|with|vs\.?|x|and)\s)/iu;

export function suggestAlbumCredit(input: AlbumCreditInput): AlbumCreditDecision | null {
  const tracks = input.members;
  if (tracks.length < 2 || tracks.length !== input.trackCount || new Set(tracks.map(t => t.id)).size !== tracks.length
    || tracks.some(t => !t.id || !t.performers.length || t.albumArtists.length || t.taggedAlbumArtist)) return null;
  const sets = tracks.map(t => new Set(t.performers.map(normalizeCredit)));
  // 完全相同的表演者集合已由原有归属逻辑处理，绝不推翻它。
  if (sets.every(s => s.size === sets[0]!.size && [...s].every(n => sets[0]!.has(n)))) return null;
  const common = [...sets[0]!].filter(name => sets.every(set => set.has(name)));
  if (!common.length) return null;
  const eligible = common.filter(name => name && !placeholder.test(name) && !name.includes('\uFFFD'));
  const lead = eligible[0];
  if (!lead || tracks.length < 3 || common.length !== 1 || composite.test(lead) || compilation.test(lead)
    || !input.title.trim() || compilation.test(input.title)) return null;
  const title = normalizeCredit(input.title);
  let solo = 0;
  const songs = new Set<string>();
  for (const [i, track] of tracks.entries()) {
    const first = normalizeCredit(track.artist);
    if (!track.title.trim() || normalizeCredit(track.album) !== title || !first
      || normalizeCredit(track.performers[0]!) !== lead) return null;
    if (sets[i]!.size === 1 && first === lead) solo++;
    else if (first !== lead && !(first.startsWith(lead) && /^\s*(?:[、;,，；/|&＋+／]|(?:feat\.?|ft\.?|featuring|with)\s)/iu.test(first.slice(lead.length)))) return null;
    songs.add(normalizeCredit(track.title));
  }
  if (solo * 3 < 2 * tracks.length || songs.size < 2) return null;
  return { method: 'consensus', artists: [artistDigest(lead)] };
}


/** 只有经发行核对的摘要才可生效。单靠轨道多数，无法区分完整唱片和仅收一位歌手的电影合辑。 */
export function decideAlbumCredit(input: AlbumCreditInput, reviews: Reviews): AlbumCreditDecision | null {
  if (!reviews.size) return null;
  const approved = reviews.get(albumCreditKey(input));
  if (!approved?.length || approved.length > 4 || new Set(approved).size !== approved.length) return null;
  const tracks = input.members;
  if (tracks.length < 2 || tracks.length !== input.trackCount || new Set(tracks.map(t => t.id)).size !== tracks.length
    || tracks.some(t => !t.id || t.albumArtists.length || t.taggedAlbumArtist)) return null;
  const artists = [...approved].sort();
  const suggestion = suggestAlbumCredit(input);
  if (suggestion && artists.length === 1 && suggestion.artists[0] === artists[0]) return suggestion;
  const numbered = numberedPerformer(input);
  if (numbered && artists.length === 1 && artistDigest(numbered) === artists[0]) return { method: 'numbered', artists };
  const sets = tracks.map(t => new Set(t.performers.map(normalizeCredit)));
  if (sets.every(s => s.size === sets[0]!.size && [...s].every(n => sets[0]!.has(n)))) return null;
  const names = new Map<string, string>();
  for (const set of sets) for (const name of set) {
    if (name && !placeholder.test(name) && !name.includes('\uFFFD')) names.set(artistDigest(name), name);
  }
  for (const id of artists) {
    const name = names.get(id);
    if (!name) return null;
    const exact = sets.filter(s => s.has(name)).length;
    if (exact === tracks.length) continue;
    // 已经独立出现的艺人可由其余合唱署名佐证，绝不据标点创造新艺人或拆组合。
    if (exact < 2 || tracks.length < 4 || composite.test(name)) return null;
    const covered = tracks.every((t, i) => sets[i]!.has(name) || t.performers.some(p => mentions(p, name)));
    if (covered && exact * 2 >= tracks.length) continue;
    // 仅容许核准过的多轨发行有少量缺签或客串曲，短单曲、合集或低覆盖一律待核。
    // 独立发行的原声专辑可有一条空白署名，仅在外部核准且其余至少九成均明确时接受。
    const oneBlank = tracks.length >= 10 && exact === tracks.length - 1 && sets.some(s => !s.size);
    if ((compilation.test(input.title) && !oneBlank) || tracks.length - exact > 2
      || exact * 4 < 3 * tracks.length || (artists.length === 1 && exact * 5 < 4 * tracks.length)) return null;
  }
  return { method: 'review', artists };
}

function mentions(value: string, name: string): boolean {
  const text = normalizeCredit(value);
  const parts = text.split(/\s*[,，、/／&＋+|;；]\s*|\s+(?:feat\.?|ft\.?|featuring|with)\s+/iu);
  return parts.includes(name);
}

/** 连续编号污染了整个署名列时，只向已核准的同一艺人补专辑关系。曲目原署名保持不变。 */
export function numberedPerformer(input: AlbumCreditInput): string | null {
  if (input.members.length < 3 || input.members.length !== input.trackCount) return null;
  const numbers = new Set<number>();
  let name = '';
  for (const t of input.members) {
    const part = /^(\d{2,3})\.\s*(.+)$/u.exec(t.artist.trim());
    if (!part || t.performers.length !== 1 || normalizeCredit(t.performers[0]!) !== normalizeCredit(t.artist)) return null;
    const number = Number(part[1]), next = part[2]!.trim();
    if (number < 1 || number > input.trackCount || numbers.has(number)
      || (name && normalizeCredit(next) !== normalizeCredit(name))) return null;
    numbers.add(number); name = next;
  }
  return name && !placeholder.test(name) && !composite.test(name) && !name.includes('\uFFFD') ? name : null;
}

// 每个数据集独立，打开时一次性读取，运行时不轮询文件。破损内容不产生部分核准。
interface JointCredit { from: string; to: string; reference: string }
export function readReviewSource(directory: string, filename: 'album-artist-reviews.v1.json' | 'album-artist-roles.v1.json'): unknown {
  let fd: number | undefined;
  try {
    const file = path.join(directory, filename);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size > MAX_BYTES) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || stat.ino !== entry.ino || stat.dev !== entry.dev) return null;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null;
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function readAlbumReviews(directory: string | null): { revision: string; entries: Reviews; joint: ReadonlyMap<string, JointCredit> } {
  const empty = { revision: policy, entries: new Map<string, string[]>(), joint: new Map<string, JointCredit>() };
  if (!directory) return empty;
  try {
    const parsed = readReviewSource(directory, 'album-artist-reviews.v1.json') as { version?: unknown; entries?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries) || !parsed.entries.length || parsed.entries.length > MAX_ENTRIES) return empty;
    const entries = new Map<string, string[]>();
    const joint = new Map<string, JointCredit>();
    for (const item of parsed.entries) {
      const key: unknown = item?.key, artists: unknown = item?.artists;
      if (!hex(key) || entries.has(key) || !Array.isArray(artists) || !artists.length || artists.length > 4
        || !artists.every(hex) || new Set(artists).size !== artists.length) return empty;
      entries.set(key, [...artists].sort());
      if (item.joint !== undefined) {
        const { from, to, reference } = item.joint;
        if (artists.length !== 2 || !hex(from) || !hex(to) || !hex(reference)
          || !artists.includes(from) || artists.includes(to) || joint.size >= 128) return empty;
        joint.set(key, { from, to, reference });
      }
    }
    // 别名限定到两张已核准、另一位主艺人相同的联合发行，不改变同名艺人的全局身份。
    for (const [key, link] of joint) {
      const other = entries.get(link.reference);
      if (joint.has(link.reference) || other?.length !== 2 || !other.includes(link.to)
        || !other.includes(entries.get(key)!.find(id => id !== link.from)!)) return empty;
    }
    const ordered = [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v, joint.get(k)]);
    return { revision: policy + ':' + digest(ordered), entries, joint };
  } catch { return empty; }
}
