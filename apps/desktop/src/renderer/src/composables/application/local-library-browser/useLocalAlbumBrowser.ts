import { computed, getCurrentScope, nextTick, onScopeDispose, shallowReadonly, shallowRef } from 'vue'
import { logLibraryOperation } from '../../../../../../../../packages/bridge-core/src/shared/library-operation-log.js'
import { createLocalAlbumBrowserModel, LOCAL_ALBUM_ARTWORK_CACHE_BYTES, LOCAL_ALBUM_ARTWORK_COMPACT_CACHE_ENTRIES } from './model.js'
import type { LocalAlbumBrowserOptions } from './types.js'

/** Vue 只订阅纯读快照；生命周期由页面显式激活，离页与销毁不制造业务动作。 */
export function useLocalAlbumBrowser(options: LocalAlbumBrowserOptions) {
  const model = createLocalAlbumBrowserModel({ ...options, onChange: next => { snapshot.value = next; options.onChange?.(next) } })
  const snapshot = shallowRef(model.getSnapshot())
  if (getCurrentScope()) onScopeDispose(model.dispose)
  return { ...model, snapshot: shallowReadonly(snapshot), query: computed(() => snapshot.value.query), rootId: computed(() => snapshot.value.rootId), filter: computed(() => snapshot.value.filter),
    items: computed(() => snapshot.value.items), total: computed(() => snapshot.value.total), hasMore: computed(() => snapshot.value.hasMore), counts: computed(() => snapshot.value.counts),
    loaded: computed(() => snapshot.value.loaded), status: computed(() => snapshot.value.status), initialLoading: computed(() => snapshot.value.initialLoading), refreshing: computed(() => snapshot.value.refreshing),
    loadingMore: computed(() => snapshot.value.loadingMore), error: computed(() => snapshot.value.error), refreshError: computed(() => snapshot.value.refreshError), loadMoreError: computed(() => snapshot.value.loadMoreError),
    stale: computed(() => snapshot.value.stale), reconciling: computed(() => snapshot.value.reconciling === true), scrollTop: computed(() => snapshot.value.scrollTop), selectedAlbum: computed(() => snapshot.value.selectedAlbum), tracks: computed(() => snapshot.value.tracks),
    trackTotal: computed(() => snapshot.value.trackTotal), tracksHasMore: computed(() => snapshot.value.tracksHasMore), detailStatus: computed(() => snapshot.value.detailStatus),
    detailLoading: computed(() => snapshot.value.detailLoading), detailRefreshing: computed(() => snapshot.value.detailRefreshing), detailLoadingMore: computed(() => snapshot.value.detailLoadingMore),
    detailError: computed(() => snapshot.value.detailError), detailRefreshError: computed(() => snapshot.value.detailRefreshError), detailLoadMoreError: computed(() => snapshot.value.detailLoadMoreError),
    detailStale: computed(() => snapshot.value.detailStale), returnTarget: computed(() => snapshot.value.returnTarget), artwork: computed(() => snapshot.value.artwork),
    backgroundArtwork: computed(() => snapshot.value.backgroundArtwork) }
}

/** 唯一的本地封面墙，离页释放解码资源。 */
export function useLocalAlbumGallery(options: LocalAlbumBrowserOptions) {
  const sharedOptions = { ...options,
    backgroundLoading: options.backgroundLoading ?? true,
    backgroundArtworkLoading: options.backgroundArtworkLoading ?? false,
    compactGridArtwork: options.compactGridArtwork ?? true,
    reuseLoadedOnActivate: options.reuseLoadedOnActivate ?? true,
    artworkCacheBytes: Math.min(options.artworkCacheBytes ?? LOCAL_ALBUM_ARTWORK_CACHE_BYTES, LOCAL_ALBUM_ARTWORK_CACHE_BYTES),
    artworkCacheEntries: Math.min(options.artworkCacheEntries ?? LOCAL_ALBUM_ARTWORK_COMPACT_CACHE_ENTRIES, LOCAL_ALBUM_ARTWORK_COMPACT_CACHE_ENTRIES) }
  const browser = useLocalAlbumBrowser(sharedOptions)
  return {
    ...browser,
    async activate(activateOptions?: { deferGallery?: boolean }) {
      const started = performance.now()
      await browser.activate(activateOptions)
      if (activateOptions?.deferGallery) return
      await nextTick()
      if (browser.snapshot.value.active) logLibraryOperation('ui', 'albums.first-screen', browser.loaded.value ? 'complete' : 'error', {
        elapsedMs: Math.max(0, performance.now() - started), count: browser.items.value.length, total: browser.total.value,
      })
    },
  }
}
