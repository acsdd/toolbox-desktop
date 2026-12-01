import type { CompanionControlMethod } from '../../shared/companions'

type Route = { method: 'GET' | 'POST'; path: string; fields?: readonly string[]; defaultScenario?: 'now' | 'total' }

const ROUTES: Readonly<Record<CompanionControlMethod, Route>> = {
  status: { method: 'POST', path: '/api/llamafarm/status', fields: ['forceDetect'] },
  score: { method: 'POST', path: '/api/llamafarm/score', fields: ['scenario', 'search', 'minParams', 'maxParams', 'onlyReachable'], defaultScenario: 'now' },
  search: { method: 'POST', path: '/api/llamafarm/search', fields: ['query', 'scenario'] },
  quants: { method: 'POST', path: '/api/llamafarm/quants', fields: ['repo'] },
  install: { method: 'POST', path: '/api/llamafarm/install', fields: ['repo', 'quant', 'offload'] },
  remove: { method: 'POST', path: '/api/llamafarm/remove', fields: ['repo', 'model', 'runtime'] },
  progress: { method: 'GET', path: '/api/llamafarm/progress', fields: [] },
  cancel: { method: 'POST', path: '/api/llamafarm/cancel', fields: ['repo'] },
  refresh: { method: 'POST', path: '/api/llamafarm/refresh', fields: [] }
}

const STRING_LIMITS: Readonly<Record<string, number>> = {
  search: 200,
  query: 200,
  repo: 240,
  model: 240,
  quant: 100,
  runtime: 100
}

function validateBaseUrl(value: string): string {
  const target = new URL(value)
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(target.hostname) ||
      target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new TypeError('The Toolbox MCP control endpoint must be credential-free loopback HTTP.')
  }
  return target.origin
}

function sanitizeInput(route: Route, input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new TypeError('Companion control input must be an object.')
  const values = input as Record<string, unknown>
  const fields = route.fields ?? []
  if (Object.keys(values).some((key) => !fields.includes(key))) throw new Error('Companion control input contains unsupported fields.')
  const result: Record<string, unknown> = {}
  for (const field of fields) {
    const value = values[field]
    if (value === undefined) continue
    if (field === 'scenario') {
      if (value !== 'now' && value !== 'total') throw new TypeError('scenario must be "now" or "total".')
      result[field] = value
    } else if (field === 'onlyReachable' || field === 'forceDetect' || field === 'refresh') {
      if (typeof value !== 'boolean') throw new TypeError(`${field} must be a boolean.`)
      result[field] = value
    } else if (field === 'minParams' || field === 'maxParams' || field === 'offload') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > (field === 'offload' ? 1024 : 1_000_000)) {
        throw new TypeError(`${field} must be a whole number in the supported range.`)
      }
      result[field] = value
    } else {
      const limit = STRING_LIMITS[field]
      if (typeof value !== 'string' || value.length > limit!) throw new TypeError(`${field} must be a string of at most ${limit} characters.`)
      result[field] = value
    }
  }
  if (route.method === 'POST' && route.path === '/api/llamafarm/score' && result.scenario === undefined && route.defaultScenario) {
    result.scenario = route.defaultScenario
  }
  return result
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) throw new Error('Toolbox MCP returned a response that is too large.')
  if (!response.body) throw new Error('Toolbox MCP returned an empty response.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw new Error('Toolbox MCP returned a response that is too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = Buffer.concat(chunks)
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error('Toolbox MCP returned invalid JSON.')
  }
}

export interface McpCompanionControlOptions {
  baseUrl?: string
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  timeoutMs?: number
  maxResponseBytes?: number
}

export function createMcpCompanionControl(options: McpCompanionControlOptions = {}) {
  const baseUrl = validateBaseUrl(options.baseUrl ?? 'http://127.0.0.1:3851')
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000
  const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024

  return {
    async call(companionId: string, method: string, input: unknown = {}): Promise<unknown> {
      const normalizedId = companionId.trim().toLowerCase() === 'llamafarm' ? 'modelfarm' : companionId.trim().toLowerCase()
      if (normalizedId !== 'modelfarm') throw new Error('Only the Model Farm companion can use toolbox-control.')
      if (!Object.hasOwn(ROUTES, method)) throw new Error(`Companion control method "${method}" is not allowed.`)
      const route = ROUTES[method as CompanionControlMethod]
      const body = sanitizeInput(route, input)
      const target = new URL(route.path, baseUrl)
      let response: Response
      try {
        response = await fetchImpl(target, {
          method: route.method,
          headers: route.method === 'POST' ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
          ...(route.method === 'POST' ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs)
        })
      } catch (error) {
        throw new Error(`Toolbox MCP is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Toolbox MCP request failed with HTTP ${response.status}.`)
      }
      return readJson(response, maxResponseBytes)
    }
  }
}

export type McpCompanionControl = ReturnType<typeof createMcpCompanionControl>
