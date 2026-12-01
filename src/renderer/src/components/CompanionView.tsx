import { useEffect, useRef, useState } from 'react'
import { companionViewBounds } from '../companion-view-geometry'
import { createCompanionMountLeases } from '../companion-mount-leases'

export function CompanionView({ id }: { id: string }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [leases] = useState(createCompanionMountLeases)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const lease = leases.acquire(id)
    let disposed = false
    let mounted = false
    let mounting = false
    let frame = 0
    const isCurrent = () => !disposed && leases.isCurrent(id, lease)

    const sync = () => {
      frame = 0
      if (!isCurrent() || mounting) return
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const bounds = companionViewBounds(rect)
      if (mounted) {
        void window.api.companions.resize(id, bounds).catch(cause => {
          if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause))
        })
        return
      }
      mounting = true
      void window.api.companions.mount(id, bounds).then(() => {
        mounting = false
        if (!isCurrent()) return
        mounted = true
        setError(null)
        schedule()
      }).catch(cause => {
        mounting = false
        if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause))
      })
    }
    const schedule = () => {
      if (!isCurrent() || frame) return
      frame = requestAnimationFrame(sync)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(host)
    schedule()

    return () => {
      disposed = true
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      if (leases.release(id, lease)) void window.api.companions.unmount(id).catch(() => {})
    }
  }, [id, leases])

  return (
    <div className="companion-view" ref={hostRef} aria-label={`${id} companion`}>
      <div className="companion-view-status" role="status">
        {error ?? 'Opening signed companion…'}
      </div>
    </div>
  )
}
