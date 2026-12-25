import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createLocalNameTransport,
  wrapNameSettingsWithAiHubPilot,
  type LocalNameAiHubReceipt,
  type LocalNameConfiguration,
  type MousaAiHubPilotEnv,
} from '../src/main/local-library-workbench/providers/index.js'
import { LocalProviderError } from '../src/main/local-library-workbench/providers/boundaries.js'

const sseOk = (jsonText: string, headers: Record<string, string> = {}) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: jsonText }, finish_reason: null }] })}\n\ndata: [DONE]\n`,
    {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-hub-request-id': 'req-mousa-001',
        'x-hub-instance-id': 'dgx-dual-vllm:vllm:1796465748:a9d89563',
        'x-hub-backend-locality': 'local',
        'x-trace-id': 'trace-mousa-001',
        ...headers,
      },
    },
  )

test('P3 Mousa AI Hub 试点默认关闭，开启后遵循共享协议契约 v1 并支持一键回退原路径', async () => {
  let env: MousaAiHubPilotEnv = {}
  const fallbackConfig: LocalNameConfiguration = { baseUrl: 'http://127.0.0.1:13012', model: 'orig-vllm-model' }
  const wrapped = wrapNameSettingsWithAiHubPilot(
    {
      getConfiguration: async backend => (backend === 'vllm' ? fallbackConfig : null),
      resolveSecret: async () => null,
    },
    () => env,
  )

  const seenRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
  const receipts: LocalNameAiHubReceipt[] = []
  const transport = createLocalNameTransport({
    getConfiguration: wrapped.getConfiguration,
    resolveSecret: wrapped.resolveSecret,
    onAiHubReceipt: r => receipts.push(r),
    fetch: async (url, init) => {
      seenRequests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      })
      return sseOk('{"artistName":"Synthetic Quartet","albumName":"Winter Etudes"}')
    },
  })

  // 1. 默认 OFF -> 100% 沿用原直连路径，不发 X-Hub-* 头与 Bearer
  const origOp = transport.suggest(
    { backend: 'vllm', systemPrompt: '返回JSON', userPrompt: 'Synthetic Quartet - Winter Etudes' },
    new AbortController().signal,
  )
  const origRes = await origOp
  await transport.join(origOp)
  assert.equal(origRes.backend, 'vllm')
  assert.equal(seenRequests[0]!.url, 'http://127.0.0.1:13012/v1/chat/completions')
  assert.equal(seenRequests[0]!.body.model, 'orig-vllm-model')
  assert.equal(seenRequests[0]!.headers.has('authorization'), false)
  assert.equal(seenRequests[0]!.headers.has('x-hub-privacy'), false)
  assert.equal(receipts.length, 0)

  // 2. 开启试点 -> 经 AI Hub 共享协议契约 v1 发起流式请求并记录脱敏实例回执
  env = {
    MOUSA_AI_HUB_ENABLED: '1',
    MOUSA_AI_HUB_URL: 'http://127.0.0.1:18080',
    MOUSA_AI_HUB_APP_KEY: 'ah_mousa_synthetic_key_never_leaks',
    MOUSA_AI_HUB_CAPABILITY: 'cap:mousa.name_suggest',
  }
  const hubOp = transport.suggest(
    { backend: 'vllm', systemPrompt: '返回JSON', userPrompt: 'Synthetic Quartet - Winter Etudes' },
    new AbortController().signal,
  )
  const hubRes = await hubOp
  await transport.join(hubOp)
  assert.equal(hubRes.content, '{"artistName":"Synthetic Quartet","albumName":"Winter Etudes"}')
  assert.equal(seenRequests[1]!.url, 'http://127.0.0.1:18080/v1/chat/completions')
  assert.equal(seenRequests[1]!.body.model, 'cap:mousa.name_suggest')
  assert.equal(seenRequests[1]!.body.stream, true)
  assert.equal(seenRequests[1]!.headers.get('authorization'), 'Bearer ah_mousa_synthetic_key_never_leaks')
  assert.equal(seenRequests[1]!.headers.get('x-hub-priority'), 'interactive')
  assert.equal(seenRequests[1]!.headers.get('x-hub-privacy'), 'local_only')
  assert.ok(seenRequests[1]!.headers.get('x-trace-id'))
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0]!.instanceId, 'dgx-dual-vllm:vllm:1796465748:a9d89563')
  assert.equal(receipts[0]!.backendLocality, 'local')

  // 3. 一键回退 -> 关闭环境变量即恢复原路径
  env = { MOUSA_AI_HUB_ENABLED: '0' }
  const rbOp = transport.suggest(
    { backend: 'vllm', systemPrompt: '返回JSON', userPrompt: 'Synthetic Quartet - Winter Etudes' },
    new AbortController().signal,
  )
  await rbOp
  await transport.join(rbOp)
  assert.equal(seenRequests[2]!.url, 'http://127.0.0.1:13012/v1/chat/completions')
  assert.equal(seenRequests[2]!.body.model, 'orig-vllm-model')
  assert.equal(seenRequests[2]!.headers.has('x-hub-privacy'), false)

  await transport.close()
})

test('P3 Mousa AI Hub 试点在错误路径绝不泄露 App Key', async () => {
  const wrapped = wrapNameSettingsWithAiHubPilot(
    { getConfiguration: async () => null, resolveSecret: async () => null },
    () => ({
      MOUSA_AI_HUB_ENABLED: '1',
      MOUSA_AI_HUB_URL: 'http://127.0.0.1:18080',
      MOUSA_AI_HUB_APP_KEY: 'ah_mousa_super_secret_token_999',
    }),
  )
  const transport = createLocalNameTransport({
    getConfiguration: wrapped.getConfiguration,
    resolveSecret: wrapped.resolveSecret,
    fetch: async () => new Response('{"error":{"code":"unauthenticated"}}', { status: 401 }),
  })
  await assert.rejects(
    transport.suggest({ backend: 'vllm', systemPrompt: 's', userPrompt: 'u' }, new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof LocalProviderError)
      assert.equal(err.code, 'status')
      assert.doesNotMatch(err.message + JSON.stringify(err), /ah_mousa_super_secret_token_999/u)
      return true
    },
  )
  await transport.close()
})
