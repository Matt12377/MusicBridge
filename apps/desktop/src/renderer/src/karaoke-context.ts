import type { InjectionKey } from 'vue'
import type { KaraokeSeparationMode } from '@music-bridge/contracts'

export interface KaraokeTrackLaunchInput {
  sourceTrackId: string
  title: string
  artist: string
  album?: string
  mode?: KaraokeSeparationMode
}

export interface KaraokeLauncherContext {
  openTrackForKaraoke(input: KaraokeTrackLaunchInput): void
}

export const karaokeLauncherKey: InjectionKey<KaraokeLauncherContext> = Symbol('mousa-karaoke-launcher')
