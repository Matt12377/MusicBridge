<script setup lang="ts">
defineProps<{
  hasDrafts: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  newDraft: []
  openDirectDeck: []
  openCalibration: []
}>()

const steps = [
  { num: '01', title: '选曲与 A/B 分面', desc: '从 Roon 或本地曲库挑选曲目，自由编排 A/B 面顺序与留白。' },
  { num: '02', title: '核源与选带预留', desc: '核对无损音源精确时长，从个人磁带书架挑选并预留空白带。' },
  { num: '03', title: '声卡校准与备轨', desc: '一键输出 1kHz 校准音调准卡座录音电平，或准备高精母带文件。' },
  { num: '04', title: '开录与入档印卡', desc: '自动倒计时连播录制 A/B 面，录完自动归档并可导出 J-Card。' },
] as const
</script>

<template>
  <section class="deck-onboarding" :class="{ 'is-compact': hasDrafts }" aria-label="录带向导">
    <div class="mode-grid">
      <article class="mode-card is-primary">
        <div class="mode-head">
          <span class="mode-tag">快速上手 · 推荐新手</span>
          <h4>方式一：Roon 直出录带</h4>
        </div>
        <p class="mode-desc">无需复杂母带冻结流程：选好想录的歌排好 A/B 面，校准卡座电平后，自动按曲间留白连播，对着卡座按 REC 即可完成。</p>
        <div class="mode-actions">
          <button type="button" class="mode-btn primary" :disabled="disabled" @click="emit('newDraft')">
            ＋ 选曲开始制作
          </button>
          <button type="button" class="mode-btn" :disabled="disabled" @click="emit('openDirectDeck')">
            打开 Roon 直出录带
          </button>
          <button type="button" class="mode-btn ghost" :disabled="disabled" @click="emit('openCalibration')">
            先校准声卡电平
          </button>
        </div>
      </article>

      <article class="mode-card">
        <div class="mode-head">
          <span class="mode-tag subtle">精制归档 · 完整链路</span>
          <h4>方式二：4 步母带精制工作流</h4>
        </div>
        <ol class="roadmap-list">
          <li v-for="step in steps" :key="step.num">
            <span class="step-num">{{ step.num }}</span>
            <div>
              <strong>{{ step.title }}</strong>
              <small>{{ step.desc }}</small>
            </div>
          </li>
        </ol>
      </article>
    </div>
  </section>
</template>

<style scoped>
.deck-onboarding {
  margin: 18px 0 24px;
}
.mode-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.25fr);
  gap: 14px;
}
.mode-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px 22px;
  border: 1px solid var(--mb-glass-border);
  border-radius: 16px;
  background: var(--recording-card-bg, var(--mb-bg-base));
}
.mode-card.is-primary {
  background: linear-gradient(135deg, var(--recording-card-bg, var(--mb-bg-base)), color-mix(in srgb, var(--mb-accent) 9%, var(--recording-card-bg, var(--mb-bg-base))));
  border-color: color-mix(in srgb, var(--mb-accent) 32%, var(--mb-glass-border));
}
.mode-head {
  display: grid;
  gap: 4px;
}
.mode-tag {
  width: fit-content;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: var(--mb-accent);
  background: var(--mb-accent-soft);
}
.mode-tag.subtle {
  color: var(--mb-text-secondary);
  background: var(--mb-glass-clear);
}
.mode-head h4 {
  margin: 2px 0 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--mb-text-primary);
}
.mode-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.7;
  color: var(--mb-text-secondary);
}
.mode-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  padding-top: 6px;
}
.mode-btn {
  min-height: 36px;
  padding: 7px 14px;
  border: 1px solid var(--mb-glass-border);
  border-radius: 9px;
  background: var(--mb-glass-clear);
  color: var(--mb-text-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 620;
  cursor: pointer;
  transition: border-color 160ms ease, transform 120ms ease;
}
.mode-btn:active:not(:disabled) { transform: scale(0.985); }
.mode-btn.primary {
  background: var(--mb-accent);
  border-color: var(--mb-accent);
  color: var(--mb-on-accent, #ffffff);
}
.mode-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: var(--mb-text-secondary);
}
.mode-btn.ghost:hover:not(:disabled) {
  color: var(--mb-accent);
}
.roadmap-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
.roadmap-list li {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.step-num {
  flex: 0 0 24px;
  height: 24px;
  display: inline-grid;
  place-items: center;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: var(--mb-accent-soft);
  color: var(--mb-accent);
}
.roadmap-list strong {
  display: block;
  font-size: 13px;
  font-weight: 660;
  color: var(--mb-text-primary);
}
.roadmap-list small {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--mb-text-secondary);
}
@media (max-width: 920px) {
  .mode-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 580px) {
  .roadmap-list {
    grid-template-columns: 1fr;
  }
}
</style>
