import type { CompanionControlResult } from '../shared/companions.ts'

export interface CompanionControlInvoker {
  invoke(channel: string, method: string, input: unknown): Promise<unknown>
}

export function createCompanionControlBridge(invoke: CompanionControlInvoker['invoke']) {
  return {
    async call(method: string, input: unknown = {}): Promise<CompanionControlResult> {
      try {
        const value = await invoke('companion:control', method, input)
        return { ok: true, value }
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
      }
    }
  }
}
