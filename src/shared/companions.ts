import type { MarketplaceRequirements } from '@toolbox/widgets'

export interface CompanionInfo {
  id: string
  name: string
  version: string
  sha256: string
  compressedBytes: number
  uncompressedBytes: number
  installedAt: string
  signature: { algorithm: 'ed25519'; keyId: string }
  requirements: MarketplaceRequirements
  active: boolean
}

export interface CompanionControlResult {
  ok: boolean
  value?: unknown
  error?: string
}

export interface CompanionBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface CompanionToolInfo {
  id: string
  name: string
  description: string
  icon: string
  accent: string
}

export type CompanionControlMethod =
  | 'status'
  | 'score'
  | 'search'
  | 'quants'
  | 'install'
  | 'remove'
  | 'progress'
  | 'cancel'
  | 'refresh'
