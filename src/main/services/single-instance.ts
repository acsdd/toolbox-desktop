export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean
  quit(): void
}

export interface FocusableWindow {
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
}

export function acquirePrimaryInstance(app: SingleInstanceApp): boolean {
  const acquired = app.requestSingleInstanceLock()
  if (!acquired) app.quit()
  return acquired
}

export function focusExistingWindow(window: FocusableWindow | undefined): void {
  if (!window) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}
