import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import type { MarketplaceRequirements, TwidgetExpectation } from '@toolbox/widgets'
import type { CompanionInfo } from '../../shared/companions.ts'
import { readCompanionArtifact, type CompanionService } from './companions.ts'

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isUncPath = (value: string) => value.startsWith('\\\\') || value.startsWith('//')

type CompanionExpectation = Required<TwidgetExpectation>

export interface DesktopCompanionMarketplaceOptions {
  baseUrl?: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxResponseBytes?: number
  stagingRoot: string
  host: { application: 'toolbox-desktop'; version: string; capabilities: string[] }
  service: Pick<CompanionService, 'installBytes'>
}

export interface DesktopCompanionMarketplace {
  installModelFarm(id?: string): Promise<CompanionInfo>
}

function endpoint(value: string | undefined): string {
  const target = new URL(value ?? 'http://127.0.0.1:3851')
  if (
    target.protocol !== 'http:' || !LOOPBACK_HOSTS.has(target.hostname) ||
    target.username || target.password || target.pathname !== '/' || target.search || target.hash
  ) {
    throw new TypeError('The Toolbox MCP marketplace endpoint must be credential-free loopback HTTP.')
  }
  return target.origin
}

function validateHost(value: DesktopCompanionMarketplaceOptions['host']): DesktopCompanionMarketplaceOptions['host'] {
  if (
    value.application !== 'toolbox-desktop' || typeof value.version !== 'string' ||
    !VERSION_PATTERN.test(value.version) || !Array.isArray(value.capabilities) ||
    value.capabilities.length === 0 || value.capabilities.length > 32 ||
    !value.capabilities.every((item) => typeof item === 'string' && CAPABILITY_PATTERN.test(item)) ||
    new Set(value.capabilities).size !== value.capabilities.length
  ) {
    throw new TypeError('A valid Toolbox Desktop host is required.')
  }
  return { ...value, capabilities: [...value.capabilities] }
}

function requirements(value: unknown): MarketplaceRequirements {
  if (
    !isRecord(value) || value.application !== 'toolbox-desktop' ||
    typeof value.minVersion !== 'string' || !VERSION_PATTERN.test(value.minVersion) ||
    (value.maxVersion !== undefined && (typeof value.maxVersion !== 'string' || !VERSION_PATTERN.test(value.maxVersion))) ||
    !Array.isArray(value.capabilities) || value.capabilities.length === 0 || value.capabilities.length > 32 ||
    !value.capabilities.every((item) => typeof item === 'string' && CAPABILITY_PATTERN.test(item))
  ) {
    throw new Error('The Model Farm registry entry has invalid Desktop requirements.')
  }
  const capabilities = value.capabilities as string[]
  if (new Set(capabilities).size !== capabilities.length) {
    throw new Error('The Model Farm registry entry has duplicate Desktop capabilities.')
  }
  return {
    application: 'toolbox-desktop',
    minVersion: value.minVersion,
    ...(value.maxVersion === undefined ? {} : { maxVersion: value.maxVersion as string }),
    capabilities: [...capabilities]
  }
}

function positiveSize(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}

function artifact(value: unknown): CompanionExpectation {
  if (
    !isRecord(value) || value.format !== 'toolbox-widget' || value.version !== 1 ||
    typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256) ||
    !positiveSize(value.compressedBytes) || !positiveSize(value.uncompressedBytes) ||
    !isRecord(value.signature) || value.signature.algorithm !== 'ed25519' ||
    typeof value.signature.keyId !== 'string' || !CAPABILITY_PATTERN.test(value.signature.keyId)
  ) {
    throw new Error('The Model Farm registry entry has invalid signed artifact metadata.')
  }
  return {
    id: 'modelfarm',
    version: '',
    sha256: value.sha256,
    compressedBytes: value.compressedBytes,
    uncompressedBytes: value.uncompressedBytes
  }
}

function discover(value: unknown): { version: string; expected: CompanionExpectation } {
  if (!isRecord(value) || !Array.isArray(value.modules)) {
    throw new Error('The Toolbox MCP marketplace returned an invalid registry.')
  }
  const entry = value.modules.find((item) => isRecord(item) && item.id === 'modelfarm')
  if (
    !isRecord(entry) || entry.type !== 'widget' ||
    typeof entry.version !== 'string' || !VERSION_PATTERN.test(entry.version) ||
    entry.activationPolicy !== 'explicit' || !isRecord(entry.source) ||
    entry.source.kind !== 'bundled-companion' || entry.source.reference !== 'toolbox-mcp:modelfarm.twidget'
  ) {
    throw new Error('The canonical Model Farm companion is unavailable from Toolbox MCP.')
  }
  requirements(entry.requirements)
  return { version: entry.version, expected: { ...artifact(entry.artifact), id: 'modelfarm', version: entry.version } }
}

function staged(value: unknown, expected: CompanionExpectation, fallbackStagingRoot: string): { path: string; stagingRoot: string } {
  if (
    !isRecord(value) || value.moduleId !== 'modelfarm' || value.status !== 'ready-for-desktop' ||
    value.desktopActionRequired !== true || !isRecord(value.companion)
  ) {
    throw new Error('Toolbox MCP did not return a ready-for-desktop Model Farm companion.')
  }
  const companion = value.companion
  for (const key of ['id', 'version', 'sha256', 'compressedBytes', 'uncompressedBytes'] as const) {
    if (companion[key] !== expected[key]) {
      throw new Error(`Staged Model Farm ${key} metadata does not match the registry artifact.`)
    }
  }
  if (typeof companion.path !== 'string' || !isAbsolute(companion.path) || isUncPath(companion.path)) {
    throw new Error('Toolbox MCP returned a companion path that is not an absolute local path.')
  }
  if (win32.basename(companion.path) !== `${expected.version}-${expected.sha256}.twidget`) {
    throw new Error('The staged Model Farm path does not match its signed identity.')
  }
  const stagingRoot = companion.stagingRoot ?? fallbackStagingRoot
  if (typeof stagingRoot !== 'string' || !isAbsolute(stagingRoot) || isUncPath(stagingRoot)) {
    throw new Error('Toolbox MCP returned a staging root that is not an absolute local path.')
  }
  return { path: companion.path, stagingRoot }
}

async function readStaged(path: string, expected: CompanionExpectation, stagingRoot: string): Promise<Uint8Array> {
  const root = resolve(stagingRoot)
  const candidate = resolve(path)
  const expectedRelative = join('modelfarm', `${expected.version}-${expected.sha256}.twidget`)
  const lexicalRelative = relative(root, candidate)
  if (lexicalRelative !== expectedRelative) {
    throw new Error('The staged Model Farm artifact is outside its authoritative staging location.')
  }
  const [resolvedRoot, resolvedCandidate] = await Promise.all([realpath(root), realpath(candidate)])
  if (relative(resolvedRoot, resolvedCandidate) !== expectedRelative) {
    throw new Error('The staged Model Farm artifact resolves outside its authoritative staging location.')
  }
  const bytes = await readCompanionArtifact(resolvedCandidate, expected.compressedBytes)
  if (bytes.byteLength !== expected.compressedBytes) {
    throw new Error('The staged Model Farm compressed size does not match its signed metadata.')
  }
  return bytes
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxResponseBytes: number
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    let response: Response
    try {
      response = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Toolbox MCP marketplace is unavailable: ${reason}`)
    }
    if (!response.ok) throw new Error(`Toolbox MCP marketplace returned HTTP ${response.status}.`)
    const declared = response.headers.get('content-length')
    if (declared !== null && Number(declared) > maxResponseBytes) {
      await response.body?.cancel().catch(() => {})
      throw new Error('The Toolbox MCP marketplace response is too large.')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('The Toolbox MCP marketplace returned no response body.')
    const chunks: Uint8Array[] = []
    let total = 0
    const cancelBody = () => { void reader.cancel().catch(() => {}) }
    controller.signal.addEventListener('abort', cancelBody, { once: true })
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        total += part.value.byteLength
        if (total > maxResponseBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('The Toolbox MCP marketplace response is too large.')
        }
        chunks.push(part.value)
      }
      if (controller.signal.aborted) throw new Error('Toolbox MCP marketplace request timed out.')
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Toolbox MCP marketplace request timed out.')
      throw error
    } finally {
      controller.signal.removeEventListener('abort', cancelBody)
      reader.releaseLock()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      throw new Error('Toolbox MCP marketplace returned invalid JSON.')
    }
  } finally {
    clearTimeout(timer)
  }
}

export function createDesktopCompanionMarketplace(
  options: DesktopCompanionMarketplaceOptions
): DesktopCompanionMarketplace {
  const baseUrl = endpoint(options.baseUrl)
  if (typeof options.stagingRoot !== 'string' || !isAbsolute(options.stagingRoot) || isUncPath(options.stagingRoot)) {
    throw new TypeError('The companion staging root must be an absolute local path.')
  }
  const stagingRoot = resolve(options.stagingRoot)
  const host = validateHost(options.host)
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 30_000
  const maxResponseBytes = options.maxResponseBytes ?? 2 * 1024 * 1024
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000 ||
      !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0 || maxResponseBytes > 16 * 1024 * 1024) {
    throw new TypeError('Marketplace request limits must be positive and bounded.')
  }

  return {
    async installModelFarm(id = 'modelfarm'): Promise<CompanionInfo> {
      const requested = typeof id === 'string' ? id.trim().toLowerCase() : ''
      if (requested !== 'modelfarm' && requested !== 'llamafarm') {
        throw new Error('Only the Model Farm companion can be installed from Toolbox MCP.')
      }
      const registry = await requestJson(
        fetchImpl, `${baseUrl}/api/marketplace/list`, { method: 'GET' }, timeoutMs, maxResponseBytes
      )
      const discovered = discover(registry)
      const result = await requestJson(
        fetchImpl,
        `${baseUrl}/api/marketplace/install-desktop`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'modelfarm', host })
        },
        timeoutMs,
        maxResponseBytes
      )
      const output = staged(result, discovered.expected, stagingRoot)
      const bytes = await readStaged(output.path, discovered.expected, output.stagingRoot)
      const installed = await options.service.installBytes(bytes, discovered.expected)
      const { artifactPath: _artifactPath, ...info } = installed
      return info
    }
  }
}
