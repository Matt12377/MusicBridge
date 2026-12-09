import type { MousaLocalChannelId } from '@music-bridge/contracts'

export type ViewId =
  | 'home'
  | 'local-hub'
  | 'roon-hub'
  | 'netease-hub'
  | 'local-library'
  | 'library-governance'
  | 'coverdrop'
  | 'collection'
  | 'recording'
  | 'listening-room'
  | 'personal-playlists'
  | 'search'
  | 'liked'
  | 'daily-recommendations'
  | 'mousa-hearts'
  | 'mousa-daily35'
  | 'mousa-local-channel'
  | 'playlists'
  | 'playlist-detail'
  | 'roon-albums'
  | 'roon-artists'
  | 'roon-genres'
  | 'roon-playlists'
  | 'roon-favorites'
  | 'roon-album-detail'
  | 'roon-artist-detail'
  | 'roon-genre-detail'
  | 'roon-playlist-detail'
  | 'now-playing'
  | 'queue'
  | 'settings'
  | 'diagnostics'

export type SidebarSource =
  | { type: 'home' }
  | { type: 'local-hub' }
  | { type: 'roon-hub' }
  | { type: 'netease-hub' }
  | { type: 'local-library' }
  | { type: 'library-governance' }
  | { type: 'coverdrop' }
  | { type: 'collection' }
  | { type: 'recording' }
  | { type: 'listening-room' }
  | { type: 'personal-playlists' }
  | { type: 'liked' }
  | { type: 'mousa-hearts' }
  | { type: 'mousa-daily35' }
  | { type: 'mousa-local-channel'; channelId: MousaLocalChannelId }
  | { type: 'playlists' }
  | { type: 'playlist'; playlistId: string }
  | { type: 'roon-albums' }
  | { type: 'roon-artists' }
  | { type: 'roon-genres' }
  | { type: 'roon-playlists' }
  | { type: 'roon-favorites' }
  | { type: 'roon-album'; reference: string }
  | { type: 'roon-artist'; reference: string }
  | { type: 'roon-genre'; reference: string }
  | { type: 'roon-playlist'; reference: string }
