/**
 * 认证/离线授权弹窗共享区域切换状态机 Hook（Ticket 04 / Spec v1.7）
 *
 * 统一服务 DeviceBindModal、LicenseGateway 与 ActivationCodeDialog，消除三处重复状态机：
 * 1. 仅当 canSwitchInAuth === true 且处于未确认态或 app_env_file 冲突态时允许展示双区 Tab；
 * 2. 遵循 ADR-0062：用户手动切 Tab 或弹窗已打开渲染表单后，慢探针晚到仅露出 Tab 与提示，绝不静默翻转 selectedRegion；
 * 3. 区域派生收敛：canSwitchInAuth=false 时即使存在残留 pendingAuthRegion 也恒回落 activeRegion；
 * 4. 维护递增 syncSeqRef 与 latestSyncPromiseRef（旧序号归类 superseded，绝不挂起、绝不误回滚新 attempt）；
 * 5. 提供三步认证前对齐屏障 waitPendingRegionSync()，调用方仅在 status === 'ok' 时放行业务认证 IPC；
 * 6. 关闭或卸载时清理 pendingAuthRegion(null)，并提供同步 useRef 防重入锁与 switching 自动回执。
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import {
  applyAppRegionStateSnapshot,
  getAppRegion,
  getAppRegionStateSnapshot,
  refreshAppRegionState,
  useAppRegion,
  type AppRegion,
  type AppRegionStateSnapshot
} from '../lib/app-region'
import {
  AUTH_SYNC_PROBE_WAIT_MS,
  RENDERER_PROBE_TIMEOUT_MS,
  getAuthGateRuntime,
  getInFlightRegionProbe,
  runSharedRegionProbe,
  waitForInFlightRegionProbe
} from '../lib/region-startup-gate'

export type RegionConfirmOutcome = 'ok' | 'switching' | 'degraded' | 'error'

export interface PendingRegionSyncResult {
  status: 'ok' | 'failed' | 'superseded'
  code?: string
  targetRegion: AppRegion
}

export interface UseRegionAuthSwitcherOptions {
  open: boolean
  suggestedRegion?: AppRegion | null
  logPrefix: string
}

function deriveEffectiveRegion(
  state: AppRegionStateSnapshot,
  propSuggestedRegion?: AppRegion | null
): AppRegion {
  return (
    (state.canSwitchInAuth === true
      ? (state.pendingAuthRegion ?? state.suggestedRegion ?? propSuggestedRegion)
      : null) ?? state.activeRegion
  )
}

export function useRegionAuthSwitcher({
  open,
  suggestedRegion,
  logPrefix
}: UseRegionAuthSwitcherOptions) {
  const regionState = useAppRegion()
  const hasRegionBridge =
    typeof window !== 'undefined' && Boolean((window as any).electronAPI?.region)

  const isAppEnvConflict =
    regionState.source === 'app_env_file' && regionState.hasAppEnvProbeConflict === true

  const canShowRegionTabs =
    hasRegionBridge &&
    regionState.hydrated &&
    regionState.canSwitchInAuth === true &&
    ((!regionState.confirmed && regionState.source === 'unconfirmed') || isAppEnvConflict)

  const conflictSuggestedRegion: AppRegion | null =
    regionState.suggestedRegion ?? suggestedRegion ?? null

  const userPickedRegionRef = useRef<AppRegion | null>(null)
  const openedHydratedRef = useRef(false)
  const modalRetryTriggeredRef = useRef(false)
  const submittingRef = useRef(false)
  const lastSyncedPendingRef = useRef<AppRegion | null>(null)
  const syncSeqRef = useRef(0)
  const latestSyncPromiseRef = useRef<Promise<PendingRegionSyncResult> | null>(null)

  const [selectedRegion, setSelectedRegion] = useState<AppRegion>(() => {
    if (!hasRegionBridge) return getAppRegion()
    if (canShowRegionTabs) {
      return deriveEffectiveRegion(regionState, suggestedRegion)
    }
    return regionState.activeRegion
  })
  const selectedRegionRef = useRef<AppRegion>(selectedRegion)
  selectedRegionRef.current = selectedRegion

  // 仅当用户当前所处 Tab 与建议区域不一致时才展示跨区切换提示；
  // 若已位于建议区域 Tab 下，不再重复提示「可切换到该版本」。
  const showConflictNotice =
    canShowRegionTabs &&
    isAppEnvConflict &&
    (conflictSuggestedRegion == null || selectedRegion !== conflictSuggestedRegion)

  const [isRegionSubmitting, setIsRegionSubmitting] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)

  const syncPendingAuthRegion = useCallback(
    (targetRegion: AppRegion, rollbackRegion?: AppRegion): Promise<PendingRegionSyncResult> => {
      const seq = ++syncSeqRef.current
      const regionApi = window.electronAPI?.region
      if (!regionApi?.setPendingAuthRegion) {
        lastSyncedPendingRef.current = targetRegion
        return Promise.resolve({ status: 'ok', targetRegion })
      }

      const promise: Promise<PendingRegionSyncResult> = Promise.resolve(
        regionApi.setPendingAuthRegion(targetRegion)
      )
        .then(async (res: any) => {
          // 旧序号已被新 attempt 顶替：标记 superseded，绝不回滚新 attempt 状态
          if (seq !== syncSeqRef.current) {
            return { status: 'superseded' as const, targetRegion }
          }
          if (res && res.ok === false) {
            lastSyncedPendingRef.current = null
            const safeRollback = rollbackRegion ?? getAppRegionStateSnapshot().activeRegion
            userPickedRegionRef.current = null
            selectedRegionRef.current = safeRollback
            setSelectedRegion(safeRollback)
            await refreshAppRegionState().catch(() => undefined)
            return {
              status: 'failed' as const,
              code: typeof res.code === 'string' ? res.code : 'ERR_REGION_LOCKED',
              targetRegion: safeRollback
            }
          }
          lastSyncedPendingRef.current = targetRegion
          applyAppRegionStateSnapshot({ pendingAuthRegion: targetRegion })
          return { status: 'ok' as const, targetRegion }
        })
        .catch(async err => {
          console.warn(`[${logPrefix}] 同步待认证区域失败:`, err)
          if (seq !== syncSeqRef.current) {
            return { status: 'superseded' as const, targetRegion }
          }
          lastSyncedPendingRef.current = null
          const safeRollback = rollbackRegion ?? getAppRegionStateSnapshot().activeRegion
          userPickedRegionRef.current = null
          selectedRegionRef.current = safeRollback
          setSelectedRegion(safeRollback)
          await refreshAppRegionState().catch(() => undefined)
          return {
            status: 'failed' as const,
            code: 'ERR_REGION_SYNC_FAILED',
            targetRegion: safeRollback
          }
        })
        .finally(() => {
          if (latestSyncPromiseRef.current === promise) {
            latestSyncPromiseRef.current = null
          }
        })

      latestSyncPromiseRef.current = promise
      return promise
    },
    [logPrefix]
  )

  // ADR-0062 与锁定态门控：
  // 1) canSwitchInAuth=false 时即使存在残留 pendingAuthRegion 也恒回落 activeRegion；
  // 2) 用户手动切 Tab 后严禁覆盖；
  // 3) 弹窗已打开并完成水合渲染后，慢探针晚到仅露出双区 Tab 与提示，绝不静默翻转已渲染表单 selectedRegion。
  useEffect(() => {
    if (!hasRegionBridge) {
      const fallback = getAppRegion()
      selectedRegionRef.current = fallback
      setSelectedRegion(fallback)
      return
    }
    if (!open) {
      openedHydratedRef.current = false
      return
    }
    if (!regionState.hydrated) {
      return
    }
    if (!canShowRegionTabs) {
      userPickedRegionRef.current = null
      openedHydratedRef.current = true
      selectedRegionRef.current = regionState.activeRegion
      setSelectedRegion(regionState.activeRegion)
      return
    }
    if (userPickedRegionRef.current) {
      return
    }
    if (openedHydratedRef.current) {
      // 弹窗已挂载并展示过表单：慢探针晚到绝不静默翻转 selectedRegion
      return
    }
    openedHydratedRef.current = true
    const nextRegion = deriveEffectiveRegion(regionState, suggestedRegion)
    selectedRegionRef.current = nextRegion
    setSelectedRegion(nextRegion)
  }, [
    canShowRegionTabs,
    hasRegionBridge,
    open,
    suggestedRegion,
    regionState.activeRegion,
    regionState.canSwitchInAuth,
    regionState.hydrated,
    regionState.pendingAuthRegion,
    regionState.suggestedRegion
  ])

  // Spec §3.3 跨切片接缝：
  // 未确认态或选中区与 activeRegion 不一致时，打开后主动同步主进程 pendingAuthRegion
  useEffect(() => {
    if (!hasRegionBridge || !open || !canShowRegionTabs || isSwitching || submittingRef.current) {
      return
    }
    const needsSync = !regionState.confirmed || selectedRegion !== regionState.activeRegion
    if (needsSync && lastSyncedPendingRef.current !== selectedRegion) {
      lastSyncedPendingRef.current = selectedRegion
      void syncPendingAuthRegion(selectedRegion, regionState.activeRegion)
    }
  }, [
    canShowRegionTabs,
    hasRegionBridge,
    isSwitching,
    open,
    regionState.activeRegion,
    regionState.confirmed,
    selectedRegion,
    syncPendingAuthRegion
  ])

  // Spec v1.9.1：未激活 app_env_file 且尚未命中冲突时，弹窗打开后触发至多一次非阻断 force 补探；
  // 命中后经主进程 region:stateChanged 动态露出双区 Tab 与提示（遵守 ADR-0062 不静默翻转已渲染表单）
  useEffect(() => {
    if (!open) {
      modalRetryTriggeredRef.current = false
      return
    }
    if (!hasRegionBridge) return
    if (
      !regionState.hydrated ||
      regionState.source !== 'app_env_file' ||
      regionState.activationEstablished ||
      regionState.hasAppEnvProbeConflict ||
      modalRetryTriggeredRef.current
    ) {
      return
    }
    const probeApi = window.electronAPI?.region?.probe
    if (!probeApi) return
    modalRetryTriggeredRef.current = true
    void runSharedRegionProbe(() => probeApi({ force: true }), {
      timeoutMs: RENDERER_PROBE_TIMEOUT_MS,
      force: true
    })
  }, [
    hasRegionBridge,
    open,
    regionState.activationEstablished,
    regionState.hasAppEnvProbeConflict,
    regionState.hydrated,
    regionState.source
  ])

  // 关闭或卸载时清理主进程 pendingAuthRegion
  useEffect(() => {
    if (!hasRegionBridge) return
    if (!open) {
      userPickedRegionRef.current = null
      openedHydratedRef.current = false
      modalRetryTriggeredRef.current = false
      submittingRef.current = false
      lastSyncedPendingRef.current = null
      syncSeqRef.current += 1
      latestSyncPromiseRef.current = null
      setIsRegionSubmitting(false)
      setIsSwitching(false)
      applyAppRegionStateSnapshot({ pendingAuthRegion: null })
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
    return () => {
      lastSyncedPendingRef.current = null
      syncSeqRef.current += 1
      latestSyncPromiseRef.current = null
      applyAppRegionStateSnapshot({ pendingAuthRegion: null })
      void window.electronAPI?.region?.setPendingAuthRegion?.(null)
    }
  }, [hasRegionBridge, open])

  const selectRegionTab = useCallback(
    (nextRegion: AppRegion) => {
      if (submittingRef.current || isRegionSubmitting || isSwitching) return
      if (nextRegion === selectedRegionRef.current && lastSyncedPendingRef.current === nextRegion) {
        return
      }
      userPickedRegionRef.current = nextRegion
      lastSyncedPendingRef.current = nextRegion
      selectedRegionRef.current = nextRegion
      setSelectedRegion(nextRegion)
      void syncPendingAuthRegion(nextRegion, regionState.activeRegion)
    },
    [isRegionSubmitting, isSwitching, regionState.activeRegion, syncPendingAuthRegion]
  )

  /**
   * 认证前对齐屏障（三步）：
   * 1. 未激活 app_env_file 存在在途探针时复用 1.5s single-flight 等待，并显式 refreshAppRegionState()；
   * 2. 等待 latestSyncPromiseRef 完成，若为 failed / superseded 立即阻断；
   * 3. 比对 selectedRegion 与主进程有效目标，不一致且 canSwitchInAuth=true 时隐式补发一次
   *    setPendingAuthRegion(selectedRegion) 并 await，失败则回滚并阻断。
   * 调用方仅在返回 status === 'ok' 时放行业务认证 IPC。
   */
  const waitPendingRegionSync = useCallback(async (): Promise<PendingRegionSyncResult> => {
    if (!hasRegionBridge) {
      return { status: 'ok', targetRegion: selectedRegionRef.current }
    }

    const startSeq = syncSeqRef.current
    const requestedRegion = selectedRegionRef.current
    const initialSyncPromise = latestSyncPromiseRef.current

    // Step 1: 未激活 app_env_file 在途探针 1.5s single-flight 等待 + 显式刷新主进程快照
    let currentState = getAppRegionStateSnapshot()
    if (currentState.source === 'app_env_file' && !currentState.activationEstablished) {
      if (getInFlightRegionProbe() !== null) {
        await waitForInFlightRegionProbe(AUTH_SYNC_PROBE_WAIT_MS)
      }
      await refreshAppRegionState().catch(() => undefined)
      if (syncSeqRef.current !== startSeq) {
        return { status: 'superseded', targetRegion: selectedRegionRef.current }
      }
      currentState = getAppRegionStateSnapshot()
    }

    // Step 2: 等待当前（或入口时已存在但于 Step 1 期间结算）的 setPendingAuthRegion Promise
    const awaitedSeq = syncSeqRef.current
    const inFlightSync = latestSyncPromiseRef.current ?? initialSyncPromise
    if (inFlightSync) {
      const syncResult = await inFlightSync
      if (syncResult.status !== 'ok') {
        return syncResult
      }
      if (syncSeqRef.current !== awaitedSeq) {
        return { status: 'superseded', targetRegion: selectedRegionRef.current }
      }
      currentState = getAppRegionStateSnapshot()
    }

    // 若入口请求的区域在等待期间已被回滚或覆盖，严禁向旧表单放行 status === 'ok'
    if (selectedRegionRef.current !== requestedRegion) {
      return {
        status: syncSeqRef.current !== startSeq ? 'superseded' : 'failed',
        code: syncSeqRef.current !== startSeq ? undefined : 'ERR_REGION_LOCKED',
        targetRegion: selectedRegionRef.current
      }
    }

    // Step 3: 比对前端 selectedRegion 与主进程有效目标（pendingAuthRegion ?? activeRegion）
    const desiredRegion = selectedRegionRef.current
    const mainEffectiveRegion = currentState.pendingAuthRegion ?? currentState.activeRegion
    if (desiredRegion !== mainEffectiveRegion) {
      if (currentState.canSwitchInAuth === true) {
        const implicitRes = await syncPendingAuthRegion(desiredRegion, currentState.activeRegion)
        if (implicitRes.status !== 'ok') {
          return implicitRes
        }
        return { status: 'ok', targetRegion: desiredRegion }
      }
      // 主进程已锁定不可切区：回滚并阻断认证
      userPickedRegionRef.current = null
      selectedRegionRef.current = currentState.activeRegion
      setSelectedRegion(currentState.activeRegion)
      await refreshAppRegionState().catch(() => undefined)
      return {
        status: 'failed',
        code: 'ERR_REGION_LOCKED',
        targetRegion: currentState.activeRegion
      }
    }

    return { status: 'ok', targetRegion: desiredRegion }
  }, [hasRegionBridge, syncPendingAuthRegion])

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
          region: selectedRegionRef.current,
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
    [isSwitching, logPrefix]
  )

  return {
    regionState,
    hasRegionBridge,
    canShowRegionTabs,
    showConflictNotice,
    conflictSuggestedRegion,
    selectedRegion,
    isRegionSubmitting,
    isSwitching,
    selectRegionTab,
    waitPendingRegionSync,
    confirmRegion
  }
}
