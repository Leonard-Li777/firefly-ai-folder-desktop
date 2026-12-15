/**
 * 认证/离线授权弹窗共享区域切换状态机 Hook（Ticket 04 跨切片收口）
 *
 * 统一服务 DeviceBindModal、LicenseGateway 与 ActivationCodeDialog，消除三处重复状态机：
 * 1. 仅当 canSwitchInAuth === true 且非 app_env_file / env_override 时允许展示双区 Tab；
 * 2. 遵循 ADR-0062：用户手动切 Tab 后锁定 userPickedRegionRef，禁止探针或后台回填覆盖；
 * 3. 默认采纳 suggestedRegion 且与 activeRegion 不同时，自动同步 region:setPendingAuthRegion(selectedRegion)，
 *    避免「CN 登出 + 探针建议 INTL + 不点 Tab 直登 INTL」导致主进程落回旧区 Schema 与 ERR_REGION_MISMATCH；
 * 4. 关闭或卸载时清理 pendingAuthRegion(null)；
 * 5. 提供同步 useRef 防重入锁、错误信封拦截与 switching 自动回执 acknowledgeRestart()。
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import {
  getAppRegion,
  refreshAppRegionState,
  useAppRegion,
  type AppRegion
} from '../lib/app-region'
import { getAuthGateRuntime } from '../lib/region-startup-gate'

export type RegionConfirmOutcome = 'ok' | 'switching' | 'degraded' | 'error'

export interface UseRegionAuthSwitcherOptions {
  open: boolean
  suggestedRegion?: AppRegion | null
  logPrefix: string
}

export function useRegionAuthSwitcher({
  open,
  suggestedRegion,
  logPrefix
}: UseRegionAuthSwitcherOptions) {
  const regionState = useAppRegion()
  const hasRegionBridge =
    typeof window !== 'undefined' && Boolean((window as any).electronAPI?.region)

  const canShowRegionTabs =
    hasRegionBridge &&
    regionState.hydrated &&
    regionState.canSwitchInAuth === true &&
    !regionState.confirmed &&
    regionState.source === 'unconfirmed'

  const userPickedRegionRef = useRef<AppRegion | null>(null)
  const submittingRef = useRef(false)
  const lastSyncedPendingRef = useRef<AppRegion | null>(null)

  const [selectedRegion, setSelectedRegion] = useState<AppRegion>(() => {
    if (!hasRegionBridge) return getAppRegion()
    if (canShowRegionTabs) {
      return regionState.pendingAuthRegion ?? suggestedRegion ?? regionState.activeRegion
    }
    return regionState.activeRegion
  })
  const [isRegionSubmitting, setIsRegionSubmitting] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)

  // ADR-0062：用户手动切 Tab 后严禁探针建议或后台状态回填覆盖用户意图
  useEffect(() => {
    if (!hasRegionBridge) {
      setSelectedRegion(getAppRegion())
      return
    }
    if (!canShowRegionTabs) {
      userPickedRegionRef.current = null
      setSelectedRegion(regionState.activeRegion)
      return
    }
    if (userPickedRegionRef.current) {
      return
    }
    const nextRegion = regionState.pendingAuthRegion ?? suggestedRegion ?? regionState.activeRegion
    setSelectedRegion(nextRegion)
  }, [
    canShowRegionTabs,
    hasRegionBridge,
    suggestedRegion,
    regionState.activeRegion,
    regionState.pendingAuthRegion
  ])

  // Spec §3.3 跨切片接缝修复：
  // 1) 默认采纳 suggestedRegion !== activeRegion 时立即同步主进程 pendingAuthRegion；
  // 2) 未确认态（!regionState.confirmed）下也必须显式锁定 pendingAuthRegion，
  //    防止后台 RegionProbe 静默改写主进程 regionSuggested 导致 UI（cn 微信扫码）与主进程路由（intl Schema）分裂。
  useEffect(() => {
    if (!hasRegionBridge || !open || !canShowRegionTabs || isSwitching || submittingRef.current) {
      return
    }
    const needsSync = !regionState.confirmed || selectedRegion !== regionState.activeRegion
    if (needsSync && lastSyncedPendingRef.current !== selectedRegion) {
      lastSyncedPendingRef.current = selectedRegion
      void window.electronAPI?.region?.setPendingAuthRegion?.(selectedRegion)
    }
  }, [
    canShowRegionTabs,
    hasRegionBridge,
    isSwitching,
    open,
    regionState.activeRegion,
    regionState.confirmed,
    selectedRegion
  ])

  // 关闭或卸载时清理主进程 pendingAuthRegion
  useEffect(() => {
    if (!hasRegionBridge) return
    if (!open) {
      userPickedRegionRef.current = null
      submittingRef.current = false
      lastSyncedPendingRef.current = null
      setIsRegionSubmitting(false)
      setIsSwitching(false)
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
    return () => {
      lastSyncedPendingRef.current = null
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
  }, [hasRegionBridge, open])

  const selectRegionTab = useCallback(
    (nextRegion: AppRegion) => {
      if (submittingRef.current || isRegionSubmitting || isSwitching) return
      userPickedRegionRef.current = nextRegion
      lastSyncedPendingRef.current = nextRegion
      setSelectedRegion(nextRegion)
      void window.electronAPI?.region?.setPendingAuthRegion?.(nextRegion)
    },
    [isRegionSubmitting, isSwitching]
  )

  const confirmRegion = useCallback(
    async (confirmedBy: 'login' | 'offline_license'): Promise<RegionConfirmOutcome> => {
      const regionApi = window.electronAPI?.region
      if (!regionApi?.confirmAndActivate) {
        return 'ok'
      }
      if (submittingRef.current || isSwitching) {
        return isSwitching ? 'switching' : 'error'
      }
      submittingRef.current = true
      setIsRegionSubmitting(true)
      try {
        const res = await regionApi.confirmAndActivate({
          region: selectedRegion,
          confirmedBy
        })
        if (!res?.ok) {
          submittingRef.current = false
          setIsRegionSubmitting(false)
          return 'error'
        }
        if (res.status === 'switching') {
          setIsSwitching(true)
          await regionApi.acknowledgeRestart?.()
          return 'switching'
        }
        if (
          res.status === 'degraded' ||
          res.code === 'ERR_DB_PROBE_FAILED' ||
          res.code === 'ERR_STARTUP_DEFERRED'
        ) {
          submittingRef.current = false
          setIsRegionSubmitting(false)
          await refreshAppRegionState().catch(() => undefined)
          getAuthGateRuntime().dispatch({
            type: 'PREEMPT_MANDATORY',
            reason: 'database_degraded',
            view: 'online',
            forceReplaceReason: true
          })
          return 'degraded'
        }
        submittingRef.current = false
        setIsRegionSubmitting(false)
        return res.status === 'activated' ? 'ok' : 'error'
      } catch (err) {
        console.warn(`[${logPrefix}] 区域确认提交失败:`, err)
        submittingRef.current = false
        setIsRegionSubmitting(false)
        return 'error'
      }
    },
    [isSwitching, logPrefix, selectedRegion]
  )

  return {
    regionState,
    hasRegionBridge,
    canShowRegionTabs,
    selectedRegion,
    isRegionSubmitting,
    isSwitching,
    selectRegionTab,
    confirmRegion
  }
}
