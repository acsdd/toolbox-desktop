import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import {
  DEFAULT_TWIDGET_LIMITS,
  installTwidget,
  verifyTwidget,
  type MarketplaceRequirements,
  type TwidgetExpectation,
  type TwidgetManifest,
  type TwidgetVerifierOptions,
  type VerifiedTwidget
} from '@toolbox/widgets'
import type { CompanionInfo } from '../../shared/companions'

const STATE_FORMAT = 'toolbox-desktop-companions'
const STATE_VERSION = 1
const MAX_COMPANIONS = 64
// Keep in sync with the signed marketplace module-id policy.
const ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const COMPANION_SCHEME = 'toolbox-companion:'
const MIGRATION_ALIASES: Readonly<Record<string, string>> = { llamafarm: 'modelfarm' }

interface StoredCompanion {
  id: string
  name: string
  version: string
  sha256: string
  compressedBytes: number
  uncompressedBytes: number
  installedAt: string
  signature: { algorithm: 'ed25519'; keyId: string }
  requirements: MarketplaceRequirements
}

interface CompanionState {
  format: typeof STATE_FORMAT
  formatVersion: typeof STATE_VERSION
  installed: StoredCompanion[]
  active: string[]
}

export interface InstalledCompanion extends CompanionInfo {
  /** Main-process-only location derived from the signed identity fields. */
  artifactPath: string
}

export interface HostedCompanion {
  id: string
  version: string
  sha256: string
  manifest: TwidgetManifest
  files: VerifiedTwidget['files']
  entryUrl: string
}

export interface CompanionServiceOptions {
  statePath: string
  installRoot: string
  stagingRoot: string
  quarantineRoot: string
  artifactRoot: string
  host: { version: string; capabilities: readonly string[] }
  verifierOptions: TwidgetVerifierOptions
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function validRequirements(value: unknown): value is MarketplaceRequirements {
  if (!isRecord(value) || value.application !== 'toolbox-desktop' ||
      typeof value.minVersion !== 'string' || !VERSION_PATTERN.test(value.minVersion) ||
      (value.maxVersion !== undefined && (typeof value.maxVersion !== 'string' || !VERSION_PATTERN.test(value.maxVersion))) ||
      !Array.isArray(value.capabilities) || value.capabilities.length === 0 || value.capabilities.length > 32 ||
      !value.capabilities.every((item) => typeof item === 'string' && CAPABILITY_PATTERN.test(item))) return false
  const capabilities = value.capabilities as string[]
  return capabilities.every((item, index) => capabilities.indexOf(item) === index)
}

function validStoredCompanion(value: unknown): value is StoredCompanion {
  if (!isRecord(value) || typeof value.id !== 'string' || !ID_PATTERN.test(value.id) ||
      typeof value.name !== 'string' || value.name.trim().length === 0 || value.name.length > 100 ||
      typeof value.version !== 'string' || !VERSION_PATTERN.test(value.version) ||
      typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256) ||
      !Number.isSafeInteger(value.compressedBytes) || (value.compressedBytes as number) <= 0 ||
      !Number.isSafeInteger(value.uncompressedBytes) || (value.uncompressedBytes as number) <= 0 ||
      typeof value.installedAt !== 'string' || !ISO_UTC_PATTERN.test(value.installedAt) ||
      !isRecord(value.signature) || value.signature.algorithm !== 'ed25519' ||
      typeof value.signature.keyId !== 'string' || !CAPABILITY_PATTERN.test(value.signature.keyId) ||
      !validRequirements(value.requirements)) return false
  return true
}

function validState(value: unknown): value is CompanionState {
  if (!isRecord(value) || value.format !== STATE_FORMAT || value.formatVersion !== STATE_VERSION) {
    throw new Error('Companion state has an unsupported format.')
  }
  if (!Array.isArray(value.installed) || value.installed.length > MAX_COMPANIONS || !value.installed.every(validStoredCompanion) ||
      !Array.isArray(value.active) || value.active.length > MAX_COMPANIONS ||
      !value.active.every((id) => typeof id === 'string' && ID_PATTERN.test(id))) {
    throw new Error('Companion state is malformed.')
  }
  const ids = value.installed.map((item) => item.id)
  if (new Set(ids).size !== ids.length || new Set(value.active).size !== value.active.length ||
      value.active.some((id) => !ids.includes(id))) throw new Error('Companion state is malformed.')
  return true
}

function emptyState(): CompanionState {
  return { format: STATE_FORMAT, formatVersion: STATE_VERSION, installed: [], active: [] }
}

function versionParts(value: string): { core: [number, number, number]; prerelease: string | null } {
  const withoutBuild = value.split('+', 1)[0]!
  const separator = withoutBuild.indexOf('-')
  const core = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator)
  const prerelease = separator === -1 ? null : withoutBuild.slice(separator + 1)
  const parts = core.split('.').map(Number) as [number, number, number]
  return { core: parts, prerelease }
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index]! - b.core[index]!
    if (difference !== 0) return difference
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const aParts = a.prerelease.split('.')
  const bParts = b.prerelease.split('.')
  for (let index = 0; index < Math.max(aParts.length, bParts.length); index += 1) {
    const av = aParts[index]
    const bv = bParts[index]
    if (av === undefined) return -1
    if (bv === undefined) return 1
    if (av === bv) continue
    const an = /^\d+$/.test(av)
    const bn = /^\d+$/.test(bv)
    if (an && bn) return Number(av) - Number(bv)
    if (an !== bn) return an ? -1 : 1
    return av < bv ? -1 : 1
  }
  return 0
}

export function assertCompanionHost(requirements: MarketplaceRequirements, host: CompanionServiceOptions['host']): void {
  if (!VERSION_PATTERN.test(host.version)) throw new TypeError('Toolbox Desktop has an invalid application version.')
  if (compareVersions(host.version, requirements.minVersion) < 0 ||
      (requirements.maxVersion !== undefined && compareVersions(host.version, requirements.maxVersion) > 0)) {
    const range = requirements.maxVersion ? `${requirements.minVersion} through ${requirements.maxVersion}` : `${requirements.minVersion} or later`
    throw new Error(`This companion requires version ${range}. Toolbox Desktop is ${host.version}.`)
  }
  const missing = requirements.capabilities.filter((capability) => !host.capabilities.includes(capability))
  if (missing.length > 0) throw new Error(`This companion requires capabilities: ${missing.join(', ')}.`)
}

export function canonicalCompanionId(id: string): string {
  if (typeof id !== 'string' || id.trim().length === 0) throw new Error('Select a companion.')
  const normalized = id.trim().toLowerCase()
  const canonical = MIGRATION_ALIASES[normalized] ?? normalized
  if (!ID_PATTERN.test(canonical)) throw new Error('Select a valid companion.')
  return canonical
}

function artifactPath(root: string, companion: StoredCompanion): string {
  return join(root, companion.id, companion.version, `${companion.sha256}.twidget`)
}

function info(companion: StoredCompanion, state: CompanionState): CompanionInfo {
  return { ...companion, requirements: { ...companion.requirements, capabilities: [...companion.requirements.capabilities] }, active: state.active.includes(companion.id) }
}

function contentType(path: string): string {
  switch (path.split('.').pop()?.toLowerCase()) {
    case 'html': return 'text/html; charset=utf-8'
    case 'js': return 'text/javascript; charset=utf-8'
    case 'css': return 'text/css; charset=utf-8'
    case 'json': return 'application/json; charset=utf-8'
    case 'svg': return 'image/svg+xml'
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    case 'woff': return 'font/woff'
    case 'woff2': return 'font/woff2'
    case 'txt': return 'text/plain; charset=utf-8'
    default: return 'application/octet-stream'
  }
}

export function resolveCompanionAsset(hosted: HostedCompanion, requestUrl: string): { data: Uint8Array; contentType: string } | null {
  let target: URL
  try {
    target = new URL(requestUrl)
  } catch {
    return null
  }
  if (target.protocol !== COMPANION_SCHEME || target.hostname !== hosted.id || target.port || target.username || target.password ||
      target.search || target.hash) return null
  let path: string
  try {
    path = decodeURIComponent(target.pathname.slice(1))
  } catch {
    return null
  }
  if (!path || path.includes('\\') || path.includes('\0') || path.startsWith('/')) return null
  const file = hosted.files.find((candidate) => candidate.path === path)
  return file ? { data: file.data, contentType: contentType(path) } : null
}

export async function readCompanionArtifact(
  sourcePath: string,
  maxBytes: number,
  openFile: typeof open = open
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('The companion archive size limit is invalid.')
  const handle = await openFile(sourcePath, 'r')
  try {
    const source = await handle.stat()
    if (!source.isFile()) throw new Error('Select a regular signed .twidget file.')
    if (source.size > maxBytes) throw new Error(`The companion archive is too large; the compressed limit is ${maxBytes} bytes.`)
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > maxBytes) throw new Error(`The companion archive is too large; the compressed limit is ${maxBytes} bytes.`)
    return new Uint8Array(buffer.subarray(0, total))
  } finally {
    await handle.close()
  }
}

export function createCompanionService(options: CompanionServiceOptions) {
  for (const value of [options.statePath, options.installRoot, options.stagingRoot, options.quarantineRoot, options.artifactRoot]) {
    if (!isAbsolute(value)) throw new TypeError('Companion storage paths must be absolute.')
  }
  let writes = Promise.resolve()
  const maxCompressedBytes = options.verifierOptions.limits?.maxCompressedBytes ?? DEFAULT_TWIDGET_LIMITS.maxCompressedBytes

  async function readState(): Promise<CompanionState> {
    let text: string
    try {
      text = await readFile(options.statePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('Companion state is malformed.')
    }
    return validState(parsed) ? parsed : emptyState()
  }

  async function persist(state: CompanionState): Promise<void> {
    await mkdir(dirname(options.statePath), { recursive: true })
    const temporary = `${options.statePath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' })
      await rename(temporary, options.statePath)
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }

  function change<T>(operation: () => Promise<T>): Promise<T> {
    const next = writes.then(operation)
    writes = next.then(() => {}, () => {})
    return next
  }

  async function verifyBytes(bytes: Uint8Array, expected?: TwidgetExpectation): Promise<VerifiedTwidget> {
    const verified = verifyTwidget(bytes, { ...options.verifierOptions, expected })
    assertCompanionHost(verified.manifest.requirements, options.host)
    return verified
  }

  async function publish(verified: VerifiedTwidget, bytes: Uint8Array, expected?: TwidgetExpectation): Promise<void> {
    const result = await installTwidget(bytes, {
      ...options.verifierOptions,
      installRoot: options.installRoot,
      stagingRoot: options.stagingRoot,
      quarantineRoot: options.quarantineRoot,
      expected
    })
    if (result.status !== 'published') throw new Error(`Companion installation failed (${result.code}): ${result.reason}`)
  }

  async function commitInstall(
    state: CompanionState,
    bytes: Uint8Array,
    expected?: TwidgetExpectation
  ): Promise<InstalledCompanion> {
    const verified = await verifyBytes(bytes, expected)
    const installed: StoredCompanion = {
      id: verified.manifest.id,
      name: verified.manifest.name,
      version: verified.manifest.version,
      sha256: verified.sha256,
      compressedBytes: verified.compressedBytes,
      uncompressedBytes: verified.uncompressedBytes,
      installedAt: new Date().toISOString(),
      signature: verified.manifest.signature,
      requirements: verified.manifest.requirements
    }
    if (state.installed.length >= MAX_COMPANIONS && !state.installed.some((item) => item.id === installed.id)) {
      throw new Error(`Toolbox Desktop supports at most ${MAX_COMPANIONS} installed companions.`)
    }
    const nextState: CompanionState = {
      ...state,
      installed: [...state.installed.filter((item) => item.id !== installed.id), installed]
    }
    validState(nextState)
    const retainedPath = await retain(verified, bytes)
    await publish(verified, bytes, expected)
    await persist(nextState)
    return { ...info(installed, nextState), artifactPath: retainedPath }
  }

  async function retain(verified: VerifiedTwidget, bytes: Uint8Array): Promise<string> {
    const stored: StoredCompanion = {
      id: verified.manifest.id,
      name: verified.manifest.name,
      version: verified.manifest.version,
      sha256: verified.sha256,
      compressedBytes: verified.compressedBytes,
      uncompressedBytes: verified.uncompressedBytes,
      installedAt: new Date().toISOString(),
      signature: verified.manifest.signature,
      requirements: verified.manifest.requirements
    }
    const target = artifactPath(options.artifactRoot, stored)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, bytes, { flag: 'wx' })
      await rename(temporary, target)
    } finally {
      await unlink(temporary).catch(() => {})
    }
    return target
  }

  function storedInfo(companion: StoredCompanion, state: CompanionState): InstalledCompanion {
    return { ...info(companion, state), artifactPath: artifactPath(options.artifactRoot, companion) }
  }

  async function find(state: CompanionState, id: string): Promise<{ companion: StoredCompanion; result: InstalledCompanion }> {
    const canonical = canonicalCompanionId(id)
    const companion = state.installed.find((item) => item.id === canonical)
    if (!companion) throw new Error(`Companion "${canonical}" is not installed.`)
    return { companion, result: storedInfo(companion, state) }
  }

  return {
    async list(): Promise<CompanionInfo[]> {
      const state = await readState()
      return state.installed.map((companion) => info(companion, state))
    },

    install(sourcePath: string, expected?: TwidgetExpectation): Promise<InstalledCompanion> {
      return change(async () => {
        if (typeof sourcePath !== 'string' || !isAbsolute(sourcePath)) throw new Error('Select a signed .twidget file.')
        const state = await readState()
        const bytes = await readCompanionArtifact(sourcePath, maxCompressedBytes)
        return commitInstall(state, bytes, expected)
      })
    },

    installBytes(bytes: Uint8Array, expected?: TwidgetExpectation): Promise<InstalledCompanion> {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maxCompressedBytes) {
        throw new TypeError('The companion archive must contain a bounded .twidget payload.')
      }
      const snapshot = new Uint8Array(bytes)
      return change(async () => {
        const state = await readState()
        return commitInstall(state, snapshot, expected)
      })
    },

    activate(id: string): Promise<InstalledCompanion> {
      return change(async () => {
        const state = await readState()
        const { companion } = await find(state, id)
        const path = artifactPath(options.artifactRoot, companion)
        const bytes = await readCompanionArtifact(path, maxCompressedBytes)
        const verified = await verifyBytes(bytes, companion)
        await publish(verified, bytes, companion)
        await persist({ ...state, active: [...new Set([...state.active, companion.id])] })
        return storedInfo(companion, { ...state, active: [...new Set([...state.active, companion.id])] })
      })
    },

    deactivate(id: string): Promise<void> {
      return change(async () => {
        const state = await readState()
        const { companion } = await find(state, id)
        await persist({ ...state, active: state.active.filter((activeId) => activeId !== companion.id) })
      })
    },

    uninstall(id: string): Promise<void> {
      return change(async () => {
        const state = await readState()
        const { companion } = await find(state, id)
        await persist({
          ...state,
          installed: state.installed.filter((item) => item.id !== companion.id),
          active: state.active.filter((activeId) => activeId !== companion.id)
        })
        await rm(join(options.installRoot, companion.id), { recursive: true, force: true })
        await rm(join(options.artifactRoot, companion.id), { recursive: true, force: true })
      })
    },

    async hosted(id: string): Promise<HostedCompanion> {
      const state = await readState()
      const { companion } = await find(state, id)
      if (!state.active.includes(companion.id)) throw new Error(`Companion "${companion.id}" is not active.`)
      const bytes = await readCompanionArtifact(artifactPath(options.artifactRoot, companion), maxCompressedBytes)
      const verified = await verifyBytes(bytes, companion)
      return {
        id: verified.manifest.id,
        version: verified.manifest.version,
        sha256: verified.sha256,
        manifest: verified.manifest,
        files: verified.files,
        entryUrl: `${COMPANION_SCHEME}//${verified.manifest.id}/${verified.manifest.entry.html}`
      }
    }
  }
}

export type CompanionService = ReturnType<typeof createCompanionService>
