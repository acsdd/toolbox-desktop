import assert from 'node:assert/strict'
import test from 'node:test'
import { createMcpCompanionControl } from '../src/main/services/companion-control.ts'

const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' }
})

test('maps exactly the supported companion methods to fixed Model Farm MCP endpoints', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const control = createMcpCompanionControl({
    baseUrl: 'http://127.0.0.1:3851',
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} })
      return jsonResponse({ ok: true })
    }
  })

  await control.call('modelfarm', 'status', {})
  await control.call('modelfarm', 'score', { scenario: 'now', search: 'qwen', minParams: 1, maxParams: 8, onlyReachable: true })
  await control.call('modelfarm', 'search', { query: 'qwen', scenario: 'total' })
  await control.call('modelfarm', 'quants', { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF' })
  await control.call('modelfarm', 'install', { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', quant: 'Q4_K_M', offload: 99 })
  await control.call('modelfarm', 'remove', { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', model: 'qwen2.5:1.5b', runtime: 'ollama' })
  await control.call('modelfarm', 'refresh', {})
  await control.call('modelfarm', 'cancel', { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF' })
  await control.call('modelfarm', 'progress', {})

  assert.deepEqual(calls.map((call) => call.url), [
    'http://127.0.0.1:3851/api/llamafarm/status',
    'http://127.0.0.1:3851/api/llamafarm/score',
    'http://127.0.0.1:3851/api/llamafarm/search',
    'http://127.0.0.1:3851/api/llamafarm/quants',
    'http://127.0.0.1:3851/api/llamafarm/install',
    'http://127.0.0.1:3851/api/llamafarm/remove',
    'http://127.0.0.1:3851/api/llamafarm/refresh',
    'http://127.0.0.1:3851/api/llamafarm/cancel',
    'http://127.0.0.1:3851/api/llamafarm/progress'
  ])
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {})
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), { scenario: 'now', search: 'qwen', minParams: 1, maxParams: 8, onlyReachable: true })
  assert.deepEqual(JSON.parse(String(calls[2]?.init.body)), { query: 'qwen', scenario: 'total' })
  assert.deepEqual(JSON.parse(String(calls[3]?.init.body)), { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF' })
  assert.deepEqual(JSON.parse(String(calls[4]?.init.body)), { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', quant: 'Q4_K_M', offload: 99 })
  assert.deepEqual(JSON.parse(String(calls[5]?.init.body)), { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF', model: 'qwen2.5:1.5b', runtime: 'ollama' })
  assert.deepEqual(JSON.parse(String(calls[6]?.init.body)), {})
  assert.deepEqual(JSON.parse(String(calls[7]?.init.body)), { repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF' })
  assert.equal(calls[8]?.init.method, 'GET')
  assert.equal(calls.filter((call) => call.init.method === 'GET').length, 1)
  assert.equal(calls.every((call) => call.init.redirect === 'error'), true)
})

test('rejects unknown companions, methods, inputs, and remote endpoints before fetch', async () => {
  let requests = 0
  const control = createMcpCompanionControl({
    baseUrl: 'http://127.0.0.1:3851',
    fetch: async () => {
      requests += 1
      return jsonResponse({})
    }
  })
  await assert.rejects(control.call('other', 'status', {}), /Only the Model Farm/i)
  await assert.rejects(control.call('llamafarm', 'settingsWrite', {}), /not allowed/i)
  await assert.rejects(control.call('modelfarm', 'score', { endpoint: 'https://example.com' }), /unsupported fields/i)
  await assert.rejects(control.call('modelfarm', 'score', { scenario: 'later' }), /scenario/i)
  assert.equal(requests, 0)
  assert.throws(() => createMcpCompanionControl({ baseUrl: 'https://example.com', fetch: async () => jsonResponse({}) }), /loopback/i)
})

test('rejects unsupported management methods and install runtime selection before fetch', async () => {
  let requests = 0
  const control = createMcpCompanionControl({
    fetch: async () => {
      requests += 1
      return jsonResponse({})
    }
  })

  for (const method of ['catalog', 'runNow', 'grade', 'runtimeStatus', 'runtimeModels', 'runtimeUse', 'runtimeInstall']) {
    await assert.rejects(control.call('modelfarm', method, {}), /not allowed/i)
  }
  await assert.rejects(
    control.call('modelfarm', 'install', { repo: 'Qwen/test', runtime: 'ollama' }),
    /unsupported fields/i
  )
  assert.equal(requests, 0)
})

test('rejects fractional parameter counts and GPU offload before fetch', async () => {
  let requests = 0
  const control = createMcpCompanionControl({
    fetch: async () => {
      requests += 1
      return jsonResponse({})
    }
  })

  await assert.rejects(control.call('modelfarm', 'score', { minParams: 1.5 }), /whole number|integer/i)
  await assert.rejects(control.call('modelfarm', 'score', { maxParams: 8.5 }), /whole number|integer/i)
  await assert.rejects(control.call('modelfarm', 'install', { repo: 'Qwen/test', offload: 2.5 }), /whole number|integer/i)
  assert.equal(requests, 0)
})

test('cancels an HTTP error response body before surfacing the status', async () => {
  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() { canceled = true }
  })
  const control = createMcpCompanionControl({ fetch: async () => new Response(body, { status: 503 }) })

  await assert.rejects(control.call('modelfarm', 'status', {}), /503/)
  assert.equal(canceled, true)
})

test('surfaces HTTP and oversized-response failures without returning partial data', async () => {
  const unavailable = createMcpCompanionControl({
    baseUrl: 'http://127.0.0.1:3851',
    fetch: async () => jsonResponse({ error: 'stopped' }, 503)
  })
  await assert.rejects(unavailable.call('modelfarm', 'status', {}), /503/)
  const oversized = createMcpCompanionControl({
    baseUrl: 'http://127.0.0.1:3851',
    maxResponseBytes: 32,
    fetch: async () => jsonResponse({ value: 'x'.repeat(100) })
  })
  await assert.rejects(oversized.call('modelfarm', 'status', {}), /too large/i)
})
