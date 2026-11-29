import type {
  DedupeExecuteInput,
  DedupeExecutionResult,
  DedupePlan,
  DedupePlanInput,
  DedupeProgress
} from '../../shared/dedupe'
import { executeDedupePlan, planDedupe } from './dedupe.ts'

type DedupeJob = {
  id: string
  controller: AbortController
  progress: DedupeProgress
}

function validateJobId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) {
    throw new Error('Invalid deduplication job identifier.')
  }
}

export class DedupeSession {
  private currentPlan: DedupePlan | undefined
  private job: DedupeJob | undefined

  get busy(): boolean {
    return this.job !== undefined
  }

  progress(id: string): DedupeProgress | null {
    return this.job?.id === id ? { ...this.job.progress } : null
  }

  cancel(id: string): boolean {
    if (this.job?.id !== id) return false
    this.job.controller.abort()
    return true
  }

  async createPlan(jobId: string, input: DedupePlanInput): Promise<DedupePlan | null> {
    validateJobId(jobId)
    if (this.job) throw new Error('A deduplication task is already running.')
    if (!input || typeof input.path !== 'string') throw new Error('Choose a folder to scan.')
    const job: DedupeJob = {
      id: jobId,
      controller: new AbortController(),
      progress: {
        phase: 'scanning',
        completed: 0,
        total: 0,
        bytes: 0,
        totalBytes: 0,
        current: null,
        groupsCompleted: 0,
        groupsTotal: 0
      }
    }
    this.job = job
    this.currentPlan = undefined
    try {
      const plan = await planDedupe(input.path, {
        stableSeconds: input.stableSeconds,
        signal: job.controller.signal,
        onProgress: progress => { job.progress = progress }
      })
      this.currentPlan = plan
      return plan
    } catch (cause) {
      if (job.controller.signal.aborted) {
        job.progress = { ...job.progress, phase: 'cancelled' }
        return null
      }
      throw cause
    } finally {
      if (this.job === job) this.job = undefined
    }
  }

  async execute(input: DedupeExecuteInput): Promise<DedupeExecutionResult> {
    if (this.job) throw new Error('A deduplication task is already running.')
    if (!input || input.id !== this.currentPlan?.id) {
      throw new Error('The selected plan is no longer available. Scan the folder again.')
    }
    if (!Array.isArray(input.groupIds) || !input.groupIds.length) {
      throw new Error('Select at least one duplicate group.')
    }
    const job: DedupeJob = {
      id: input.id,
      controller: new AbortController(),
      progress: {
        phase: 'linking',
        completed: 0,
        total: input.groupIds.length,
        bytes: 0,
        totalBytes: 0,
        current: null,
        groupsCompleted: 0,
        groupsTotal: input.groupIds.length
      }
    }
    this.job = job
    try {
      return await executeDedupePlan(this.currentPlan, input.groupIds, {
        signal: job.controller.signal,
        onProgress: progress => { job.progress = progress }
      })
    } finally {
      if (this.job === job) this.job = undefined
    }
  }
}
