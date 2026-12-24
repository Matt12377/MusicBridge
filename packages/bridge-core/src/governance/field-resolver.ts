import { placeholder, normalized } from './recording-match.js';

/**
 * Phase 1 · 统一多层字段投影器（单一声明式真相源）
 *
 * 严格层序（高 → 低）：
 *   1. `manual`           人工直接编辑 / `local_catalog_overrides` / 人工锁定的 `manual_decisions`
 *   2. `local_confirmed`  人工在冲突拍板台或入库预检台显式确认的外部发行版本
 *   3. `local_governance` 高确定性本地治理规则（乱码还原、艺人规范别名、CUE/路径规范）
 *   4. `scan`             原始文件标签观察（`local_catalog_observations`）
 *   5. `external_strong`  强证据自动认版（MusicBrainz / Discogs / CD TOC / 条码 / 目录号 / 抽样声纹）
 *   6. `external_weak`    华语受控弱证据源（网易云 / iTunes — 仅补空缺曲名/艺人/年份/封面/歌词，绝不覆盖有效扫描值、绝不写厂牌/目录号/版本词）
 *   7. `fallback`         文件名 / 目录名兜底
 *
 * 核心保护：
 * - 任一自动候选若携带 `evidenceFingerprint`，必须与当前 `currentEvidenceFingerprint` 一致才生效，文件变更自动重判；
 * - 任一候选若命中用户撤销抑制集（`suppressions`），一律忽略，不再反复复提；
 * - 弱证据源禁止写入发行级实体字段（`editionLabel` / `label` / `catalogNumber` / `barcode` / `releaseGroupId`），防止流媒体精选集污染实体版本。
 */

export type GovernanceFieldLayer =
  | 'manual'
  | 'local_confirmed'
  | 'local_governance'
  | 'scan'
  | 'external_strong'
  | 'external_weak'
  | 'fallback';

export type GovernanceResolvedFieldName =
  | 'title'
  | 'artist'
  | 'canonicalArtist'
  | 'album'
  | 'albumArtist'
  | 'year'
  | 'editionLabel'
  | 'label'
  | 'catalogNumber'
  | 'barcode'
  | 'media'
  | 'releaseCountry'
  | 'composer'
  | 'conductor'
  | 'orchestra'
  | 'primaryGenre'
  | 'language';

export const LAYER_PRIORITY: Readonly<Record<GovernanceFieldLayer, number>> = Object.freeze({
  manual: 100,
  local_confirmed: 90,
  local_governance: 80,
  scan: 70,
  external_strong: 60,
  external_weak: 50,
  fallback: 10,
});

const WEAK_SOURCE_FORBIDDEN_FIELDS = new Set<GovernanceResolvedFieldName>([
  'editionLabel',
  'label',
  'catalogNumber',
  'barcode',
  'media',
  'releaseCountry',
]);

export interface FieldCandidate {
  readonly field: GovernanceResolvedFieldName;
  readonly layer: GovernanceFieldLayer;
  readonly source: string;
  readonly value: string | number | null;
  readonly confidence?: number;
  /** 当该候选来自自动识别或治理规则时，绑定生成时所依赖的原始证据指纹。 */
  readonly evidenceFingerprint?: string;
  /** 可选抑制键，命中 `suppressions` 集合则该候选失效。 */
  readonly suppressionKey?: string;
  /** 若为 `manual` 且 `explicitClear === true`，即使 `value === null` 也有效（表示人工显式清空）。 */
  readonly explicitClear?: boolean;
  /** 同层并列时越大越优先（如批次号或更新时间）。 */
  readonly sequence?: number;
}

export interface ResolvedFieldResult {
  readonly field: GovernanceResolvedFieldName;
  readonly value: string | number | null;
  readonly layer: GovernanceFieldLayer;
  readonly source: string;
  readonly confidence: number;
  readonly staleSkippedCount: number;
  readonly suppressedSkippedCount: number;
}

export interface FieldResolveContext {
  readonly currentEvidenceFingerprint?: string;
  readonly suppressions?: ReadonlySet<string>;
}

function isUsableValue(field: GovernanceResolvedFieldName, value: string | number | null): boolean {
  if (value === null || value === undefined) return false;
  if (field === 'year') {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isSafeInteger(n) && n >= 1880 && n <= 2099;
  }
  if (typeof value !== 'string') return false;
  return normalized(value).length > 0;
}

function isPlaceholderForField(field: GovernanceResolvedFieldName, value: string | number | null): boolean {
  if (value === null || typeof value !== 'string') return false;
  if (field === 'title' || field === 'artist' || field === 'canonicalArtist' || field === 'albumArtist') {
    return placeholder(value);
  }
  if (field === 'album') {
    const v = normalized(value).toLowerCase();
    return !v || /^(?:unknown(?:\s*album)?|未知专辑|未知專輯|单曲|單曲|cd\s*\d+|disc\s*\d+)$/iu.test(v);
  }
  return false;
}

function effectivePriority(candidate: FieldCandidate): number {
  const base = LAYER_PRIORITY[candidate.layer];
  // 扫描层的占位值（如 `Track 01` / `未知艺人` / `未知专辑`）降权至外部补全之下，允许强/弱外部源无痛补空
  if (candidate.layer === 'scan' && isPlaceholderForField(candidate.field, candidate.value)) {
    return LAYER_PRIORITY.fallback + 5;
  }
  return base;
}

/**
 * 结算单个字段的有效值及来源依据。
 */
export function resolveGovernanceField(
  field: GovernanceResolvedFieldName,
  candidates: readonly FieldCandidate[],
  ctx: FieldResolveContext = {},
): ResolvedFieldResult | null {
  let staleSkippedCount = 0;
  let suppressedSkippedCount = 0;
  let best: { cand: FieldCandidate; prio: number } | null = null;

  for (const cand of candidates) {
    if (cand.field !== field) continue;

    // 1. 弱证据源严禁写入实体版本/厂牌/条码/目录号字段
    if (cand.layer === 'external_weak' && WEAK_SOURCE_FORBIDDEN_FIELDS.has(field)) {
      continue;
    }

    // 2. 撤销抑制拦截（人工层不受抑制）
    if (cand.layer !== 'manual' && cand.suppressionKey && ctx.suppressions?.has(cand.suppressionKey)) {
      suppressedSkippedCount += 1;
      continue;
    }

    // 3. 依据指纹校验：自动层若携带过期指纹则自动失效，等待重核
    const isAutoLayer =
      cand.layer === 'local_governance' ||
      cand.layer === 'external_strong' ||
      cand.layer === 'external_weak';
    if (
      isAutoLayer &&
      cand.evidenceFingerprint &&
      ctx.currentEvidenceFingerprint &&
      cand.evidenceFingerprint !== ctx.currentEvidenceFingerprint
    ) {
      staleSkippedCount += 1;
      continue;
    }

    // 4. 校验值有效性（仅 manual 允许 explicitClear=true 显式清空）
    const isExplicitClear = cand.layer === 'manual' && cand.explicitClear === true && cand.value === null;
    if (!isExplicitClear && !isUsableValue(field, cand.value)) {
      continue;
    }

    const prio = effectivePriority(cand);
    if (!best) {
      best = { cand, prio };
      continue;
    }
    if (prio > best.prio) {
      best = { cand, prio };
      continue;
    }
    if (prio === best.prio) {
      const confA = cand.confidence ?? 0;
      const confB = best.cand.confidence ?? 0;
      const seqA = cand.sequence ?? 0;
      const seqB = best.cand.sequence ?? 0;
      if (seqA > seqB || (seqA === seqB && confA > confB)) {
        best = { cand, prio };
      }
    }
  }

  if (!best) return null;
  const val =
    best.cand.value === null
      ? null
      : field === 'year'
        ? Number(best.cand.value)
        : normalized(String(best.cand.value));

  return {
    field,
    value: val,
    layer: best.cand.layer,
    source: best.cand.source,
    confidence: best.cand.confidence ?? (best.cand.layer === 'manual' ? 1 : 0.8),
    staleSkippedCount,
    suppressedSkippedCount,
  };
}

/**
 * 批量结算一张发行或一首曲目的全部字段，返回有效值表与完整字段溯源。
 */
export function resolveGovernanceFields(
  candidates: readonly FieldCandidate[],
  ctx: FieldResolveContext = {},
): {
  readonly values: Partial<Record<GovernanceResolvedFieldName, string | number | null>>;
  readonly provenance: ReadonlyMap<GovernanceResolvedFieldName, ResolvedFieldResult>;
} {
  const byField = new Map<GovernanceResolvedFieldName, FieldCandidate[]>();
  for (const c of candidates) {
    const list = byField.get(c.field);
    if (list) list.push(c);
    else byField.set(c.field, [c]);
  }

  const values: Partial<Record<GovernanceResolvedFieldName, string | number | null>> = {};
  const provenance = new Map<GovernanceResolvedFieldName, ResolvedFieldResult>();

  for (const [field, list] of byField) {
    const res = resolveGovernanceField(field, list, ctx);
    if (res) {
      values[field] = res.value;
      provenance.set(field, res);
    }
  }

  return { values, provenance };
}

/**
 * 根据 `track_governance_overlay.rule_source` 分类其所属字段层，兼容既有老库记录。
 */
export function classifyOverlayRuleLayer(ruleSource: string | null | undefined): GovernanceFieldLayer {
  const rs = (ruleSource ?? '').trim().toLowerCase();
  if (!rs) return 'local_governance';
  if (/manual|user[-_]|locked|hand-edit/u.test(rs)) return 'manual';
  if (rs.startsWith('confirmed:') || rs.includes('conflict-confirmed') || rs.includes('ingest-confirmed')) {
    return 'local_confirmed';
  }
  if (rs.startsWith('external-weak:') || rs.includes('netease') || rs.includes('itunes')) {
    return 'external_weak';
  }
  if (
    rs.startsWith('external-strong:') ||
    rs.includes('musicbrainz') ||
    rs.includes('discogs') ||
    rs.includes('toc') ||
    rs.includes('acoustid') ||
    rs.includes('online_db')
  ) {
    return 'external_strong';
  }
  return 'local_governance';
}

export function buildSuppressionKey(input: {
  readonly scope: 'release' | 'track' | 'artist';
  readonly targetId: string;
  readonly kind: 'recognition' | 'artwork' | 'lyrics' | 'edition' | 'field';
  readonly valueKey: string;
}): string {
  return `${input.scope}:${input.targetId}:${input.kind}:${input.valueKey}`;
}
