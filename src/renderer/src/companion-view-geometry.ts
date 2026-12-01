export interface CompanionViewRect {
  x: number
  y: number
  width: number
  height: number
}

export function companionViewBounds(rect: CompanionViewRect): CompanionViewRect {
  return {
    x: Math.round(rect.x) || 0,
    y: Math.round(rect.y) || 0,
    width: Math.max(1, Math.floor(rect.width)),
    height: Math.max(1, Math.floor(rect.height))
  }
}
