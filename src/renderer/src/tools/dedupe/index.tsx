import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../../components/Icon'
import { formatBytes } from '../../lib/format'
import type {
  DedupeExecutionResult,
  DedupePlan,
  DedupeProgress
} from '@shared/dedupe'
import type { ToolDefinition } from '../types'
import { progressPercentage, summarizeSelection } from './dedupe-view'
import '../utility-widgets.css'
import './dedupe.css'

const PAGE_SIZE = 50

type BusyPhase = 'idle' | 'planning' | 'executing'

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function createJobId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `job-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function progressTitle(progress: DedupeProgress): string {
  if (progress.phase === 'scanning') return 'Scanning folder'
  if (progress.phase === 'hashing') return 'Hashing same-size candidates'
  if (progress.phase === 'linking') return 'Verifying and linking duplicates'
  if (progress.phase === 'cancelled') return 'Cancelling…'
  if (progress.phase === 'failed') return 'Task stopped'
  return 'Finishing…'
}

function progressDetail(progress: DedupeProgress): string {
  if (progress.phase === 'scanning') return `${progress.completed.toLocaleString()} entries visited`
  if (progress.phase === 'hashing') {
    return `${formatBytes(progress.bytes)} of ${formatBytes(progress.totalBytes)} read · ${progress.completed} of ${progress.total} candidate files`
  }
  if (progress.phase === 'linking') {
    return `${progress.groupsCompleted} of ${progress.groupsTotal} groups completed`
  }
  return progress.current ?? ''
}

function resultTitle(result: DedupeExecutionResult): string {
  if (result.status === 'completed') return 'Selected groups verified'
  if (result.status === 'partial') return 'Some links need attention'
  if (result.status === 'cancelled') return 'Linking cancelled'
  return 'No links were created'
}

function DedupeTool() {
  const [folder, setFolder] = useState('')
  const [stableInput, setStableInput] = useState('300')
  const [plan, setPlan] = useState<DedupePlan | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [page, setPage] = useState(0)
  const [phase, setPhase] = useState<BusyPhase>('idle')
  const [picking, setPicking] = useState(false)
  const [progress, setProgress] = useState<DedupeProgress | null>(null)
  const [result, setResult] = useState<DedupeExecutionResult | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [stabilityError, setStabilityError] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const activeJob = useRef<string | null>(null)
  const stabilityInputRef = useRef<HTMLInputElement>(null)
  const planHeadingRef = useRef<HTMLHeadingElement>(null)
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null)
  const resultHeadingRef = useRef<HTMLHeadingElement>(null)
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const busy = phase !== 'idle'
  const selection = useMemo(() => summarizeSelection(plan?.groups ?? [], selected), [plan, selected])
  const pageCount = Math.max(1, Math.ceil((plan?.groups.length ?? 0) / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount - 1)
  const visibleGroups = plan?.groups.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE) ?? []
  const percentage = progress ? progressPercentage(progress) : 0

  useEffect(() => () => {
    if (activeJob.current) void window.api.dedupe.cancel(activeJob.current).catch(() => {})
  }, [])

  useEffect(() => {
    if (!plan) return
    const frame = window.requestAnimationFrame(() => planHeadingRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [plan?.id])

  useEffect(() => {
    if (!result) return
    const frame = window.requestAnimationFrame(() => resultHeadingRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [result])

  useEffect(() => {
    if (!notice) return
    const frame = window.requestAnimationFrame(() => noticeRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [notice])

  useEffect(() => {
    if (phase === 'idle') return
    const frame = window.requestAnimationFrame(() => cancelButtonRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [phase])

  useEffect(() => {
    if (progress) setAnnouncement(progressTitle(progress))
  }, [progress?.phase])

  function clearReview() {
    setPlan(null)
    setSelected(new Set())
    setPage(0)
    setResult(null)
    setConfirmed(false)
    setProgress(null)
  }

  function toggleGroup(id: string) {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function changePage(nextPage: number) {
    const bounded = Math.max(0, Math.min(pageCount - 1, nextPage))
    if (bounded === currentPage) return
    const firstGroup = bounded * PAGE_SIZE + 1
    const lastGroup = Math.min((bounded + 1) * PAGE_SIZE, plan?.groups.length ?? 0)
    setPage(bounded)
    setAnnouncement(`Page ${bounded + 1} of ${pageCount}. Showing groups ${firstGroup} to ${lastGroup}.`)
    window.requestAnimationFrame(() => reviewHeadingRef.current?.focus())
  }

  async function chooseFolder() {
    if (busy) return
    setPicking(true)
    setError('')
    try {
      const chosen = await window.api.dedupe.pickFolder()
      if (!chosen) return
      setFolder(chosen)
      clearReview()
      setStabilityError('')
      setNotice('')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPicking(false)
    }
  }

  async function scan() {
    if (!folder || busy) return
    const stabilitySeconds = Number(stableInput)
    if (!stableInput.trim() || !Number.isFinite(stabilitySeconds) || stabilitySeconds < 0 || stabilitySeconds > 31_536_000) {
      const message = 'Enter a stability window between 0 and 31,536,000 seconds.'
      setStabilityError(message)
      setAnnouncement(message)
      stabilityInputRef.current?.focus()
      return
    }
    setStabilityError('')
    const jobId = createJobId()
    activeJob.current = jobId
    setPhase('planning')
    setError('')
    setNotice('')
    setResult(null)
    setProgress({
      phase: 'scanning',
      completed: 0,
      total: 0,
      bytes: 0,
      totalBytes: 0,
      current: null,
      groupsCompleted: 0,
      groupsTotal: 0
    })
    const timer = window.setInterval(() => {
      void window.api.dedupe.progress(jobId).then(value => {
        if (value && activeJob.current === jobId) setProgress(value)
      }).catch(() => {})
    }, 150)
    try {
      const next = await window.api.dedupe.plan(jobId, { path: folder, stableSeconds: stabilitySeconds })
      if (!next) {
        clearReview()
        setNotice('Scan cancelled. No files were changed.')
        return
      }
      setPlan(next)
      setSelected(new Set(next.groups.map(group => group.id)))
      setStableInput(String(next.stableSeconds))
      setPage(0)
      setConfirmed(false)
      setAnnouncement(next.groups.length
        ? `Scan complete. ${next.groups.length} duplicate groups ready for review.`
        : 'Scan complete. No exact duplicates found.')
    } catch (cause) {
      clearReview()
      setError(errorMessage(cause))
    } finally {
      window.clearInterval(timer)
      if (activeJob.current === jobId) activeJob.current = null
      setPhase('idle')
      setProgress(null)
    }
  }

  async function execute() {
    if (!plan || busy || !selection.groups || !confirmed) return
    activeJob.current = plan.id
    setPhase('executing')
    setError('')
    setNotice('')
    setResult(null)
    setProgress({
      phase: 'linking',
      completed: 0,
      total: selection.groups,
      bytes: 0,
      totalBytes: 0,
      current: null,
      groupsCompleted: 0,
      groupsTotal: selection.groups
    })
    const timer = window.setInterval(() => {
      void window.api.dedupe.progress(plan.id).then(value => {
        if (value && activeJob.current === plan.id) setProgress(value)
      }).catch(() => {})
    }, 150)
    try {
      const nextResult = await window.api.dedupe.execute({ id: plan.id, groupIds: [...selected] })
      setResult(nextResult)
      setConfirmed(false)
      setAnnouncement(`${resultTitle(nextResult)}. ${nextResult.linkedAliases} aliases linked.`)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      window.clearInterval(timer)
      if (activeJob.current === plan.id) activeJob.current = null
      setPhase('idle')
      setProgress(null)
    }
  }

  async function cancel() {
    const jobId = activeJob.current
    if (!jobId) return
    try {
      await window.api.dedupe.cancel(jobId)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return <div className="utility-widget dedupe-tool" data-widget="dedupe">
    <p className="dedupe-sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
    <section className="utility-panel utility-panel-feature" aria-labelledby="dedupe-scope-heading">
      <div>
        <h2 id="dedupe-scope-heading">Choose a folder</h2>
        <p className="utility-muted">Scan reads file metadata and SHA-256 hashes. It does not move, delete, or link anything.</p>
      </div>
      {folder ? <output className="utility-path dedupe-folder" aria-label="Selected folder">{folder}</output> : <p className="dedupe-empty-scope">No folder selected.</p>}
      <div className="dedupe-scope-controls">
        <label className="utility-field dedupe-stability">
          Stability window (seconds)
          <input
            ref={stabilityInputRef}
            type="number"
            min="0"
            max="31536000"
            step="60"
            value={stableInput}
            disabled={busy}
            aria-invalid={stabilityError ? true : undefined}
            aria-describedby={stabilityError ? 'dedupe-stability-error' : 'dedupe-stability-help'}
            onChange={event => {
              setStableInput(event.target.value)
              setStabilityError('')
              clearReview()
              setNotice('')
            }}
          />
          <small id="dedupe-stability-help">Files must remain unchanged for this long before they can be linked. Use 0 only when the folder is idle.</small>
          {stabilityError && <small id="dedupe-stability-error" className="dedupe-field-error" role="alert">{stabilityError}</small>}
        </label>
        <div className="utility-actions">
          <button className="ghost-button" type="button" disabled={busy || picking} onClick={() => void chooseFolder()}>
            {picking ? 'Choosing…' : 'Choose folder'}
          </button>
          <button className="primary-button" type="button" disabled={!folder || busy || picking} onClick={() => void scan()}>
            {phase === 'planning' ? 'Scanning…' : plan ? 'Scan again' : 'Find exact duplicates'}
          </button>
          {busy && <button ref={cancelButtonRef} className="ghost-button" type="button" onClick={() => void cancel()}>Cancel</button>}
        </div>
      </div>
    </section>

    {busy && progress && <section className="utility-panel dedupe-progress-panel" aria-label="Deduplication progress">
      <div className="dedupe-progress-heading">
        <strong>{progressTitle(progress)}</strong>
        <span>{progressDetail(progress)}</span>
      </div>
      {(progress.phase === 'hashing' || progress.phase === 'linking') && <progress max="100" value={percentage} aria-label={`${Math.round(percentage)} percent complete`} />}
      {progress.current && <code className="dedupe-current-path">{progress.current}</code>}
    </section>}

    {plan && <>
      <section className="utility-panel" aria-labelledby="dedupe-summary-heading">
        <div className="dedupe-section-heading">
          <div>
            <h2 id="dedupe-summary-heading" ref={planHeadingRef} tabIndex={-1}>Scan summary</h2>
            <p className="utility-muted">{plan.summary.scannedFiles.toLocaleString()} files scanned · {plan.summary.hashedFiles.toLocaleString()} same-size candidates hashed · {plan.stableSeconds}s stability window</p>
          </div>
          <span className="dedupe-read-only">Read-only plan</span>
        </div>
        <div className="dedupe-stats">
          <div><strong>{plan.summary.groups.toLocaleString()}</strong><span>duplicate groups</span></div>
          <div><strong>{plan.summary.aliases.toLocaleString()}</strong><span>alias paths</span></div>
          <div><strong>{formatBytes(plan.summary.duplicateBytes)}</strong><span>logical duplicate bytes</span></div>
        </div>
        <p className="utility-muted">{plan.summary.excludedFiles.toLocaleString()} secret or settings files excluded · {plan.summary.skippedEntries.toLocaleString()} entries skipped · {plan.summary.skippedFiles.toLocaleString()} candidate files skipped</p>
        {plan.warnings.length > 0 && <div className="dedupe-warning-list" role="status">
          <strong>Scan warnings</strong>
          <ul>{plan.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul>
        </div>}
      </section>

      {plan.groups.length > 0 ? <section className="utility-panel" aria-labelledby="dedupe-review-heading">
        <div className="dedupe-section-heading">
          <div>
            <h2 id="dedupe-review-heading" ref={reviewHeadingRef} tabIndex={-1}>Review duplicate groups</h2>
            <p className="utility-muted">Every path stays in place. Selected aliases become NTFS hardlinks to the source path.</p>
          </div>
          <div className="utility-actions">
            <button className="ghost-button" type="button" disabled={busy || selection.groups === plan.groups.length} onClick={() => setSelected(new Set(plan.groups.map(group => group.id)))}>Select all</button>
            <button className="ghost-button" type="button" disabled={busy || !selection.groups} onClick={() => setSelected(new Set())}>Clear selection</button>
          </div>
        </div>

        <div className="dedupe-selection-bar" aria-live="polite">
          <strong>{selection.groups.toLocaleString()} selected</strong>
          <span>{selection.aliases.toLocaleString()} alias paths · {formatBytes(selection.duplicateBytes)} logical duplicate bytes</span>
        </div>

        <div className="dedupe-group-list" role="region" aria-label="Duplicate groups" tabIndex={0}>
          {visibleGroups.map((group, index) => {
            const groupNumber = currentPage * PAGE_SIZE + index + 1
            return <article className={`dedupe-group${selected.has(group.id) ? ' is-selected' : ''}`} key={group.id}>
              <div className="dedupe-group-head">
                <label className="dedupe-group-select">
                  <input type="checkbox" checked={selected.has(group.id)} disabled={busy} onChange={() => toggleGroup(group.id)} />
                  <span>Group {groupNumber.toLocaleString()}</span>
                </label>
                <div className="dedupe-allocation-map" aria-hidden="true">
                  <span>1 source</span><i /><span>{group.aliases.length} {group.aliases.length === 1 ? 'alias' : 'aliases'}</span>
                </div>
                <strong>{formatBytes(group.size)} each</strong>
              </div>
              <div className="dedupe-path-block">
                <span>Source path</span>
                <code>{group.canonical}</code>
              </div>
              <div className="dedupe-group-foot">
                <span>{formatBytes(group.duplicateBytes)} logical duplicate bytes</span>
                <details>
                  <summary>Show {group.aliases.length} alias {group.aliases.length === 1 ? 'path' : 'paths'}</summary>
                  <ul className="dedupe-alias-list" role="region" aria-label={`Alias paths for group ${groupNumber}`} tabIndex={0}>
                    {group.aliases.map(alias => <li key={alias}><code>{alias}</code></li>)}
                  </ul>
                </details>
              </div>
            </article>
          })}
        </div>

        {pageCount > 1 && <div className="dedupe-pagination">
          <button className="ghost-button" type="button" disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>Previous</button>
          <span>Page {currentPage + 1} of {pageCount}</span>
          <button className="ghost-button" type="button" disabled={currentPage >= pageCount - 1} onClick={() => changePage(currentPage + 1)}>Next</button>
        </div>}

        <div className="dedupe-hardlink-warning">
          <Icon name="warning" size={22} />
          <div>
            <h3>Hardlinks share every future change</h3>
            <p>Editing through any linked path changes the file at every linked path. Deleting one path removes only that link; the other paths keep the file. Close applications using this folder and make a backup before continuing. External writes cannot be made fully race-proof.</p>
          </div>
        </div>
        <label className="utility-check dedupe-confirmation">
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
          <span>I closed applications using this folder, have a recovery copy, and understand that future edits are shared.</span>
        </label>
        <div className="utility-actions">
          <button className="primary-button" type="button" disabled={busy || !selection.groups || !confirmed} onClick={() => void execute()}>
            {phase === 'executing' ? 'Linking…' : 'Link selected duplicates'}
          </button>
        </div>
      </section> : <section className="utility-panel dedupe-empty-state">
        <Icon name="check" size={24} />
        <div><h2>No exact duplicates found</h2><p className="utility-muted">No non-excluded files with matching size and SHA-256 need linking. Review any scan warnings above for skipped files.</p></div>
      </section>}
    </>}

    {result && <section className={`utility-panel dedupe-result is-${result.status}`} aria-labelledby="dedupe-result-heading">
      <div className="dedupe-section-heading">
        <div><h2 id="dedupe-result-heading" ref={resultHeadingRef} tabIndex={-1}>{resultTitle(result)}</h2><p className="utility-muted">{result.groupsProcessed.toLocaleString()} groups processed · {result.linkedAliases.toLocaleString()} aliases linked · {result.skippedAliases.toLocaleString()} aliases already linked</p></div>
        <Icon name={result.status === 'completed' ? 'check' : result.status === 'cancelled' ? 'close' : 'warning'} size={24} />
      </div>
      <strong className="dedupe-result-bytes">{formatBytes(result.logicalBytesConsolidated)} logical duplicate bytes consolidated</strong>
      <p className="utility-muted">This is not a measurement of physical free space. Sparse, compressed, or otherwise shared storage may reclaim less. Scan again to verify the current folder.</p>
      {result.error && <p className="utility-message dedupe-error" role="alert">{result.error}</p>}
      {result.warnings.length > 0 && <div className="dedupe-warning-list" role="status"><strong>Link warnings</strong><ul>{result.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul></div>}
    </section>}

    {notice && <p ref={noticeRef} className="utility-message" role="status" tabIndex={-1}>{notice}</p>}
    {error && <p className="utility-message dedupe-error" role="alert">{error}</p>}
  </div>
}

export const manifest: ToolDefinition = {
  id: 'dedupe',
  name: 'Dedupe',
  description: 'Find exact duplicate files and consolidate verified copies with NTFS hardlinks.',
  icon: 'copy',
  accent: '#8ba4ff',
  order: 26,
  component: DedupeTool
}
