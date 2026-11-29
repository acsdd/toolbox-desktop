import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, link, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import type { BigIntStats, Dirent } from 'node:fs'
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from 'node:path'
import type {
  DedupeExecutionResult,
  DedupeGroup,
  DedupePlan,
  DedupeProgress
} from '../../shared/dedupe'

const MAX_ENTRIES = 50_000
const MAX_SAFE_SIZE = Number.MAX_SAFE_INTEGER
const HASH_BUFFER = 1024 * 1024
const FILE_SAFETY_INSPECTION_SCRIPT = `
$ErrorActionPreference = 'Stop'
$paths = [Console]::In.ReadToEnd() | ConvertFrom-Json
$rows = @()
foreach ($path in $paths) {
  try {
    $streams = @(Get-Item -LiteralPath $path -Stream * -Force | Where-Object { $_.Stream -ne ':$DATA' } | ForEach-Object { [string]$_.Stream })
    $security = (Get-Acl -LiteralPath $path).Sddl
    $rows += [pscustomobject]@{ Path = $path; Streams = $streams; Security = $security }
  } catch {
    $rows += [pscustomobject]@{ Path = $path; Error = $_.Exception.Message }
  }
}
if ($rows.Count -gt 0) { $rows | ConvertTo-Json -Compress -Depth 4 }
`

interface FileIdentity {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

interface FileRecord {
  relativePath: string
  path: string
  size: number
  identity: FileIdentity
}

interface HashedFile extends FileRecord {
  digest: string
}

interface FileSafety {
  issue?: string
  security?: string
}

export interface DedupePlanOptions {
  stableSeconds?: number
  signal?: AbortSignal
  onProgress?: (progress: DedupeProgress) => void | Promise<void>
}

export interface DedupeExecuteOptions {
  stableSeconds?: number
  signal?: AbortSignal
  onProgress?: (progress: DedupeProgress) => void | Promise<void>
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function errorCode(cause: unknown): string | undefined {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? String((cause as { code?: unknown }).code)
    : undefined
}

function comparablePath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

async function assertDirectPath(path: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const lexical = resolve(path)
  const actual = await realpath(lexical)
  if (comparablePath(actual) !== comparablePath(lexical)) {
    throw new Error(`Path uses a shortcut or junction and is not a direct folder path: ${path}`)
  }
  return actual
}

async function inspectFileSafety(paths: string[], signal?: AbortSignal): Promise<Map<string, FileSafety>> {
  const results = new Map<string, FileSafety>()
  if (process.platform !== 'win32' || paths.length === 0) return results
  signal?.throwIfAborted()
  const encoded = Buffer.from(FILE_SAFETY_INSPECTION_SCRIPT, 'utf16le').toString('base64')

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    )
    let stdout = ''
    let stderr = ''
    const abort = () => child.kill()
    signal?.addEventListener('abort', abort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', abort)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdin.on('error', () => {})
    child.once('error', cause => {
      cleanup()
      reject(cause)
    })
    child.once('close', code => {
      cleanup()
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('NTFS file safety inspection was cancelled.'))
        return
      }
      if (code !== 0) {
        reject(new Error(`Could not verify NTFS file safety: ${stderr.trim() || `PowerShell exited with code ${code}.`}`))
        return
      }
      try {
        const parsed: unknown = stdout.trim() ? JSON.parse(stdout) : []
        const rows = Array.isArray(parsed) ? parsed : [parsed]
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue
          const value = row as { Path?: unknown; Streams?: unknown; Security?: unknown; Error?: unknown }
          if (typeof value.Path !== 'string') continue
          if (typeof value.Error === 'string') {
            results.set(value.Path, { issue: `Could not verify NTFS file safety: ${value.Error}` })
            continue
          }
          const safety: FileSafety = {}
          if (Array.isArray(value.Streams) && value.Streams.length > 0) {
            safety.issue = `File has NTFS alternate data streams (${value.Streams.join(', ')}); refusing to replace it.`
          }
          if (typeof value.Security === 'string' && value.Security.length > 0) {
            safety.security = value.Security
          } else {
            safety.issue = safety.issue ?? 'Could not verify NTFS permissions for this file.'
          }
          results.set(value.Path, safety)
        }
        for (const path of paths) {
          if (!results.has(path)) {
            results.set(path, { issue: 'Could not verify NTFS file safety: no inspection result was returned.' })
          }
        }
        resolve(results)
      } catch (cause) {
        reject(new Error(`Could not parse NTFS file safety inspection: ${errorMessage(cause)}`))
      }
    })
    child.stdin.end(JSON.stringify(paths))
  })
}

function assertMatchingPermissions(paths: string[], safety: Map<string, FileSafety>): void {
  const canonicalSecurity = safety.get(paths[0])?.security
  if (!canonicalSecurity) return
  for (const path of paths.slice(1)) {
    if (safety.get(path)?.security !== canonicalSecurity) {
      throw new Error(`NTFS permissions differ from the canonical file: ${path}`)
    }
  }
}

function identityFromStats(stats: BigIntStats, path: string): FileIdentity {
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Not a regular file: ${path}`)
  }
  if (stats.size > BigInt(MAX_SAFE_SIZE)) {
    throw new Error(`File is too large to deduplicate safely: ${path}`)
  }
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs
  }
}

function sameIdentity(first: FileIdentity, second: FileIdentity, includeCtime = true): boolean {
  return first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    (!includeCtime || first.ctimeNs === second.ctimeNs)
}

function identityKey(identity: FileIdentity): string {
  return `${identity.dev}:${identity.ino}`
}

function validateStableSeconds(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 31_536_000) {
    throw new Error('Stability window must be a finite number between 0 and 31,536,000 seconds.')
  }
  return value
}

function ensureStable(path: string, identity: FileIdentity, stableSeconds: number): void {
  const modifiedAt = Number(identity.mtimeNs) / 1_000_000
  const now = Date.now()
  if (modifiedAt > now + 1000) {
    throw new Error(`File has a future modification time and is not stable: ${path}`)
  }
  if (stableSeconds > 0 && now - modifiedAt < stableSeconds * 1000) {
    throw new Error(`File is not stable long enough: ${path}`)
  }
}

async function readIdentity(path: string, signal?: AbortSignal): Promise<FileIdentity> {
  signal?.throwIfAborted()
  await assertDirectPath(path, signal)
  return identityFromStats(await lstat(path, { bigint: true }), path)
}

async function hashStableFile(
  path: string,
  signal?: AbortSignal,
  onProgress?: (bytes: number, total: number) => void | Promise<void>
): Promise<{ digest: string; identity: FileIdentity }> {
  signal?.throwIfAborted()
  const selected = await readIdentity(path, signal)
  const file = await open(path, 'r')
  try {
    const start = await file.stat({ bigint: true })
    const startIdentity = identityFromStats(start, path)
    if (!sameIdentity(selected, startIdentity)) {
      throw new Error(`File changed before hashing: ${path}`)
    }
    const total = Number(startIdentity.size)
    const digest = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(HASH_BUFFER, Math.max(1, total)))
    let bytes = 0
    while (bytes < total) {
      signal?.throwIfAborted()
      const length = Math.min(buffer.length, total - bytes)
      const { bytesRead } = await file.read(buffer, 0, length, bytes)
      if (!bytesRead) break
      digest.update(buffer.subarray(0, bytesRead))
      bytes += bytesRead
      await onProgress?.(bytes, total)
    }
    signal?.throwIfAborted()
    const finalPath = await lstat(path, { bigint: true }).catch(() => null)
    const finalIdentity = finalPath ? identityFromStats(finalPath, path) : null
    if (
      bytes !== total ||
      !sameIdentity(startIdentity, identityFromStats(await file.stat({ bigint: true }), path)) ||
      !finalIdentity ||
      !sameIdentity(startIdentity, finalIdentity)
    ) {
      throw new Error(`File changed during hashing: ${path}`)
    }
    return { digest: digest.digest('hex'), identity: startIdentity }
  } finally {
    await file.close()
  }
}

function validateRelativePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 2048 ||
    value.includes('\\') ||
    value.includes('\0') ||
    posix.isAbsolute(value) ||
    win32.isAbsolute(value)
  ) {
    throw new Error(`Invalid corpus-relative path: ${String(value)}`)
  }
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error(`Path outside the selected folder: ${value}`)
  }
  return value
}

function safePath(root: string, value: unknown): { path: string; relativePath: string } {
  const relativePath = validateRelativePath(value)
  const path = resolve(root, ...relativePath.split('/'))
  const fromRoot = relative(root, path)
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Path outside the selected folder: ${relativePath}`)
  }
  return { path, relativePath }
}

async function resolveRoot(value: unknown, signal?: AbortSignal): Promise<string> {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new Error('Choose a folder to deduplicate.')
  }
  signal?.throwIfAborted()
  const selected = resolve(value)
  const info = await lstat(selected)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Choose an available folder, not a shortcut.')
  }
  if (parse(selected).root === selected) {
    throw new Error('Choose a folder, not a drive root.')
  }
  return assertDirectPath(selected, signal)
}

function isExcluded(relativePath: string): boolean {
  const normalized = relativePath.toLowerCase()
  const parts = normalized.split('/')
  if (parts.some(part => part === '.git' || part === '$recycle.bin' || part === 'system volume information')) {
    return true
  }
  const name = parts.at(-1) ?? ''
  if (name.startsWith('.toolbox-dedupe-')) return true
  return /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|_netrc|credentials(?:\..+)?|client_secret.*\.json|service-account.*\.json|secrets\.json|astrkey\.txt|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?|.*\.(?:pem|key|p12|pfx|jks|kdbx|secret))$/i.test(name)
}

function toRelativePath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

async function scanFiles(
  root: string,
  signal: AbortSignal | undefined,
  onProgress: DedupePlanOptions['onProgress'],
  addWarning: (message: string) => void,
  counters: { scannedFiles: number; excludedFiles: number; skippedEntries: number }
): Promise<{ bySize: Map<number, FileRecord[]>; truncated: boolean }> {
  const bySize = new Map<number, FileRecord[]>()
  const queue: string[] = [root]
  let visited = 0
  let truncated = false

  scan: while (queue.length) {
    signal?.throwIfAborted()
    const directory = queue.pop()!
    let entries: Dirent[]
    try {
      await assertDirectPath(directory, signal)
      entries = await readdir(directory, { withFileTypes: true })
    } catch (cause) {
      if (signal?.aborted) throw cause
      counters.skippedEntries++
      addWarning(`Could not read ${toRelativePath(root, directory)}: ${errorMessage(cause)}`)
      continue
    }
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (++visited > MAX_ENTRIES) {
        truncated = true
        break scan
      }
      await onProgress?.({
        phase: 'scanning',
        completed: visited,
        total: MAX_ENTRIES,
        bytes: 0,
        totalBytes: 0,
        current: toRelativePath(root, join(directory, entry.name)),
        groupsCompleted: 0,
        groupsTotal: 0
      })
      if (entry.isSymbolicLink()) {
        counters.skippedEntries++
        continue
      }
      const path = join(directory, entry.name)
      const relativePath = toRelativePath(root, path)
      if (entry.isDirectory()) {
        queue.push(path)
        continue
      }
      if (!entry.isFile()) {
        counters.skippedEntries++
        continue
      }
      counters.scannedFiles++
      if (isExcluded(relativePath)) {
        counters.excludedFiles++
        continue
      }
      try {
        const identity = await readIdentity(path, signal)
        const size = Number(identity.size)
        if (size <= 0) continue
        const record = { relativePath, path, size, identity }
        const rows = bySize.get(size)
        if (rows) rows.push(record)
        else bySize.set(size, [record])
      } catch (cause) {
        if (signal?.aborted) throw cause
        counters.skippedEntries++
        addWarning(`Could not inspect ${relativePath}: ${errorMessage(cause)}`)
      }
    }
  }
  return { bySize, truncated }
}

export async function planDedupe(rootValue: unknown, options: DedupePlanOptions = {}): Promise<DedupePlan> {
  const stableSeconds = validateStableSeconds(options.stableSeconds ?? 300)
  const root = await resolveRoot(rootValue, options.signal)
  const warnings: string[] = []
  const addWarning = (message: string) => {
    if (warnings.length < 25) warnings.push(message)
  }
  const counters = { scannedFiles: 0, excludedFiles: 0, skippedEntries: 0 }
  const scan = await scanFiles(root, options.signal, options.onProgress, addWarning, counters)
  const candidates = [...scan.bySize.values()]
    .filter(rows => rows.length > 1)
    .flat()
    .sort((first, second) => first.relativePath < second.relativePath ? -1 : first.relativePath > second.relativePath ? 1 : 0)
  const candidateFiles = candidates.length
  const totalBytes = candidates.reduce((sum, file) => sum + file.size, 0)
  const byHash = new Map<string, HashedFile[]>()
  let completed = 0
  let completedBytes = 0
  let skippedFiles = 0
  let hashedFiles = 0
  const fileSafety = await inspectFileSafety(candidates.map(candidate => candidate.path), options.signal)

  for (const candidate of candidates) {
    options.signal?.throwIfAborted()
    try {
      const safetyIssue = fileSafety.get(candidate.path)?.issue
      if (safetyIssue) throw new Error(safetyIssue)
      const { digest, identity } = await hashStableFile(
        candidate.path,
        options.signal,
        async (bytes, total) => {
          await options.onProgress?.({
            phase: 'hashing',
            completed,
            total: candidateFiles,
            bytes: completedBytes + bytes,
            totalBytes,
            current: candidate.relativePath,
            groupsCompleted: 0,
            groupsTotal: 0
          })
        }
      )
      if (!sameIdentity(candidate.identity, identity)) {
        throw new Error(`File changed after scanning: ${candidate.relativePath}`)
      }
      const key = `${candidate.size}:${digest}`
      const rows = byHash.get(key)
      const hashed = { ...candidate, digest }
      if (rows) rows.push(hashed)
      else byHash.set(key, [hashed])
      hashedFiles++
    } catch (cause) {
      if (options.signal?.aborted) throw cause
      skippedFiles++
      addWarning(`Skipped ${candidate.relativePath}: ${errorMessage(cause)}`)
    } finally {
      completed++
      completedBytes += candidate.size
    }
  }

  const groups: DedupeGroup[] = []
  for (const rows of byHash.values()) {
    if (rows.length < 2) continue
    rows.sort((first, second) => first.relativePath < second.relativePath ? -1 : first.relativePath > second.relativePath ? 1 : 0)
    const byPermissions = new Map<string, HashedFile[]>()
    for (const file of rows) {
      const security = fileSafety.get(file.path)?.security ?? ''
      const permissionRows = byPermissions.get(security)
      if (permissionRows) permissionRows.push(file)
      else byPermissions.set(security, [file])
    }
    if (byPermissions.size > 1) {
      const paths = rows.slice(0, 4).map(file => file.relativePath).join(', ')
      addWarning(`Duplicate files with different NTFS permissions were not grouped: ${paths}${rows.length > 4 ? '…' : ''}`)
    }
    for (const permissionRows of byPermissions.values()) {
      if (permissionRows.length < 2) continue
      const canonical = permissionRows[0]
      const aliases = permissionRows.slice(1).filter(file => !sameIdentity(canonical.identity, file.identity))
      if (!aliases.length) continue
      const aliasIdentities = new Set(aliases.map(file => identityKey(file.identity)))
      groups.push({
        id: randomUUID(),
        canonical: canonical.relativePath,
        aliases: aliases.map(file => file.relativePath),
        size: canonical.size,
        sha256: canonical.digest,
        duplicateBytes: aliasIdentities.size * canonical.size
      })
    }
  }
  groups.sort((first, second) => first.canonical < second.canonical ? -1 : first.canonical > second.canonical ? 1 : 0)
  const truncated = scan.truncated
  if (truncated) addWarning('Scan reached the 50,000 entry limit; results are partial.')

  return {
    id: randomUUID(),
    root,
    stableSeconds,
    createdAt: Date.now(),
    summary: {
      scannedFiles: counters.scannedFiles,
      excludedFiles: counters.excludedFiles,
      skippedEntries: counters.skippedEntries,
      skippedFiles,
      candidateFiles,
      hashedFiles,
      groups: groups.length,
      aliases: groups.reduce((sum, group) => sum + group.aliases.length, 0),
      duplicateBytes: groups.reduce((sum, group) => sum + group.duplicateBytes, 0),
      truncated
    },
    groups,
    warnings
  }
}

function validateGroup(group: DedupeGroup, root: string): void {
  if (!group || typeof group.id !== 'string' || !group.id) throw new Error('Invalid deduplication group.')
  if (!Number.isSafeInteger(group.size) || group.size <= 0) throw new Error('Invalid duplicate file size.')
  if (typeof group.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(group.sha256)) {
    throw new Error('Invalid duplicate SHA-256 digest.')
  }
  if (!Array.isArray(group.aliases) || !group.aliases.length) throw new Error('Invalid duplicate alias list.')
  const canonical = safePath(root, group.canonical)
  if (isExcluded(canonical.relativePath)) throw new Error(`Refusing excluded file: ${canonical.relativePath}`)
  for (const alias of group.aliases) {
    const target = safePath(root, alias)
    if (isExcluded(target.relativePath)) throw new Error(`Refusing excluded file: ${target.relativePath}`)
  }
}

export async function executeDedupePlan(
  plan: DedupePlan,
  groupIds: string[],
  options: DedupeExecuteOptions = {}
): Promise<DedupeExecutionResult> {
  const stableSeconds = validateStableSeconds(options.stableSeconds ?? plan.stableSeconds)
  if (!Array.isArray(groupIds) || !groupIds.length || groupIds.some(id => typeof id !== 'string')) {
    throw new Error('Select at least one duplicate group.')
  }
  if (!plan || !Array.isArray(plan.groups)) throw new Error('Create a deduplication plan first.')
  const byId = new Map<string, DedupeGroup>()
  for (const group of plan.groups) {
    if (byId.has(group.id)) throw new Error('Duplicate group identifiers are not allowed.')
    byId.set(group.id, group)
  }
  const selectedIds = [...new Set(groupIds)]
  const selected = selectedIds.map(id => {
    const group = byId.get(id)
    if (!group) throw new Error('The selected plan is no longer available. Scan the folder again.')
    return group
  })
  const result: DedupeExecutionResult = {
    planId: plan.id,
    status: 'completed',
    groupsProcessed: 0,
    linkedAliases: 0,
    skippedAliases: 0,
    logicalBytesConsolidated: 0,
    warnings: [],
    error: null
  }
  const progress: DedupeProgress = {
    phase: 'linking',
    completed: 0,
    total: selected.length,
    bytes: 0,
    totalBytes: 0,
    current: null,
    groupsCompleted: 0,
    groupsTotal: selected.length
  }
  const report = async () => { await options.onProgress?.({ ...progress }) }
  const preflightErrors = new Map<string, string>()
  const groupPaths = new Map<string, string[]>()

  let root: string
  let fileSafety: Map<string, FileSafety>
  try {
    root = await resolveRoot(plan.root, options.signal)
    const inspectionPaths: string[] = []
    for (const group of selected) {
      try {
        validateGroup(group, root)
        const paths = [
          safePath(root, group.canonical).path,
          ...group.aliases.map(alias => safePath(root, alias).path)
        ]
        groupPaths.set(group.id, paths)
        inspectionPaths.push(...paths)
      } catch (cause) {
        preflightErrors.set(group.id, errorMessage(cause))
      }
    }
    fileSafety = await inspectFileSafety(inspectionPaths, options.signal)
  } catch (cause) {
    if (!options.signal?.aborted) throw cause
    result.status = 'cancelled'
    progress.phase = 'cancelled'
    await report().catch(() => {})
    return result
  }

  for (const group of selected) {
    try {
      options.signal?.throwIfAborted()
      const preflightError = preflightErrors.get(group.id)
      if (preflightError) throw new Error(preflightError)
      const paths = groupPaths.get(group.id) ?? []
      for (const path of paths) {
        const safetyIssue = fileSafety.get(path)?.issue
        if (safetyIssue) throw new Error(safetyIssue)
      }
      assertMatchingPermissions(paths, fileSafety)
      progress.current = group.canonical
      await report()
      const canonical = safePath(root, group.canonical)
      const firstSource = await hashStableFile(canonical.path, options.signal, async () => {
        await report()
      })
      ensureStable(canonical.path, firstSource.identity, stableSeconds)
      if (firstSource.identity.size !== BigInt(group.size) || firstSource.digest.toLowerCase() !== group.sha256.toLowerCase()) {
        throw new Error(`Source hash mismatch: ${group.canonical}`)
      }

      const aliases: { path: string; relativePath: string; identity: FileIdentity }[] = []
      for (const relativePath of group.aliases) {
        options.signal?.throwIfAborted()
        const alias = safePath(root, relativePath)
        progress.current = alias.relativePath
        await report()
        const identity = await readIdentity(alias.path, options.signal)
        ensureStable(alias.path, identity, stableSeconds)
        if (identity.dev !== firstSource.identity.dev) {
          throw new Error(`Hardlinks require the same volume: ${alias.relativePath}`)
        }
        if (sameIdentity(firstSource.identity, identity)) {
          result.skippedAliases++
          continue
        }
        const hashed = await hashStableFile(alias.path, options.signal, async () => {
          await report()
        })
        if (!sameIdentity(identity, hashed.identity) || hashed.digest !== firstSource.digest) {
          throw new Error(`Alias hash mismatch: ${alias.relativePath}`)
        }
        aliases.push({ ...alias, identity: hashed.identity })
      }

      progress.current = group.canonical
      await report()
      const secondSource = await hashStableFile(canonical.path, options.signal, async () => {
        await report()
      })
      ensureStable(canonical.path, secondSource.identity, stableSeconds)
      if (
        !sameIdentity(firstSource.identity, secondSource.identity) ||
        secondSource.digest !== firstSource.digest ||
        secondSource.identity.size !== BigInt(group.size)
      ) {
        throw new Error(`Source changed while aliases were verified: ${group.canonical}`)
      }

      const consolidated = new Set<string>()
      for (const alias of aliases) {
        options.signal?.throwIfAborted()
        progress.current = alias.relativePath
        await report()
        const preCommitSafety = await inspectFileSafety([alias.path, canonical.path], options.signal)
        for (const path of [alias.path, canonical.path]) {
          const safetyIssue = preCommitSafety.get(path)?.issue
          if (safetyIssue) throw new Error(safetyIssue)
        }
        assertMatchingPermissions([alias.path, canonical.path], preCommitSafety)
        const currentAlias = await readIdentity(alias.path, options.signal)
        if (!sameIdentity(alias.identity, currentAlias)) {
          if (!sameIdentity(alias.identity, currentAlias, false)) {
            throw new Error(`Alias changed before replacement: ${alias.relativePath}`)
          }
          // Replacing another path to this inode can change ctime without
          // changing content. Rehash before accepting the new metadata.
          const rechecked = await hashStableFile(alias.path, options.signal, async () => {
            await report()
          })
          if (rechecked.digest !== firstSource.digest || !sameIdentity(alias.identity, rechecked.identity, false)) {
            throw new Error(`Alias changed before replacement: ${alias.relativePath}`)
          }
          alias.identity = rechecked.identity
        }
        let currentSource = await readIdentity(canonical.path, options.signal)
        if (!sameIdentity(secondSource.identity, currentSource)) {
          if (!sameIdentity(secondSource.identity, currentSource, false)) {
            throw new Error(`Source changed before replacement: ${group.canonical}`)
          }
          // Earlier replacements in this group legitimately change the
          // canonical inode's ctime by changing its hardlink count.
          const rechecked = await hashStableFile(canonical.path, options.signal, async () => {
            await report()
          })
          if (rechecked.digest !== firstSource.digest || !sameIdentity(secondSource.identity, rechecked.identity, false)) {
            throw new Error(`Source changed before replacement: ${group.canonical}`)
          }
          secondSource.identity = rechecked.identity
          currentSource = rechecked.identity
        }
        const temporary = join(dirname(alias.path), `.toolbox-dedupe-link-${randomUUID()}`)
        try {
          await assertDirectPath(alias.path, options.signal)
          await assertDirectPath(canonical.path, options.signal)
          await link(canonical.path, temporary)
          const temporaryIdentity = await readIdentity(temporary, options.signal)
          if (!sameIdentity(currentSource, temporaryIdentity, false)) {
            throw new Error(`Temporary hardlink verification failed: ${alias.relativePath}`)
          }
          const finalSafety = await inspectFileSafety([alias.path, canonical.path], options.signal)
          for (const path of [alias.path, canonical.path]) {
            const safetyIssue = finalSafety.get(path)?.issue
            if (safetyIssue) throw new Error(safetyIssue)
          }
          assertMatchingPermissions([alias.path, canonical.path], finalSafety)
          const aliasBeforeCommit = await readIdentity(alias.path, options.signal)
          if (!sameIdentity(alias.identity, aliasBeforeCommit)) {
            throw new Error(`Alias changed before replacement: ${alias.relativePath}`)
          }
          const sourceBeforeCommit = await readIdentity(canonical.path, options.signal)
          if (!sameIdentity(currentSource, sourceBeforeCommit, false)) {
            throw new Error(`Source changed before replacement: ${group.canonical}`)
          }
          await assertDirectPath(alias.path, options.signal)
          await assertDirectPath(canonical.path, options.signal)
          await report()
          options.signal?.throwIfAborted()
          await rename(temporary, alias.path)
          result.linkedAliases++
          if (!consolidated.has(identityKey(alias.identity))) {
            consolidated.add(identityKey(alias.identity))
            result.logicalBytesConsolidated += group.size
          }
          const replaced = await readIdentity(alias.path, options.signal)
          const sourceAfterCommit = await readIdentity(canonical.path, options.signal)
          if (!sameIdentity(replaced, sourceAfterCommit, false) || replaced.size !== BigInt(group.size)) {
            throw new Error(`Hardlink replacement verification failed: ${alias.relativePath}`)
          }
        } finally {
          try {
            await unlink(temporary)
          } catch (cause) {
            if (errorCode(cause) !== 'ENOENT') {
              result.warnings.push(`Could not remove temporary link for ${alias.relativePath}: ${errorMessage(cause)}`)
            }
          }
        }
        progress.completed++
        await report()
      }
      result.groupsProcessed++
      progress.groupsCompleted++
      progress.completed++
      await report()
    } catch (cause) {
      if (options.signal?.aborted) {
        result.status = 'cancelled'
        progress.phase = 'cancelled'
      } else {
        result.status = result.groupsProcessed > 0 || result.linkedAliases > 0 ? 'partial' : 'failed'
        result.error = errorMessage(cause)
        progress.phase = 'failed'
      }
      await report().catch(() => {})
      break
    }
  }
  if (result.status === 'completed') progress.phase = 'complete'
  await report().catch(() => {})
  return result
}
