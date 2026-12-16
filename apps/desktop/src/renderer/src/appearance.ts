import { readonly, ref, type InjectionKey } from 'vue'

export type AppearanceTheme = 'light' | 'dark'
export type UiStyle = 'classic' | 'apple' | 'suno' | 'coda'
export const APPEARANCE_STORAGE_KEY = 'musicbridge.appearanceTheme'
export const UI_STYLE_STORAGE_KEY = 'musicbridge.uiStyle'

function parseUiStyle(value: string | null | undefined): UiStyle {
  if (value === 'apple' || value === 'suno' || value === 'coda') return value
  return 'classic'
}

/** 主题与界面风格只改变外观，不读取或操作播放状态。启动时同步恢复，避免先绘制错误配色。 */
export function createAppearancePreference(deps: {
  read: () => string | null
  write: (theme: AppearanceTheme) => void
  apply: (theme: AppearanceTheme) => void
  readStyle?: () => string | null
  writeStyle?: (style: UiStyle) => void
  applyStyle?: (style: UiStyle, theme: AppearanceTheme) => void
}) {
  let initial: AppearanceTheme = 'light'
  try { if (deps.read() === 'dark') initial = 'dark' } catch { /* 存储不可读时保留浅色默认。 */ }
  let initialStyle: UiStyle = 'classic'
  try { initialStyle = parseUiStyle(deps.readStyle?.()) } catch { /* 存储不可读时保留原版默认。 */ }
  const theme = ref<AppearanceTheme>(initial)
  const style = ref<UiStyle>(initialStyle)
  deps.apply(initial)
  deps.applyStyle?.(initialStyle, initial)
  return {
    theme: readonly(theme),
    style: readonly(style),
    select(value: AppearanceTheme) {
      if ((value !== 'light' && value !== 'dark') || value === theme.value) return
      theme.value = value
      deps.apply(value)
      deps.applyStyle?.(style.value, value)
      try { deps.write(value) } catch { /* 存储不可写仍允许本次会话切换。 */ }
    },
    selectStyle(value: UiStyle) {
      if ((value !== 'classic' && value !== 'apple' && value !== 'suno' && value !== 'coda') || value === style.value) return
      style.value = value
      deps.applyStyle?.(value, theme.value)
      try { deps.writeStyle?.(value) } catch { /* 存储不可写仍允许本次会话切换。 */ }
    },
  }
}
export const appearanceKey: InjectionKey<ReturnType<typeof createAppearancePreference>> = Symbol('appearance')
