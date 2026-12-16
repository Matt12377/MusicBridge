import type { MobileConnectionPublicApi } from '../../shared/mobile-settings.js'
import type { AudioEnginePublicApi } from '../../shared/audio-engine.js'
import type { MusicBridgePublicApi } from '../../preload/api.js'
import type { EnginesPublicApi } from '../../preload/engines-client.js'
import type { AcousticsPublicApi, ArtistSearchCatalogPublicApi, KaraokePublicApi, MusicAnalysisPublicApi } from '@music-bridge/contracts'

declare global {
  interface Window {
    musicBridge: MusicBridgePublicApi
    musicBridgeMobile?: MobileConnectionPublicApi
    musicBridgeAudio?: AudioEnginePublicApi
    musicBridgeAcoustics?: AcousticsPublicApi
    musicBridgeCatalog?: ArtistSearchCatalogPublicApi
    musicBridgeEngines?: EnginesPublicApi
    musicBridgeKaraoke?: KaraokePublicApi
    musicBridgeMusicAnalysis?: MusicAnalysisPublicApi
    mousaStartupSplash?: { readonly enabled: boolean }
  }
}

export {}
