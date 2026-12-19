import React, { useEffect } from 'react'
import { AnalysisQueueContent } from './AnalysisQueueContent'
import { useAnalysisQueueStore, type QueueLocateTarget } from '../../stores/analysis-queue-store'

function applyLocateTarget(payload: QueueLocateTarget | null | undefined) {
  if (!payload) return
  const store = useAnalysisQueueStore.getState()
  if (
    typeof payload.workspaceId === 'number' &&
    Number.isFinite(payload.workspaceId) &&
    payload.workspaceId > 0
  ) {
    store.setQueueWorkspaceId(payload.workspaceId)
  }
  store.setActiveTab(payload.tab)
  store.setLocatedTarget(payload)
}

export function QueueWindowPage() {
  useEffect(() => {
    let active = true
    const api = window.electronAPI
    if (typeof api?.consumePendingQueueLocate === 'function') {
      void api.consumePendingQueueLocate().then(pending => {
        if (!active || !pending) return
        applyLocateTarget(pending)
      })
    }
    const unsub = api?.onQueueWindowLocated?.(payload => {
      if (!active) return
      applyLocateTarget(payload)
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [])

  return (
    <div className="w-screen h-screen flex flex-col bg-background text-foreground overflow-hidden select-none">
      <AnalysisQueueContent mode="window" />
    </div>
  )
}
