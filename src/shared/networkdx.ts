export interface NetworkDxStatus {
  source: 'installed' | 'portable' | null
  path: string | null
  available: boolean
}

export interface NetworkDxLaunchResult {
  source: 'installed' | 'portable'
  path: string
}
