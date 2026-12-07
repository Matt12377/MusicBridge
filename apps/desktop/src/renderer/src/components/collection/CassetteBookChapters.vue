<script setup lang="ts">
import { computed } from 'vue'
import type { CassetteBookEssay, CassetteBookMonograph } from '../../../../shared/cassette-catalog'

export interface IecGuideCard {
  code: 'I' | 'II' | 'III' | 'IV'
  name: string
  cnName: string
  biasEq: string
  character: string
  count: number
}

const props = defineProps<{
  monograph: CassetteBookMonograph | null
  iecCounts: Record<string, number>
  selectedIec: string
}>()

const emit = defineEmits<{
  openEssay: [essay: CassetteBookEssay, eyebrow: string]
  toggleIec: [code: string]
}>()

const iecCards = computed<IecGuideCard[]>(() => [
  {
    code: 'I',
    name: 'Normal · Ferric',
    cnName: '一类带 · 铁氧体',
    biasEq: '120 µs · 经典偏磁',
    character: '温润中频与醇厚模拟感，伴随随身听走向千家万户',
    count: props.iecCounts.I ?? 0,
  },
  {
    code: 'II',
    name: 'High · CrO₂ / Avilin',
    cnName: '二类带 · 高偏磁铬带',
    biasEq: '70 µs · 高偏磁',
    character: '更低底噪与明亮高频，80–90 年代音乐录制的发烧主力',
    count: props.iecCounts.II ?? 0,
  },
  {
    code: 'III',
    name: 'FeCr · Ferri-Chrome',
    cnName: '三类带 · 铁铬双层',
    biasEq: '70 µs · 双层涂布',
    character: '70 年代末由 SONY 主导的短暂传奇，如今极稀缺的收藏品',
    count: props.iecCounts.III ?? 0,
  },
  {
    code: 'IV',
    name: 'Metal · Pure Alloy',
    cnName: '四类带 · 纯金属带',
    biasEq: '70 µs · 金属高偏磁',
    character: '极高磁通密度与动态余量，各厂压铸旗舰的巅峰竞技场',
    count: props.iecCounts.IV ?? 0,
  },
])

const historyLead = computed(() => {
  const first = props.monograph?.historyEssays[0] ?? props.monograph?.preface
  if (!first) return null
  const snippet = first.body.replace(/\s+/gu, ' ').trim()
  return {
    essay: first,
    snippet: snippet.length > 108 ? `${snippet.slice(0, 108)}…` : snippet,
  }
})
</script>

<template>
  <div class="monograph-chapters">
    <section class="iec-strip" aria-label="IEC 带型图鉴指南">
      <header class="section-bar">
        <div>
          <p class="section-kicker">IEC TAPE CLASSIFICATION</p>
          <h3>四类磁带工艺图鉴</h3>
        </div>
        <span class="section-hint">点击任意带型卡片，直接筛选该工艺全部版次</span>
      </header>
      <div class="iec-grid">
        <button
          v-for="card in iecCards"
          :key="card.code"
          type="button"
          class="iec-card"
          :class="[`iec-${card.code.toLowerCase()}`, { active: selectedIec === card.code }]"
          :aria-pressed="selectedIec === card.code"
          @click="emit('toggleIec', selectedIec === card.code ? '' : card.code)"
        >
          <div class="iec-top">
            <span class="iec-badge">IEC {{ card.code }}</span>
            <span class="iec-count">{{ card.count }} 版</span>
          </div>
          <strong>{{ card.cnName }}</strong>
          <small class="iec-sub">{{ card.name }} · {{ card.biasEq }}</small>
          <p>{{ card.character }}</p>
        </button>
      </div>
    </section>

    <section v-if="monograph && (historyLead || monograph.featureArticles.length)" class="editorial-strip" aria-label="原书专题与磁带进化史">
      <header class="section-bar">
        <div>
          <p class="section-kicker">BOOK ESSAYS &amp; FLAGSHIP STORIES</p>
          <h3>原书专题导读</h3>
        </div>
        <span class="section-hint">收录原书中文正文与高清扫描跨页，翻阅磁带黄金年代</span>
      </header>

      <div class="editorial-grid">
        <button
          v-if="historyLead"
          type="button"
          class="editorial-card is-history"
          @click="emit('openEssay', historyLead.essay, 'PART.1 · 磁带进化史')"
        >
          <div v-if="historyLead.essay.pages[0]" class="editorial-thumb">
            <img :src="historyLead.essay.pages[0].url" alt="紧凑型盒式录音磁带进化史原书页" loading="lazy">
          </div>
          <div class="editorial-copy">
            <span class="editorial-tag">进化史 · {{ historyLead.essay.printedPages }}</span>
            <h4>{{ historyLead.essay.title }}</h4>
            <p>{{ historyLead.snippet }}</p>
            <span class="editorial-cta">翻阅原书跨页 →</span>
          </div>
        </button>

        <button
          v-for="article in monograph.featureArticles"
          :key="article.id"
          type="button"
          class="editorial-card"
          @click="emit('openEssay', article, '传奇旗舰专题')"
        >
          <div v-if="article.pages[0]" class="editorial-thumb">
            <img :src="article.pages[0].url" :alt="`${article.title} 原书专题扫描页`" loading="lazy">
          </div>
          <div class="editorial-copy">
            <span class="editorial-tag">旗舰专题 · {{ article.printedPages }}</span>
            <h4>{{ article.title }}</h4>
            <p>{{ article.subtitle || article.body.slice(0, 72) }}</p>
            <span class="editorial-cta">阅读全文与扫描页 →</span>
          </div>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.monograph-chapters {
  display: grid;
  gap: 26px;
  margin: 22px 0 26px;
}
.section-bar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 14px;
}
.section-kicker {
  margin: 0 0 3px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--collection-accent, #fa2d48);
}
.section-bar h3 {
  margin: 0;
  font-size: 19px;
  font-weight: 680;
  letter-spacing: -0.02em;
  color: var(--collection-text);
}
.section-hint {
  font-size: 12px;
  color: var(--collection-muted);
}

.iec-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.iec-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 14px 16px;
  border: 1px solid var(--collection-line);
  border-radius: 14px;
  background: var(--collection-surface);
  color: var(--collection-text);
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 140ms cubic-bezier(0.23, 1, 0.32, 1), background-color 160ms ease;
}
.iec-card::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  opacity: 0.85;
}
.iec-card.iec-i::before { background: linear-gradient(90deg, #d98a4a, #f0b27a); }
.iec-card.iec-ii::before { background: linear-gradient(90deg, #3b82f6, #60a5fa); }
.iec-card.iec-iii::before { background: linear-gradient(90deg, #10b981, #34d399); }
.iec-card.iec-iv::before { background: linear-gradient(90deg, #d4af63, #f3dca4); }
.iec-card:active { transform: scale(0.985); }
.iec-card.active {
  border-color: var(--collection-accent);
  background: color-mix(in srgb, var(--collection-accent) 10%, var(--collection-surface));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--collection-accent) 45%, transparent);
}
.iec-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.iec-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  background: var(--collection-subtle);
}
.iec-card.iec-i .iec-badge { color: #e9a365; }
.iec-card.iec-ii .iec-badge { color: #6aa9ff; }
.iec-card.iec-iii .iec-badge { color: #47d09c; }
.iec-card.iec-iv .iec-badge { color: #e8ca85; }
.iec-count {
  font-size: 11.5px;
  color: var(--collection-muted);
  font-variant-numeric: tabular-nums;
}
.iec-card strong {
  font-size: 15px;
  font-weight: 660;
  line-height: 1.3;
  margin-top: 2px;
}
.iec-sub {
  font-size: 11.5px;
  color: var(--collection-muted);
}
.iec-card p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--collection-muted);
}

.editorial-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: 14px;
}
.editorial-card {
  display: grid;
  grid-template-columns: 78px minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
  padding: 14px;
  border: 1px solid var(--collection-line);
  border-radius: 14px;
  background: var(--collection-surface);
  color: var(--collection-text);
  text-align: left;
  cursor: pointer;
  transition: border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
.editorial-card:active { transform: scale(0.985); }
.editorial-card.is-history {
  background: linear-gradient(135deg, var(--collection-surface), color-mix(in srgb, var(--collection-accent) 7%, var(--collection-surface)));
}
.editorial-thumb {
  width: 78px;
  height: 108px;
  border-radius: 8px;
  overflow: hidden;
  background: var(--collection-media);
  border: 1px solid var(--collection-line);
  flex-shrink: 0;
}
.editorial-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.editorial-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.editorial-tag {
  font-size: 11px;
  font-weight: 650;
  color: var(--collection-accent);
  margin-bottom: 4px;
}
.editorial-copy h4 {
  margin: 0;
  font-size: 15px;
  font-weight: 680;
  line-height: 1.3;
  color: var(--collection-text);
}
.editorial-copy p {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--collection-muted);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.editorial-cta {
  margin-top: auto;
  padding-top: 8px;
  font-size: 12px;
  font-weight: 620;
  color: var(--collection-accent);
}

@media (hover: hover) {
  .iec-card:hover,
  .editorial-card:hover {
    border-color: color-mix(in srgb, var(--collection-accent) 55%, var(--collection-line));
  }
}
@container (max-width: 820px) {
  .iec-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container (max-width: 480px) {
  .iec-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
