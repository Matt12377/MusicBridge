/** 只对可用的证据分类。文件名或标签命中不保证具有同步时间轴。 */
export type LyricsEvidence = 'sidecar' | 'embedded' | 'private' | 'unchecked' | 'missing';

export function lyricsEvidence(sidecar: boolean | undefined, embedded: boolean, stored: boolean): LyricsEvidence {
  if (sidecar) return 'sidecar';
  if (embedded) return 'embedded';
  if (stored) return 'private';
  return sidecar === undefined ? 'unchecked' : 'missing';
}

/** 一个处理中心实例内，自动识别和批量补齐共用同一曲目占用记录。 */
export class LyricsTasks {
  private readonly active = new Set<string>();

  claim(trackId: string): (() => void) | undefined {
    if (this.active.has(trackId)) return;
    this.active.add(trackId);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active.delete(trackId);
    };
  }
}
