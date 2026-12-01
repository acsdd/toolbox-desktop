export type CompanionMountToken = symbol

/** Keep stale async mount completions from releasing a replacement view. */
export function createCompanionMountLeases() {
  const current = new Map<string, CompanionMountToken>()
  return {
    acquire(id: string): CompanionMountToken {
      const token = Symbol(id)
      current.set(id, token)
      return token
    },
    isCurrent(id: string, token: CompanionMountToken): boolean {
      return current.get(id) === token
    },
    release(id: string, token: CompanionMountToken): boolean {
      if (current.get(id) !== token) return false
      current.delete(id)
      return true
    }
  }
}
