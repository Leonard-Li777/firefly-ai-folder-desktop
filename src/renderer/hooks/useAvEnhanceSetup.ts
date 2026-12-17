import { useCallback, useEffect, useState } from 'react'
import type {
  AvEnhanceModuleId,
  AvEnhanceModuleSetupState,
  AvEnhanceSetupResult
} from '../../electron/runtime-services/ai/av-enhance-setup-lock'
import { resolveSetupErrorPlainHint } from '../components/settings/workspace/av-enhance-panel-helpers'

export { resolveSetupErrorPlainHint }

function getSetupBridge(): any {
  const win = typeof window !== 'undefined' ? (window as any) : null
  return win?.electronAPI?.avEnhance ?? win?.avEnhance ?? null
}

export function useAvEnhanceSetup(enabled = true) {
  const [states, setStates] = useState<
    Partial<Record<AvEnhanceModuleId, AvEnhanceModuleSetupState>>
  >({})

  useEffect(() => {
    const bridge = enabled ? getSetupBridge() : null
    if (!bridge) return
    let active = true
    bridge
      .getSetupState?.()
      .then((res: any) => {
        if (!active || !res?.ok || !res.states) return
        setStates(prev => {
          const next = { ...prev }
          for (const [k, s] of Object.entries(
            res.states as Record<string, AvEnhanceModuleSetupState>
          )) {
            const cur = prev[k as AvEnhanceModuleId]
            if (s && (!cur || s.updatedAtMs >= cur.updatedAtMs)) next[k as AvEnhanceModuleId] = s
          }
          return next
        })
      })
      .catch(() => {})
    const unsub = bridge.onSetupStateChanged?.((next: AvEnhanceModuleSetupState) => {
      if (active && next?.moduleId) setStates(prev => ({ ...prev, [next.moduleId]: next }))
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [enabled])

  const install = useCallback(async (id: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> => {
    const b = getSetupBridge()
    return b?.installModule
      ? b.installModule(id)
      : ({ ok: false, moduleId: id, errorCode: 'ERR_ENGINE_START_FAILED' } as AvEnhanceSetupResult)
  }, [])
  const cancel = useCallback(async (id: AvEnhanceModuleId): Promise<void> => {
    await getSetupBridge()?.cancelSetup?.(id)
  }, [])
  const uninstall = useCallback(async (id: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> => {
    const b = getSetupBridge()
    return b?.uninstallModule
      ? b.uninstallModule(id)
      : ({ ok: false, moduleId: id, errorCode: 'ERR_ENGINE_START_FAILED' } as AvEnhanceSetupResult)
  }, [])

  return { states, install, cancel, uninstall, resolveErrorHint: resolveSetupErrorPlainHint }
}
