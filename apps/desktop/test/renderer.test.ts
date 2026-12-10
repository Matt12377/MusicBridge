import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { parse } from '@vue/compiler-sfc'

const rendererRoot = path.resolve('src/renderer')
const applicationRoot = path.resolve('src/renderer/src/composables/application')

function applicationSource(name: string): Promise<string> {
  return readFile(path.join(applicationRoot, name), 'utf8')
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(entryPath)))
    } else if (/\.(ts|vue|html|css)$/.test(entry.name)) {
      files.push(entryPath)
    }
  }

  return files
}

test('Renderer source has no Node or Electron access', async () => {
  const files = await sourceFiles(rendererRoot)
  assert.ok(files.length > 0)

  for (const file of files) {
    const source = await readFile(file, 'utf8')
    assert.doesNotMatch(source, /from\s+['"](?:node:|electron)/)
    assert.doesNotMatch(source, /\b(?:require|process|__dirname|__filename)\b/)
    assert.doesNotMatch(source, /window\.require/)
  }
})

test('Renderer contains the public QR login surface without credential access', async () => {
  const files = await sourceFiles(rendererRoot)
  const source = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')

  for (const text of [
    'Music Bridge for Roon',
    'Mousa Core',
    '查看连接与后台引擎状态',
    '网易云',
    '扫码登录',
    '重新读取',
    '退出登录',
    '每日推荐',
    '打开设置',
    '登录仍然有效',
    '登录已过期',
    '重新扫码',
    '我喜欢的音乐',
    '所有歌单',
    '加载更多歌曲',
    '同步歌词',
    '正在播放',
    'now-playing-like',
    'toggleTrackLike',
    'getTrackLikeStatus',
    'setTrackLiked',
    'searchRoonLibrary',
    'matchLibraryTrack',
    '搜索分类',
    'Roon 已匹配',
    '歌词只在内存中处理',
  ]) {
    assert.match(source, new RegExp(text))
  }
  assert.doesNotMatch(source, /id="roon-search-heading"/)
  assert.match(source, /SEARCH_DEBOUNCE_MS/)
  assert.match(source, /searchRequestGeneration/)
  assert.match(source, /likedRequestGeneration/)
  assert.match(source, /playlistRequestGeneration/)
  assert.match(source, /loading="lazy"/)
  assert.doesNotMatch(source, /NETEASE_COOKIE|MUSIC_U|__csrf|Authorization|Bearer|rawProviderResponse/)
  assert.match(source, /lyricsSnapshot/)
  assert.match(source, /lyrics.changed/)
  assert.match(source, /activeLineIndex/)
})

test('Lyrics follow uses explicit programmatic and user scroll states', async () => {
  const source = await readFile(
    path.resolve('src/renderer/src/components/LyricsLines.vue'),
    'utf8',
  )

  for (const state of [
    'following',
    'programmatic-scrolling',
    'user-scrolling',
    'settling',
  ]) {
    assert.match(source, new RegExp(`['"]${state}['"]`))
  }
  assert.match(source, /@scrollend="onScrollEnd"/)
  assert.match(source, /@wheel="beginUserScroll"/)
  assert.match(source, /@touchstart="beginUserScroll"/)
  assert.match(source, /@pointerdown="beginUserScroll"/)
})

const lyricsEngineeringFields = /score|confidence|evidence|algorithmVersion|LocalTrackSignature|roonReference|searchQuery/iu

// 只截取真实歌词节点；音质详情的内部证据变量不属于歌词呈现。
function nowPlayingLyricsTemplate(source: string): string {
  const parsed = parse(source)
  assert.equal(parsed.errors.length, 0, '歌词template解析失败，不能忽略')
  const ast = parsed.descriptor.template?.ast
  assert.ok(ast, 'NowPlaying缺少可核template AST')
  type TemplateNode = typeof ast.children[number]
  const lyrics: string[] = []
  const drawers: string[] = []
  const visit = (node: TemplateNode): void => {
    if (node.type !== 1) return
    if (node.props.some(prop => prop.type === 6 && prop.name === 'class'
      && prop.value?.content.split(/\s+/u).includes('now-playing-lyrics'))) lyrics.push(node.loc.source)
    if (node.tag === 'LocalLyricsMatchDrawer') drawers.push(node.loc.source)
    node.children.forEach(visit)
  }
  ast.children.forEach(visit)
  assert.ok(lyrics.length > 0, 'NowPlaying缺少now-playing-lyrics实际元素')
  assert.ok(drawers.length > 0, 'NowPlaying缺少LocalLyricsMatchDrawer实际元素')
  assert.ok([...lyrics, ...drawers].every(value => value.length > 0), '歌词节点原件为空')
  return [...lyrics, ...drawers].join('\n')
}

test('Local lyrics manual matching uses an accessible project-native drawer without exposing engineering data', async () => {
  const panel = await readFile(path.resolve('src/renderer/src/components/LyricsPanel.vue'), 'utf8')
  const nowPlaying = await readFile(path.resolve('src/renderer/src/components/NowPlayingView.vue'), 'utf8')
  const drawer = await readFile(path.resolve('src/renderer/src/components/LocalLyricsMatchDrawer.vue'), 'utf8')
  const combined = `${panel}\n${nowPlayingLyricsTemplate(nowPlaying)}\n${drawer}`

  assert.match(combined, /歌词来源：网易云/u)
  assert.match(combined, /选择匹配歌词/u)
  assert.match(drawer, /role="dialog"/u)
  assert.match(drawer, /aria-modal="true"/u)
  assert.match(drawer, /@keydown\.esc/u)
  assert.match(drawer, /focus\(/u)
  assert.match(drawer, /候选歌曲/u)
  assert.match(drawer, /取消匹配/u)
  assert.match(drawer, /暂无匹配歌曲|没有找到可用候选/u)
  assert.match(drawer, /网易云尚未登录|网易云暂时不可用/u)
  assert.match(drawer, /@media\s*\(max-width:/u)
  assert.doesNotMatch(combined, lyricsEngineeringFields)
  assert.doesNotMatch(drawer, /<select\b/iu)
})

test('歌词工程字段guard只检查实际歌词节点，质量区不误判且缺节点/解析错误不漏检', () => {
  const source = `<template><section>
    <aside>{{ qualityDetails.evidence }}</aside>
    <div class="now-playing-lyrics"><p>歌词</p></div>
    <LocalLyricsMatchDrawer :state="candidate" />
  </section></template>`
  const check = (value: string, panel = '<template><p>歌词面板</p></template>', drawer = '<template><p>候选歌曲</p></template>') => {
    assert.doesNotMatch(`${panel}\n${nowPlayingLyricsTemplate(value)}\n${drawer}`, lyricsEngineeringFields)
  }
  check(source)
  assert.throws(() => check(source.replace('<p>歌词</p>', '{{ candidate.score }}')), assert.AssertionError)
  assert.throws(() => check(source.replace(':state="candidate"', ':state="candidate.evidence"')), assert.AssertionError)
  assert.throws(() => check(source, '<template>{{ candidate.confidence }}</template>'), assert.AssertionError)
  assert.throws(() => check(source, undefined, '<template>{{ candidate.evidence }}</template>'), assert.AssertionError)
  assert.throws(() => check(source.replace('now-playing-lyrics', 'another-region')), /缺少now-playing-lyrics/u)
  assert.throws(() => check(source.replace('<LocalLyricsMatchDrawer :state="candidate" />', '')), /缺少LocalLyricsMatchDrawer/u)
  assert.throws(() => check('<template><div class="now-playing-lyrics"></template>'), /解析失败/u)
})

test('Renderer exposes the v2 Music Source Sidebar information architecture', async () => {
  const source = (await sourceFiles(rendererRoot)).map((file) => readFile(file, 'utf8'))
  const combinedSource = (await Promise.all(source)).join('\n')

  for (const text of [
    'MusicSidebar.vue',
    'SidebarSearch.vue',
    'SidebarPlaylistRow.vue',
    'MousaLocalChannelView.vue',
    'ZonePopover.vue',
    'useLibrarySources',
    'useZoneSelection',
    '资料库',
    '主页',
    '资料库',
    '我喜欢的音乐',
    '所有歌单',
    '艺术家',
    '流派',
    'RoonEntityGrid.vue',
    'FavoriteEntityGrid.vue',
    'roon-favorites',
    'listFavorites',
    '喜欢的歌曲',
    '喜欢的专辑',
    '喜欢的艺术家',
    'listRoonArtists',
    'listRoonGenres',
    'listRoonPlaylists',
    'getRoonArtistAlbums',
    '搜索歌曲或歌手',
    '播放设备',
    'SidebarSettingsFooter.vue',
    'sidebar-settings-footer',
    'getAccountState',
    'account.changed',
    'toolbar-status-popover',
    'Previous',
    'Next',
    'Stop',
    'aria-current',
    'sourceScrollTop',
    'getUserPlaylists',
    'data-sidebar-playlist-state',
    'diagnosticId',
  ]) {
    assert.match(combinedSource, new RegExp(text))
  }
  assert.doesNotMatch(combinedSource, /const\s+NAV_ITEMS/)
  assert.doesNotMatch(combinedSource, /class=["']nav-item["']/)
  assert.doesNotMatch(combinedSource, /<AppSidebar\b/)
  assert.match(combinedSource, /SidebarSettingsFooter|sidebar-settings-footer/)
  assert.doesNotMatch(combinedSource, />\s*Pause\s*</)
  assert.doesNotMatch(combinedSource, />\s*Seek\s*</)
})

test('Renderer keeps internal destinations available only through their v2 entry points', async () => {
  const files = await sourceFiles(rendererRoot)
  const combinedSource = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')

  assert.match(combinedSource, /currentView === ['"]search['"]|currentView === ['"]liked['"]|currentView === ['"]playlists['"]/)
  assert.match(combinedSource, /@settings="navigate\('settings'\)"/)
  assert.match(combinedSource, /account-settings-hero/)
  assert.match(combinedSource, /refreshAccountProfile/)
  assert.match(combinedSource, /beginQrLogin/)
  assert.match(combinedSource, /navigate\('diagnostics'\)/)
  assert.match(combinedSource, /function openNowPlaying|open-now-playing/)
  assert.match(combinedSource, /function openQueue|open-queue/)
  assert.match(combinedSource, /SidebarPlaylistRow\.vue/)
})

test('Playlist detail exposes loading and retry states instead of retaining stale content', async () => {
  const source = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const detailStart = source.indexOf("currentView === 'playlist-detail'")
  const nextViewStart = source.indexOf("currentView === 'now-playing'")
  assert.ok(detailStart >= 0)
  assert.ok(nextViewStart > detailStart)

  const detailTemplate = source.slice(detailStart, nextViewStart)
  assert.match(detailTemplate, /playlistInitialLoading/)
  assert.match(detailTemplate, /playlistDetailError/)
  assert.match(detailTemplate, /重试/)
})

test('Playlist detail renders artworkUrl covers with a music-note fallback', async () => {
  const source = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const detailStart = source.indexOf("currentView === 'playlist-detail'")
  const nextViewStart = source.indexOf("currentView === 'now-playing'")
  assert.ok(detailStart >= 0)
  assert.ok(nextViewStart > detailStart)

  const rendererSource = (await Promise.all((await sourceFiles(rendererRoot)).map((file) => readFile(file, 'utf8')))).join('\n')
  assert.match(rendererSource, /TrackTable\.vue/)
  assert.match(rendererSource, /artworkUrl/)
  assert.match(rendererSource, /music-note fallback|♪/)
})

test('Renderer uses the clean-room player landmarks without importing the reference runtime', async () => {
  const files = await sourceFiles(rendererRoot)
  const source = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')

  for (const landmark of ['home-browse-header', 'home-cover-wall', 'now-playing-immersive', 'lyrics-panel', 'global-player', 'player-controls']) {
    assert.match(source, new RegExp(landmark))
  }
  assert.match(source, /data-ui-reference=["']simple-music-player-2["']/)
  // 录音指标 Wow & Flutter 可以显示，外部运行时不可被导入。
  const referenceRuntime = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"][^'"]*\b(?:flutter|dart|pocketbase|download-manager)\b[^'"]*['"]/i
  for (const forbidden of ["import 'flutter'", "import('dart:ffi')", "import PocketBase from 'pocketbase'", "import 'download-manager'"]) assert.match(forbidden, referenceRuntime)
  assert.doesNotMatch(source, referenceRuntime)
  // V3 可以说明 Core 的转换器身份，但 Renderer 不得引入转换器运行时。
  const converterImport = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"][^'"]*ffmpeg[^'"]*['"]/i
  for (const forbidden of ["import '@ffmpeg/ffmpeg'", "import('@ffmpeg/core')", "export { FFmpeg } from '@ffmpeg/ffmpeg'", "require('fluent-ffmpeg')"]) assert.match(forbidden, converterImport)
  assert.doesNotMatch(source, converterImport)
  const manifest = JSON.parse(await readFile(path.resolve('package.json'), 'utf8'))
  assert.ok(!Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).some(name => /ffmpeg/i.test(name)))
})

test('Roon artwork is lazy, bounded, failure-safe, and reused by every playback surface', async () => {
  const artwork = await readFile(path.resolve('src/renderer/src/components/RoonArtwork.vue'), 'utf8')
  const detail = await readFile(path.resolve('src/renderer/src/components/RoonAlbumDetail.vue'), 'utf8')
  const bottom = await readFile(path.resolve('src/renderer/src/components/BottomPlayer.vue'), 'utf8')
  const nowPlaying = await readFile(path.resolve('src/renderer/src/components/NowPlayingView.vue'), 'utf8')
  const queue = await readFile(path.resolve('src/renderer/src/components/inspector/PlaybackInspector.vue'), 'utf8')

  assert.match(artwork, /IntersectionObserver/)
  assert.match(artwork, /width:\s*256/)
  assert.match(artwork, /@error=/)
  assert.match(artwork, /alt=""/)
  assert.match(artwork, /acquireRoonArtwork|roonArtworkCache/)
  assert.match(detail, /:width="768"/)
  assert.match(detail, /eager/)
  for (const source of [bottom, nowPlaying, queue]) {
    assert.match(source, /TrackArtwork/)
  }
  assert.doesNotMatch(artwork, /width:\s*512/)
})

test('Homepage renders random playlist covers with a refresh action', async () => {
  const homeSource = await readFile(path.resolve('src/renderer/src/components/HomeView.vue'), 'utf8')
  const appSource = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const librarySource = await applicationSource('useNeteaseLibrary.ts')

  assert.match(homeSource, /playlistTracks/)
  assert.match(homeSource, /home-cover-wall/)
  assert.match(homeSource, /refreshPlaylists/)
  assert.match(librarySource, /selectRandomPlaylistPages/)
  assert.match(librarySource, /api\.getPlaylist\(selection\.playlistId, selection\.page\)/)
  assert.match(appSource, /@refresh-playlists="refreshHomeRecommendations"/)
  assert.match(appSource, /refreshHomeRecommendations,[\s\S]*?= netease/)
  assert.match(homeSource, /DailyRecommendationsSection/)
  assert.match(homeSource, /dailyTracks/)
  assert.match(librarySource, /api\.getDailyRecommendations\(\)/)
})

test('Homepage is cover-first and keeps playback controls out of the content layer', async () => {
  const homeSource = await readFile(path.resolve('src/renderer/src/components/HomeView.vue'), 'utf8')
  const appSource = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')

  assert.match(homeSource, /home-browse-header/)
  assert.match(homeSource, /home-cover-wall/)
  assert.doesNotMatch(homeSource, /home-continue|继续聆听|currentTrack/)
  assert.doesNotMatch(homeSource, /hero-zone|overview-grid|selectedZone|Now Playing/)
  assert.match(appSource, /<BottomPlayer\b/)
  assert.doesNotMatch(appSource, /<SidebarZoneButton\b|<footer class="app-footer"|playback-zone-dock/)
})

test('主页去掉大容器气泡，桌面封面固定五列且每日推荐预览五张', async () => {
  const theme = await readFile(path.resolve('src/renderer/src/sakura-theme.css'), 'utf8')
  const daily = await readFile(path.resolve('src/renderer/src/components/home/DailyRecommendationsSection.vue'), 'utf8')
  assert.match(theme, /\.home-view \.home-media-section, \.home-view \.home-recent-section\s*\{[^}]*background:\s*transparent[^}]*box-shadow:\s*none/)
  assert.match(theme, /\.home-view \.home-cover-wall, \.home-view \.daily-recommendation-grid\s*\{[^}]*grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\)/)
  assert.match(daily, /props\.tracks\.slice\(0, 5\)/)
  assert.match(daily, /v-for="index in 5"/)
})

test('Liquid Glass v3 keeps content lists continuous and the global player owns Zone', async () => {
  const files = await sourceFiles(rendererRoot)
  const combinedSource = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')
  const appSource = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')

  assert.match(combinedSource, /TrackTable\.vue/)
  assert.match(appSource, /<TrackTable\b/)
  assert.match(combinedSource, /contextmenu|Context Menu|右键菜单/)
  assert.match(combinedSource, /dblclick|双击播放/)
  assert.match(combinedSource, /ZoneControl\.vue/)
  assert.match(combinedSource, /<ZoneControl\b/)
  assert.doesNotMatch(appSource, /<SidebarZoneButton\b|playback-zone-dock/)
})

test('樱花玻璃使用统一浅色主题，并保留不旋转的封面氛围层', async () => {
  const css = await readFile(path.resolve('src/renderer/src/style.css'), 'utf8')

  assert.equal((css.match(/:root\s*\{/g) ?? []).length, 1)
  assert.match(css, /color-scheme:\s*light/)
  assert.match(css, /--mb-bg-deep:\s*#f2edf1/)
  assert.match(css, /--mb-accent:\s*#a84c72/)
  assert.doesNotMatch(css, /album-ambient-rotate|rotate\(/)
  assert.doesNotMatch(css, /#a9bcff|#c5d2ff|#6e8fff|#8aa8ff/)
})

test('播放栏保留语义控制并展示实际音质、音量和进度', async () => {
  const player = await readFile(path.resolve('src/renderer/src/components/BottomPlayer.vue'), 'utf8')
  const qualityControl = await readFile(path.resolve('src/renderer/src/components/player/QualityControl.vue'), 'utf8')
  const icon = await readFile(path.resolve('src/renderer/src/components/sidebar/SidebarIcon.vue'), 'utf8')
  const css = await readFile(path.resolve('src/renderer/src/open-library.css'), 'utf8')

  assert.doesNotMatch(player, /player-label|currentLyricLine|音质切换/)
  assert.match(player, /QualityControl/)
  assert.doesNotMatch(qualityControl, /<small>下次音质<\/small>/)
  assert.match(player, /PlayerProgress/)
  assert.match(player, /VolumeControl/)
  assert.match(player, /name="previous"/)
  assert.match(player, /name="next"/)
  assert.match(player, /<button[^>]*aria-label="打开播放队列"[^>]*@click="emit\('open-queue'\)"[^>]*><PlayerReferenceIcon name="queue"/)
  assert.match(player, /visually-hidden/)
  assert.match(icon, /previous: 'skip-start-fill'/)
  assert.match(icon, /next: 'skip-end-fill'/)
  assert.match(css, /\.global-player\s*\{[^}]*height:\s*126px/)
  assert.match(css, /\.player-art\s*\{[^}]*width:\s*68px[^}]*height:\s*68px/)
})

test('V1 Home and content pages use page-level width tiers and avoid a duplicate Home title', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const settings = await readFile(path.resolve('src/renderer/src/components/settings/SettingsView.vue'), 'utf8')
  const css = await readFile(path.resolve('src/renderer/src/style.css'), 'utf8') + '\n' + await readFile(path.resolve('src/renderer/src/sakura-theme.css'), 'utf8')

  assert.doesNotMatch(app, /class="topbar"|<ToolbarStatusPopover/)
  assert.match(app, /class="view view-search"/)
  assert.match(app, /class="view view-library"/)
  assert.match(app, /class="view view-diagnostics"/)
  assert.match(settings, /view-settings/)
  assert.match(css, /\.home-view\s*\{[^}]*max-width:\s*1380px/)
  assert.match(css, /\.view-search\s*,\s*\.view-library\s*,\s*\.view-playlist\s*\{[^}]*max-width:\s*1520px/)
  assert.match(css, /\.view-settings\s*\{[^}]*max-width:\s*1280px/)
  assert.match(css, /\.view-diagnostics\s*\{[^}]*max-width:\s*1100px/)
})

test('居中悬浮播放器保留完整内容，顶部横栏移除后未确认操作仍可从设置访问', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const css = await readFile(path.resolve('src/renderer/src/style.css'), 'utf8') + '\n' + await readFile(path.resolve('src/renderer/src/sakura-theme.css'), 'utf8')
  const settings = await readFile(path.resolve('src/renderer/src/components/settings/SettingsView.vue'), 'utf8')
  assert.match(css, /\.global-player\s*\{[^}]*width:\s*min\(1060px, calc\(100% - 64px\)\)/)
  assert.match(css, /\.global-player\s*\{[^}]*position:\s*absolute/)
  assert.match(css, /\.global-player\s*\{[^}]*inset-inline:\s*0/)
  assert.match(css, /\.global-player\s*\{[^}]*margin:\s*0 auto/)
  assert.match(css, /\.global-player\s*\{[^}]*border-radius:\s*23px/)
  assert.doesNotMatch(app, /class="topbar"|<ToolbarStatusPopover/)
  assert.match(app, /<template #application-tools>[\s\S]*?commandOutboxTrigger[\s\S]*?未确认操作/)
  assert.match(settings, /<slot v-if="servicesReady" name="application-tools"\s*\/>/)
})

test('悬浮播放器不再占用底部整行，内容与侧栏具备可滚动避让', async () => {
  const theme = await readFile(path.resolve('src/renderer/src/sakura-theme.css'), 'utf8')
  assert.match(theme, /\.app-shell:not\(\.is-now-playing\) \.content-scroll\s*\{[^}]*padding-bottom:\s*var\(--mb-player-clearance\)/)
  assert.match(theme, /\.music-sidebar:not\(\.is-collapsed\)\s*\{[^}]*padding-bottom:\s*var\(--mb-player-clearance\)/)
  assert.match(theme, /--mb-player-clearance:\s*140px/)
})

test('V1 Settings在生产候选保留受控Remote Core入口和显式SSH目标', async () => {
  const settings = await readFile(path.resolve('src/renderer/src/components/settings/SettingsView.vue'), 'utf8')
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const main = await readFile(path.resolve('src/main/index.ts'), 'utf8')

  for (const label of ['通用', '音乐库', '播放', '设备与连接', '账户', '高级']) {
    assert.match(settings, new RegExp(label))
  }
  assert.match(settings, /settings-category-tabs/)
  assert.match(settings, /role="tablist"/)
  assert.match(settings, /aria-orientation="vertical"/)
  assert.match(settings, /role="tab"/)
  assert.match(settings, /aria-selected/)
  assert.match(settings, /settings-pane-account/)
  assert.match(settings, /settings-pane-playback/)
  assert.match(settings, /settings-pane-roon/)
  assert.match(settings, /settings-pane-application/)
  assert.match(settings, /settings-pane-library/)
  assert.match(settings, /settings-pane-advanced/)
  assert.doesNotMatch(settings, /Apple Liquid Glass/)
  assert.match(settings, /remote-ssh-target/)
  assert.match(settings, /仅允许已配置的SSH别名或user@host/)
  assert.doesNotMatch(settings, /activeCategory === 'advanced'[^\n]*buildMode === 'development'/)
  assert.doesNotMatch(app, /appInfo\.value\.buildMode === 'development'/)
  assert.doesNotMatch(main, /Remote Core development mode is disabled in packaged builds/)
  assert.match(main, /isSafeSshTarget/)
})

test('V1 Search is an artist, track and album flow without playlist results', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const search = await readFile(path.resolve('src/renderer/src/composables/search.ts'), 'utf8')
  const aggregatedSearch = await applicationSource('useAggregatedSearch.ts')
  const contracts = await readFile(path.resolve('../../packages/contracts/src/library.ts'), 'utf8')
  const workspace = await readFile(path.resolve('src/renderer/src/components/catalog/CatalogWorkspace.vue'), 'utf8')
  const { catalogKinds, catalogKindLabel } = await import('../src/renderer/src/composables/catalog/catalog-presentation.js')

  assert.deepEqual(catalogKinds, ['artists', 'albums', 'tracks'])
  assert.deepEqual(catalogKindLabel, { artists: '艺术家', albums: '专辑', tracks: '歌曲' })
  assert.match(app, /<CatalogWorkspace[^>]+:model="catalog" mode="search"/u)
  assert.match(app, /@select="openCatalogItem"/u)
  assert.match(workspace, /v-for="kind in shownKinds"/u)
  assert.match(workspace, /kind === 'artists'[\s\S]*kind === 'albums'[\s\S]*<CatalogTrackList/u)
  assert.match(aggregatedSearch, /createSearchSnapshotLoader/)
  assert.match(aggregatedSearch, /searchSnapshotLoader\.load\(query(?:\)|,\s*\{)/)
  assert.match(aggregatedSearch, /onSection:\s*publication\s*=>/)
  assert.match(workspace, /model\.artistCards\.value[\s\S]*model\.albumItems\.value[\s\S]*model\.trackItems\.value/u)
  assert.match(search, /Promise\.all\(/)
  assert.match(search, /catch \(error\) \{\s*result = \{ state: 'error', message: errorMessage\(error\)/)
  assert.match(search, /publish\(\{ query, section: kind, result \}/)
  assert.match(search, /stale/)
  assert.match(contracts, /ArtistSummary/)
  assert.match(contracts, /AlbumSummary/)
  assert.match(contracts, /SearchSnapshot/)
  assert.doesNotMatch(app, /搜索结果.*歌单|search-playlist|搜索歌单/)
})

test('综合搜索按艺术家、专辑、歌曲排序，歌曲保留真实来源与封面', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const workspace = await readFile(path.resolve('src/renderer/src/components/catalog/CatalogWorkspace.vue'), 'utf8')
  const tracks = await readFile(path.resolve('src/renderer/src/components/catalog/CatalogTrackList.vue'), 'utf8')
  const trackTable = await readFile(path.resolve('src/renderer/src/components/media/TrackTable.vue'), 'utf8')
  const { catalogKinds } = await import('../src/renderer/src/composables/catalog/catalog-presentation.js')
  const workspaceTemplate = parse(workspace).descriptor.template?.content ?? ''

  assert.match(app, /<CatalogWorkspace[^>]+mode="search"/u)
  assert.deepEqual(catalogKinds, ['artists', 'albums', 'tracks'])
  assert.match(workspace, /model\.category\.value === 'all' \? catalogKinds/u)
  assert.match(workspaceTemplate, /v-for="kind in shownKinds"/u)
  const albumIndex = workspaceTemplate.indexOf('<CatalogAlbumGrid')
  const trackIndex = workspaceTemplate.lastIndexOf('<CatalogTrackList')
  assert.ok(albumIndex >= 0 && albumIndex < trackIndex)
  const trackMount = (parse(tracks).descriptor.template?.content ?? '').match(/<TrackTable\b[^>]*>/u)?.[0] ?? ''
  assert.match(trackMount, /:tracks="tracks"/u)
  // 当前挂载沿用真实默认值；显式关闭或无法核对的整体绑定都不能绕过封面合同。
  assert.doesNotMatch(trackMount, /\sv-bind=/u)
  const explicitArtwork = trackMount.match(/\s(?:(?:v-bind:|:)show-artwork|show-artwork)="([^"]*)"/u)?.[1]
  assert.ok(explicitArtwork === undefined || explicitArtwork === 'true')
  assert.match(tracks, /artworkUrl: item\.artworkUrl/u)
  assert.match(tracks, /album: catalogSourceLabel\[item\.source\]/u)
  assert.match(trackTable, /showArtwork: true/u)
  assert.match(trackTable, /v-if="props\.showArtwork"/u)
})

test('V1 Now Playing centers a real-quality disclosure without a quality switcher', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const nowPlaying = await readFile(path.resolve('src/renderer/src/components/NowPlayingView.vue'), 'utf8')
  const css = await readFile(path.resolve('src/renderer/src/style.css'), 'utf8')
  const nowPlayingUsage = app.match(/<NowPlayingView[\s\S]*?\/>/)?.[0] ?? ''

  assert.doesNotMatch(nowPlaying, /下次播放音质|now-playing-quality-next/)
  assert.doesNotMatch(nowPlaying, /PLAYBACK_QUALITY_PREFERENCES/)
  assert.doesNotMatch(nowPlaying, /role="menuitemradio"|now-playing-quality-menu/)
  assert.doesNotMatch(nowPlaying, /update:selected-quality|selectedQuality: PlaybackQualityPreference/)
  assert.match(nowPlaying, /props\.playbackState\?\.actualQuality/)
  assert.match(nowPlaying, /props\.playbackState\?\.bitrate/)
  assert.match(nowPlaying, /formatBitrate|kbps/)
  assert.doesNotMatch(nowPlayingUsage, /:selected-quality="selectedQuality"/)
  assert.doesNotMatch(nowPlayingUsage, /@update:selected-quality=/)
  assert.match(css, /\.now-playing-quality-row\s*\{[^}]*justify-content:\s*center/)
})

test('Provider and native Roon progress seek only through an explicitly seekable Roon Zone', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')
  const nowPlaying = await readFile(path.resolve('src/renderer/src/components/NowPlayingView.vue'), 'utf8')

  assert.match(app, /:seek-allowed="selectedZone\?\.seekAllowed === true && playbackSyncStatus === 'ready' && localPlaybackSeekAllowed\(playbackState, selectedZone\?\.zoneId\)"/)
  assert.match(nowPlaying, /seekAllowed: boolean/)
  assert.match(nowPlaying, /:disabled="!props\.seekAllowed \|\| !props\.currentTrack \|\| durationMs <= 0"/)
  assert.doesNotMatch(playback, /playbackState\.value\s*=\s*\{\s*\.\.\.snapshot,\s*positionMs:\s*result\.positionMs\s*\}/)
  const seekStart = playback.indexOf('async function seekPlayback')
  const seekEnd = playback.indexOf('function acceptPlaybackEvent', seekStart)
  assert.ok(seekStart >= 0 && seekEnd > seekStart)
  assert.match(playback.slice(seekStart, seekEnd), /getSelectedZone\(\)\?\.seekAllowed !== true/)
  assert.match(playback.slice(seekStart, seekEnd), /await refreshPlayback\(\)/)
})

test('P0-D transport UI keeps transitional controls disabled and reuses the Core-selected Zone while the list refreshes', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')
  const bottomPlayer = await readFile(path.resolve('src/renderer/src/components/BottomPlayer.vue'), 'utf8')
  const nowPlaying = await readFile(path.resolve('src/renderer/src/components/NowPlayingView.vue'), 'utf8')

  assert.match(app, /getZoneLifecycleStatus: \(\) => zoneLifecycleStatus\.value/)
  assert.match(playback, /getSelectedZone\(\)\?\.zoneId\s*\?\?\s*playbackState\.value\?\.selectedZoneId/)
  assert.match(playback, /getZoneLifecycleStatus\(\) === 'loading'[\s\S]*正在读取播放设备/)
  assert.match(bottomPlayer, /'pausing',\s*'resuming'/)
  assert.match(nowPlaying, /'pausing',\s*'resuming'/)
  assert.match(bottomPlayer, /state === 'pausing'[\s\S]*正在暂停/)
  assert.match(bottomPlayer, /state === 'resuming'[\s\S]*正在恢复/)
  assert.match(nowPlaying, /state === 'pausing'[\s\S]*正在暂停/)
  assert.match(nowPlaying, /state === 'resuming'[\s\S]*正在恢复/)
})

test('Roon reconnect invalidates session-scoped collection references before they can be reused', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const browse = await applicationSource('useRoonBrowse.ts')

  for (const reset of [
    'resetRoonAlbums',
    'resetRoonArtists',
    'resetRoonGenres',
    'resetRoonPlaylists',
  ]) {
    assert.match(browse, new RegExp(`reset: ${reset}`))
  }
  assert.match(browse, /function resetSession\(\): void[\s\S]*resetRoonAlbums\(\)[\s\S]*resetRoonPlaylists\(\)/)
  assert.match(app, /function resetRoonRuntimeReferences\(\): void[\s\S]*browse\.resetSession\(\)[\s\S]*journey\.resetRoonPath\(\)[\s\S]*playback\.resetRoonSession\(\)/)
  assert.match(app, /previousStatus === 'ready' && state\.status !== 'ready'[\s\S]*resetRoonRuntimeReferences\(\)/)
  assert.match(app, /event\.event === 'core\.ready'[\s\S]*resetRoonRuntimeReferences\(\)/)
  assert.match(app, /shouldRefreshVisibleRoonCollection\([\s\S]*previousRoonStatus,[\s\S]*event\.payload\.state\.roon,[\s\S]*\)[\s\S]*refreshVisibleRoonCollection\(\)/)
})

test('V2 native Roon playback clears only stale local favorite identity when the current descriptor is unavailable', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')

  assert.doesNotMatch(playback, /else if \(sourceChanged\) \{\s*nativeRoonHasNeteaseMatch\.value = false/)
  assert.match(playback, /const rememberedNeteaseMatch = roonQueueNeteaseMatches\.has\(trackId\)/)
  assert.match(playback, /const hasNeteaseIdentity = nativeRoonQueueItemHasNeteaseIdentity\(queueItem, rememberedNeteaseMatch\)/)
  assert.match(playback, /if \(nativeRoonHasNeteaseMatch\.value !== hasNeteaseIdentity\) nativeRoonHasNeteaseMatch\.value = hasNeteaseIdentity/)
  assert.match(playback, /if \(localItem\) \{[\s\S]*?resolveFavoriteDescriptor\(localItem\)[\s\S]*?localTrackFavoriteDescriptor\.value = descriptor[\s\S]*?\} else if \(localTrackFavoriteDescriptor\.value \|\| localTrackFavoriteState\.value !== 'idle'\) \{\s*resetLocalTrackFavorite\(\)/)
  assert.match(app, /:track-like-available="playbackSource === 'netease' \|\| nativeRoonHasNeteaseMatch \|\| localTrackFavoriteDescriptor !== null"/)
})

test('confirmed matching keeps the V1 track identity inside the unified Smart queue', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')
  const playTrackStart = playback.indexOf('async function playTrack(track: TrackSummary)')
  const roonPlayStart = playback.indexOf('async function playRoonLibraryTrack', playTrackStart)
  assert.ok(playTrackStart >= 0 && roonPlayStart > playTrackStart)
  const playTrack = playback.slice(playTrackStart, roonPlayStart)

  assert.match(playTrack, /rememberRoonQueueDescriptor\(track\.id, selection\.candidate, true\)/)
  assert.match(playTrack, /replaceQueue\(\[\{[\s\S]*trackId: track\.id[\s\S]*preferredSource: 'smart'/)
  assert.doesNotMatch(playTrack, /playRoonTrack\(/)
  assert.match(playback, /rememberRoonQueueDescriptor\(track\.id, candidate, true\)/)
  assert.match(playback, /nativeRoonQueueItemHasNeteaseIdentity\(\s*queueItem,\s*rememberedNeteaseMatch,?\s*\)/)
  assert.match(app, /:track-like-available="playbackSource === 'netease' \|\| nativeRoonHasNeteaseMatch \|\| localTrackFavoriteDescriptor !== null"/)
})

test('search playback gives immediate preparation feedback and rejects duplicate clicks', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')
  const playTrackStart = playback.indexOf('async function playTrack(track: TrackSummary)')
  const roonPlayStart = playback.indexOf('async function playRoonLibraryTrack', playTrackStart)
  assert.ok(playTrackStart >= 0 && roonPlayStart > playTrackStart)
  const playTrack = playback.slice(playTrackStart, roonPlayStart)

  assert.match(playTrack, /if \(playbackStartPending\.value\) return/)
  assert.match(playTrack, /playbackStartPending\.value = true[\s\S]*onToast\('正在准备'\)/)
  assert.match(playTrack, /api\.play\(track\.id, getSelectedQuality\(\), rendererClickAtMs\)/)
  assert.match(playTrack, /finally \{\s*api\.performanceDiagnostics\?\.end\(trace, traceOutcome\)\s*playbackStartPending\.value = false\s*\}/)
  assert.match(app, /onToast: showToast/)
  assert.match(app, /<CatalogWorkspace[^>]+:busy="playbackStartPending \|\| catalogActionPending \|\| !!catalogLocalUnconfirmed"/u)
  assert.match(app, /async function playCatalogItem\([^]*?if \(catalogActionPending\.value \|\| playbackStartPending\.value\) return/u)
})

test('本地 Roon 点播先投影请求曲目再等待 Core 精确确认，并防止旧请求覆盖新请求', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const playback = await applicationSource('usePlaybackSession.ts')
  const start = playback.indexOf('async function playRoonLibraryTrack')
  const end = playback.indexOf('async function queueRoonLibraryTrack', start)
  assert.ok(start >= 0 && end > start)
  const playRoonTrack = playback.slice(start, end)

  const optimisticIndex = playRoonTrack.indexOf('createOptimisticRoonPlayback')
  const enterIndex = playRoonTrack.indexOf('onEnterNowPlaying()')
  const awaitIndex = playRoonTrack.indexOf('await api.playRoonTrack')
  assert.ok(optimisticIndex >= 0 && optimisticIndex < awaitIndex)
  assert.ok(enterIndex >= 0 && enterIndex < awaitIndex)
  assert.match(playRoonTrack, /const operation = \+\+roonPlaybackOperation/)
  assert.match(playRoonTrack, /if \(operation !== roonPlaybackOperation\) return/)
  assert.match(app, /onEnterNowPlaying: \(\) => journey\.enterNowPlaying\(\)/)
})

test('Roon 未提供真实码率时向用户说明 API 边界，不展示伪造数值', async () => {
  const nowPlaying = await readFile(
    path.resolve('src/renderer/src/components/NowPlayingView.vue'),
    'utf8',
  )

  assert.match(nowPlaying, /Roon API 未提供码率/)
})

test('P1-D keeps local-library navigation in the sidebar and wires real genre and Roon playlist drill-down', async () => {
  const app = await readFile(path.resolve('src/renderer/src/App.vue'), 'utf8')
  const browse = await applicationSource('useRoonBrowse.ts')
  const navigation = await readFile(path.resolve('src/renderer/src/components/navigation.ts'), 'utf8')
  const artwork = await readFile(path.resolve('src/renderer/src/components/RoonArtwork.vue'), 'utf8')
  const trackTable = await readFile(path.resolve('src/renderer/src/components/media/TrackTable.vue'), 'utf8')

  assert.doesNotMatch(app, /roon-library-tabs|activeRoonCollection/)
  assert.match(navigation, /type: 'roon-genre'; reference: string/)
  assert.match(navigation, /type: 'roon-playlist'; reference: string/)
  assert.match(browse, /api\.getRoonGenreItems/)
  assert.match(browse, /api\.getRoonPlaylistTracks/)
  // 统一点击入口先保存当前描述符，再沿原类型导航；保护实际入口和两个目标。
  const openItem = app.match(/function openRoonLibraryItem\(item: RoonLibraryItem\): void \{([\s\S]*?)\n\}/)?.[1]
  assert.ok(openItem)
  assert.match(app, /currentView === 'roon-genres'[\s\S]*?@select="openRoonLibraryItem"/)
  assert.match(app, /currentView === 'roon-playlists'[\s\S]*?@select="openRoonLibraryItem"/)
  assert.match(openItem, /seedCurrentRoonDescriptor\(item\)[\s\S]*item\.kind === 'genre'\) navigateSource\(\{ type: 'roon-genre', reference: item\.reference \}\)/)
  assert.match(openItem, /item\.kind === 'playlist'\) navigateSource\(\{ type: 'roon-playlist', reference: item\.reference \}\)/)
  assert.match(artwork, /封面解码失败/)
  assert.match(trackTable, /Smart 匹配不唯一/)
})

test('queue item selection preserves the existing V1/V2 mixed queue', async () => {
  const playback = await applicationSource('usePlaybackSession.ts')
  const selectStart = playback.indexOf('async function playQueueItem')
  const toggleStart = playback.indexOf('async function togglePlayback', selectStart)
  assert.ok(selectStart >= 0 && toggleStart > selectStart)
  const selection = playback.slice(selectStart, toggleStart)

  assert.match(selection, /api\.playQueueIndex\(index\)/)
  assert.doesNotMatch(selection, /playRoonTrack\(|replaceQueue\(/)
})

test('V1 large track and queue lists use a bounded virtual window', async () => {
  const files = await sourceFiles(rendererRoot)
  const source = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n')
  assert.match(source, /calculateVirtualWindow/)
  assert.match(source, /VIRTUALIZATION_THRESHOLD/)
  assert.match(source, /QUEUE_VIRTUALIZATION_THRESHOLD/)
  assert.match(source, /is-virtualized/)
})

test('应用信息说明 FFmpeg 许可，参数文案区分显式转换与设备认证', async () => {
  const settings = await readFile(path.resolve('src/renderer/src/components/settings/SettingsView.vue'), 'utf8')
  const profile = await readFile(path.resolve('src/renderer/src/components/recording/RecordingProfileSettings.vue'), 'utf8')
  assert.match(settings, /FFmpeg 8\.1\.2/)
  assert.match(settings, /LGPL 2\.1 或更高版本/)
  assert.match(settings, /对应源码/)
  assert.match(profile, /明确选择转换执行/)
  assert.doesNotMatch(profile, /待接入|当前只编译同格式整数 PCM/)
})
