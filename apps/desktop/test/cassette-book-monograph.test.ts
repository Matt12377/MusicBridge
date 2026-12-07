import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createCassetteCatalogService, installCassetteCatalogHandlers } from '../src/main/cassette-catalog-service.js'

const sha = 'b'.repeat(64)
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

async function createSyntheticBookArchive(dataDir: string): Promise<void> {
  const archiveDir = path.join(dataDir, 'reference-archives', sha)
  const rootName = 'SyntheticBook_r3'
  const contentRoot = path.join(archiveDir, 'files', rootName)
  await mkdir(path.join(contentRoot, 'catalog'), { recursive: true })
  await mkdir(path.join(contentRoot, 'source', 'pages'), { recursive: true })
  await mkdir(path.join(archiveDir, 'records'), { recursive: true })

  for (const pageId of ['intro_01', 'intro_02', 'intro_03', 'tdk_00', 'tdk_24', 'tdk_26', 'fuji_axia_00']) {
    await writeFile(path.join(contentRoot, 'source', 'pages', `${pageId}.jpg`), jpegBytes)
  }

  const panelsDoc = {
    schema: 'test',
    pages: [
      { source_page_id: 'intro_01', printed_page: '', role: 'book_cover', page_text_zh: '磁带·随身听 完全收藏手册\nCASSETTE TAPE COMPLETE BOOK' },
      { source_page_id: 'intro_02', printed_page: '001', role: 'preface_and_source_scope', page_text_zh: '1962年飞利浦发明紧凑型盒式磁带。' },
      { source_page_id: 'intro_03', printed_page: '002', role: 'history_caption', page_text_zh: '1966年免费公开飞利浦标准规格。' },
      { source_page_id: 'tdk_00', printed_page: '004', role: 'brand_introduction', page_text_zh: 'TDK 品牌介绍\n1935年成立东京电气化学工业株式会社，开启铁氧体磁带时代。' },
      { source_page_id: 'tdk_24', printed_page: '028', role: 'editorial_feature', page_text_zh: '1979 TDK METAL MA-R 日本首款金属压铸框架磁带。' },
      { source_page_id: 'tdk_26', printed_page: '030', role: 'chronological_table', page_text_zh: 'TDK 年份总表' },
      { source_page_id: 'fuji_axia_00', printed_page: '092', role: 'brand_introduction', page_text_zh: 'FUJI | AXIA 1934年富士胶片起家。' },
    ],
    panels: [
      {
        panel_id: 'p1',
        source_page_id: 'tdk_24',
        printed_page: '028',
        canonical_reference_ids: ['mbref-tdk-ma-r'],
        heading_raw: 'MA-R 1979',
        summary_zh: '采用压铸金属框架与透明带壳的传奇四类金属带。',
        transcription_zh: '1979年5月10日发售。',
      },
    ],
  }
  await writeFile(path.join(contentRoot, 'catalog', 'source_text_panels.json'), JSON.stringify(panelsDoc), 'utf8')

  const packBuf = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    bookId: 'synthetic-book',
    title: '磁带·随身听 完全收藏手册',
    sourceVersion: 'r3-test',
    items: [],
  }), 'utf8')
  const indexBuf = Buffer.from(JSON.stringify({ references: {}, assets: {} }), 'utf8')
  const entriesBuf = Buffer.from('[]', 'utf8')
  const containerBuf = Buffer.from('PK\x05\x06' + '\x00'.repeat(18), 'binary')
  await writeFile(path.join(archiveDir, 'pack.json'), packBuf)
  await writeFile(path.join(archiveDir, 'index.json'), indexBuf)
  await writeFile(path.join(archiveDir, 'entries.json'), entriesBuf)
  await writeFile(path.join(archiveDir, 'container.zip'), containerBuf)
  const stat = await (await import('node:fs/promises')).lstat(path.join(archiveDir, 'container.zip'), { bigint: true })
  const manifest = {
    schema: 1,
    sha256: sha,
    root: `${rootName}/`,
    summary: {
      sha256: sha,
      zipBytes: containerBuf.length,
      bookId: 'synthetic-book',
      title: '磁带·随身听 完全收藏手册',
      sourceVersion: 'r3-test',
      itemCount: 0,
      assetCount: 0,
      primaryCount: 0,
      missingPrimaryCount: 0,
      realPhotoCount: 0,
      opaqueDisplayCount: 0,
    },
    container: { dev: String(stat.dev), ino: String(stat.ino), size: Number(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) },
    index: { path: 'index.json', sha256: digest(indexBuf), bytes: indexBuf.length },
    pack: { path: 'pack.json', sha256: digest(packBuf), bytes: packBuf.length },
    entries: { path: 'entries.json', sha256: digest(entriesBuf), bytes: entriesBuf.length },
    records: {},
  }
  await writeFile(path.join(archiveDir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
}

test('只读原书专著索引提取章节、进化史、旗舰专题、年代总表与页码元数据', async t => {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mb-monograph-')))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await createSyntheticBookArchive(dataDir)

  const service = createCassetteCatalogService({
    dataDirectory: () => dataDir,
    chooseArchive: async () => null,
    request: (async () => { throw new Error('unused') }) as never,
  })

  const mono = await service.monograph({ sha256: sha })
  assert.ok(mono)
  assert.equal(mono.bookTitle, '磁带·随身听 完全收藏手册')
  assert.equal(mono.bookSubtitle, 'CASSETTE TAPE COMPLETE BOOK')
  assert.equal(mono.coverPage?.pageId, 'intro_01')
  assert.equal(mono.preface?.printedPages, 'p.001')
  assert.equal(mono.historyEssays.length, 1)
  assert.equal(mono.featureArticles.length, 1)
  assert.equal(mono.featureArticles[0]?.title, '1979 TDK METAL MA-R')
  assert.equal(mono.brandChapters.TDK?.printedPage, 'p.004')
  assert.equal(mono.brandChapters.TDK?.chronologyPages.length, 1)
  assert.equal(mono.brandChapters.TDK?.chronologyPages[0]?.pageId, 'tdk_26')
  assert.equal(mono.brandChapters.FUJI?.displayName, 'FUJI · AXIA')
  assert.equal(mono.brandChapters.AXIA?.displayName, 'FUJI · AXIA')
  assert.equal(mono.refMeta['mbref-tdk-ma-r']?.bookYear, '1979')
  assert.equal(mono.refMeta['mbref-tdk-ma-r']?.sourcePageId, 'tdk_24')
  assert.equal(mono.refMeta['mbref-tdk-ma-r']?.printedPage, '028')

  const validPage = await service.pageImage(`musicbridge://app/reference-pages/${sha}/tdk_26`, 'GET')
  assert.equal(validPage.status, 200)
  assert.equal(validPage.headers.get('Content-Type'), 'image/jpeg')
  assert.equal(validPage.headers.get('Cache-Control'), 'no-store')
  assert.equal(validPage.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.deepEqual(Buffer.from(await validPage.arrayBuffer()), jpegBytes)

  for (const bad of [
    `https://app/reference-pages/${sha}/tdk_26`,
    `musicbridge://other/reference-pages/${sha}/tdk_26`,
    `musicbridge://app/reference-pages/${sha}/tdk_26?x=1`,
    `musicbridge://app/reference-pages/${sha}/..%2Fmanifest`,
    `musicbridge://app/reference-pages/${sha}/missing_page`,
    'musicbridge://app/reference-pages/not-a-hash/tdk_26',
  ]) {
    assert.equal((await service.pageImage(bad, 'GET')).status, 404, bad)
  }
  assert.equal((await service.pageImage(`musicbridge://app/reference-pages/${sha}/tdk_26`, 'POST')).status, 404)
})

test('cassetteCatalog:book-monograph IPC 强制核验可信渲染器来源', async () => {
  const handlers = new Map<string, (event: { trusted: boolean }, value?: unknown) => unknown>()
  installCassetteCatalogHandlers<{ trusted: boolean }>({
    handle: (ch, fn) => handlers.set(ch, fn),
    requireTrusted: (ev) => { if (!ev.trusted) throw new Error('UNTRUSTED') },
    service: {
      controlPreview: () => null,
      pick: async () => null,
      detail: async () => { throw new Error('unused') },
      image: async () => new Response(null, { status: 404 }),
      monograph: async () => null,
    },
  })
  const handler = handlers.get('cassetteCatalog:book-monograph')
  assert.ok(handler)
  await assert.rejects(() => Promise.resolve(handler({ trusted: false }, { sha256: sha })), /UNTRUSTED/u)
  assert.equal(await handler({ trusted: true }, { sha256: sha }), null)
})
