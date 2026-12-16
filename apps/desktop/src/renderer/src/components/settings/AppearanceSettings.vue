<script setup lang="ts">
import { inject } from 'vue'
import { appearanceKey, type UiStyle } from '../../appearance.js'
import { startupSplashKey } from '../../startup-splash.js'
const appearance = inject(appearanceKey)!
const startupSplash = inject(startupSplashKey, undefined)
const styleOptions: readonly { value: UiStyle; title: string; note: string }[] = [
  { value: 'coda', title: 'Coda 清爽留白', note: '日常清爽浅色留白、液态玻璃悬浮底栏，全屏播放页切换深邃封面流体光幕' },
  { value: 'classic', title: '原版 Mousa', note: '保持当前柔和磨砂与经典布局原样不动' },
  { value: 'apple', title: 'Apple Music', note: 'Apple 黑极简深色工作台、紧致窄侧栏与原生横滑主页' },
  { value: 'suno', title: 'Suno Studio', note: '烟熏曜石透明水滴菜单、母带级波形、星云舞台与 3D 视差卡片' },
]
</script>

<template>
  <article class="settings-card settings-glass-panel appearance-settings">
    <div class="panel-heading"><div><p class="section-kicker">外观</p><h3 id="ui-style-heading">界面风格</h3></div></div>
    <fieldset class="appearance-options appearance-style-options" aria-labelledby="ui-style-heading" aria-describedby="ui-style-description">
      <label v-for="option in styleOptions" :key="option.value" class="appearance-option" :class="{ selected: appearance.style.value === option.value }">
        <input type="radio" name="appearance-ui-style" :value="option.value" :checked="appearance.style.value === option.value" @change="appearance.selectStyle(option.value)" />
        <span class="appearance-swatch" :class="'is-style-' + option.value" aria-hidden="true"><span></span><i></i></span>
        <span class="appearance-option-copy"><strong>{{ option.title }}</strong><small>{{ option.note }}</small></span>
      </label>
    </fieldset>
    <p id="ui-style-description" class="muted-copy">默认保持原版风格；侧栏底部也可一键切换，不中断当前播放与队列。</p>

    <div class="panel-heading appearance-subheading"><div><h3 id="appearance-heading">明暗主题</h3></div></div>
    <fieldset class="appearance-options" aria-labelledby="appearance-heading" aria-describedby="appearance-description">
      <label v-for="option in ([{ value: 'light', title: '浅色', note: '柔和明亮的磨砂玻璃' }, { value: 'dark', title: '深色', note: '安静的深色氛围' }] as const)" :key="option.value" class="appearance-option" :class="{ selected: appearance.theme.value === option.value }">
        <input type="radio" name="appearance-theme" :value="option.value" :checked="appearance.theme.value === option.value" @change="appearance.select(option.value)" />
        <span class="appearance-swatch" :class="'is-' + option.value" aria-hidden="true"><span></span><i></i></span>
        <span class="appearance-option-copy"><strong>{{ option.title }}</strong><small>{{ option.note }}</small></span>
      </label>
    </fieldset>
    <p id="appearance-description" class="muted-copy">
      {{ appearance.style.value === 'coda' ? 'Coda 风格默认浅色留白，也可切换深色静谧底色；进入全屏播放页时自动呈现深邃封面流体光幕。' : appearance.style.value === 'suno' ? 'Suno Studio 风格默认锁定曜石深色光影；此选项将在切换回原版时自动生效。' : appearance.style.value === 'apple' ? 'Apple Music 风格锁定纯正 Apple 深色背景，播放时保持主页静谧黑底不变。' : '切换立即生效，并记住你的选择。两种主题都会随当前音乐封面变化，暂停时保留背景。' }}
    </p>

    <template v-if="startupSplash">
      <div class="panel-heading appearance-subheading">
        <div><h3 id="startup-splash-heading">启动动画</h3></div>
        <button type="button" class="text-button" @click="startupSplash.preview()">预览《星轨 II》</button>
      </div>
      <fieldset class="appearance-options" aria-labelledby="startup-splash-heading" aria-describedby="startup-splash-description">
        <label class="appearance-option" :class="{ selected: startupSplash.enabled.value }">
          <input type="radio" name="appearance-startup-splash" value="on" :checked="startupSplash.enabled.value" @change="startupSplash.setEnabled(true)" />
          <span class="appearance-option-copy"><strong>开启</strong><small>冷启动播放《星轨 II · 鎏金签名》，后台并行初始化，点击或按 Esc 可随时秒跳</small></span>
        </label>
        <label class="appearance-option" :class="{ selected: !startupSplash.enabled.value }">
          <input type="radio" name="appearance-startup-splash" value="off" :checked="!startupSplash.enabled.value" @change="startupSplash.setEnabled(false)" />
          <span class="appearance-option-copy"><strong>关闭</strong><small>冷启动直接进入主界面，不播放开机视频</small></span>
        </label>
      </fieldset>
      <p id="startup-splash-description" class="muted-copy">
        仅在全新启动 Mousa 时静音播放一次，不触碰音频设备、音量或 Roon 队列；开启系统「减弱动态效果」时自动跳过。
      </p>
    </template>
  </article>
</template>
