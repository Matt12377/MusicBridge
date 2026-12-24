import type { LibraryGovernanceIngestRecognitionResult } from '@music-bridge/contracts'

export const ingestCategories = ['华语', '欧美', '日韩', '古典', '爵士', '纯音乐'] as const
export type Category = typeof ingestCategories[number]
export type InboxSource = 'cache' | 'nas'
export interface IngestFolderItem {
  name: string
  id: string
  version: string
  source: InboxSource
  importedTarget?: string
  importedAt?: string
}
export interface Release {
  artist: string
  album: string
  year: string
  edition: string
  genre: string
  composer: string
}
export interface IngestOptions extends Release {
  category: Category
  /** 审核后方可选择绝版有损来源。 */
  rareLossy: boolean
  tracks: Array<{ id: number; title: string; artist: string; number: number }>
}
export interface IngestReport {
  id: string
  name: string
  options: IngestOptions
  coverPreview?: string
  prepared: boolean
  target: string
  tracks: Array<{ id: number; file: string; disc: number; format: string; duration: number; sha: string; retain: boolean }>
  red: string[]
  yellow: string[]
  editions: string[]
  artists: string[]
  notes: string[]
}
export type IngestDecision = {
  acceptWarnings: boolean
  newEdition: boolean
  distinctArtist: boolean
}
export interface IngestApi {
  list(source?: InboxSource): Promise<IngestFolderItem[]>
  open(id: string, category: Category): Promise<IngestReport>
  choose(category: Category): Promise<IngestReport | null>
  onDrop(handler:(ticket:string)=>void):()=>void
  drop(ticket:string, category: Category): Promise<IngestReport | null>
  prepare(id: string, options: IngestOptions, supplement: boolean): Promise<IngestReport>
  recognize?(id: string): Promise<LibraryGovernanceIngestRecognitionResult>
  commit(id: string, decision: IngestDecision): Promise<{target: string; scanned: boolean}>
  retryScan(): Promise<boolean>
  pendingScan(): Promise<boolean>
  progress(): Promise<string>
}
declare global {
  interface Window { mousaIngest?: IngestApi }
}
