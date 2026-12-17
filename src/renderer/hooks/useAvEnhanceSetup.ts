import { useCallback, useEffect, useState } from 'react'
import { t } from '@app/languages'
import type {
  AvEnhanceModuleId,
  AvEnhanceModuleSetupState,
  AvEnhanceSetupErrorCode,
  AvEnhanceSetupResult
} from '../../electron/runtime-services/ai/av-enhance-setup-lock'

export function resolveSetupErrorPlainHint(code: AvEnhanceSetupErrorCode | undefined): string {
  switch (code) {
    case 'ERR_DISK_SPACE_INSUFFICIENT':
      return t('磁盘剩余空间不足，请清理存储空间后重试。')
    case 'ERR_PROXY_AUTH_REQUIRED':
      return t('当前网络代理需要身份验证，请检查系统代理设置后重试。')
    case 'ERR_CHECKSUM_MISMATCH':
      return t('下载文件校验未通过，可能是网络波动或安全软件拦截所致，请点击重试。')
    case 'ERR_ENGINE_BINARY_MISSING':
      return t('尚未安装本地计算引擎，请先前往 AI 引擎设置完成安装。')
    case 'ERR_ENGINE_BUSY':
      return t('本地计算引擎正在处理其他任务，请稍候再试。')
    case 'ERR_LOCK_HELD':
    case 'ERR_LOCK_LOST':
      return t('另一项组件配置任务正在进行中，请稍候再试。')
    case 'ERR_PENDING_DELETE_LOCKED':
      return t('上次卸载的旧文件正等待系统释放，请重启应用后再试。')
    case 'ERR_UNINSTALL_BUSY':
      return t('增强组件正在运行中，请先暂停分析任务后再卸载。')
    case 'ERR_ENGINE_VERSION_TOO_LOW':
      return t('当前本地计算引擎版本偏低，请先更新应用后再配置。')
    case 'ERR_CANCELLED':
      return t('已取消本次组件配置。')
    case 'ERR_DOWNLOAD_FAILED':
    case 'ERR_RELEASE_INVALID':
    case 'ERR_MODELS_DIR_INVALID':
    case 'ERR_MIGRATION_IN_PROGRESS':
    case 'ERR_ENGINE_START_FAILED':
      return t('组件配置未能完成，请检查网络连接或安全软件拦截记录后点击重试。')
    default:
      return ''
  }
}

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
