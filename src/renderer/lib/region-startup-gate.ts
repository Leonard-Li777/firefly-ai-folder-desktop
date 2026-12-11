/**
 * 渲染层启动分流与防门禁死锁纯控制器（Spec v2.0 §2.4 / Ticket 04）
 *
 * - 渲染层 2000ms 探针超时兜底：超时即进入离线门禁并永久丢弃迟到探针结果；
 * - 未确认态防门禁死锁：online=true 抑制 showLicenseOverlay 并豁免 DeviceBindModal 的 AUTHORIZED 守卫；
 * - 离线授权文件 source === 'offline_file' 显式放行免登录直入主界面。
 */

import type { AppRegion } from './app-region'

export interface RendererProbeOutcome {
  online: boolean
  suggestedRegion?: AppRegion
  timedOut: boolean
}

export const RENDERER_PROBE_TIMEOUT_MS = 2_000

/**
 * 带 2000ms 超时熔断的渲染层探针调用器：
 * 超时后立刻返回 `{ online: false, timedOut: true }`，并通过内部 settled 守卫丢弃迟到探针结果。
 */
export function probeRegionWithTimeout(
  probeFn: () => Promise<
    { ok: boolean; result?: { online: boolean; suggestedRegion?: AppRegion } } | null | undefined
  >,
  options?: {
    timeoutMs?: number
    onSettled?: (outcome: RendererProbeOutcome) => void
  }
): Promise<RendererProbeOutcome> {
  const timeoutMs = options?.timeoutMs ?? RENDERER_PROBE_TIMEOUT_MS
  return new Promise<RendererProbeOutcome>(resolve => {
    let settled = false
    const finish = (outcome: RendererProbeOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options?.onSettled?.(outcome)
      resolve(outcome)
    }

    const timer = setTimeout(() => {
      finish({ online: false, timedOut: true })
    }, timeoutMs)

    void Promise.resolve()
      .then(() => probeFn())
      .then(res => {
        if (settled) return
        if (res?.ok && res.result) {
          finish({
            online: Boolean(res.result.online),
            suggestedRegion: res.result.suggestedRegion,
            timedOut: false
          })
        } else {
          finish({ online: false, timedOut: false })
        }
      })
      .catch(() => {
        finish({ online: false, timedOut: false })
      })
  })
}

export interface StartupProbeTriggerInput {
  hasDeterminedPhase: boolean
  regionConfirmed: boolean
  startupPhase: string
  hasStartedProbe: boolean
}

/**
 * 判定当前是否应当发起一次性 `region:probe` 启动探测：
 * - 必须等待 `hasDeterminedPhase === true` 且已离开欢迎向导（`startupPhase !== 'config'`），
 *   避免冷启动尚未完成阶段判定前抢跑锁死 `hasStartedProbeRef` 导致欢迎向导退出后漏探或读到陈旧结果。
 */
export function shouldTriggerStartupProbe(input: StartupProbeTriggerInput): boolean {
  if (input.regionConfirmed) return false
  if (!input.hasDeterminedPhase) return false
  if (input.startupPhase === 'config') return false
  if (input.hasStartedProbe) return false
  return true
}

export interface GateRoutingInput {
  hasDeterminedPhase: boolean
  regionConfirmed: boolean
  probeOutcome: RendererProbeOutcome | null
  licenseStatus?: string | null
  licenseSource?: string | null
  userForcedOfflineGateway?: boolean
  userForcedOnlineLogin?: boolean
}

export interface GateRoutingDecision {
  showLicenseOverlay: boolean
  exemptBindAuthorizedGuard: boolean
  shouldAutoOpenBindModal: boolean
}

/**
 * 启动门禁分流纯函数（Spec §2.4 / Ticket 04）：
 * 1. `licenseSource === 'offline_file'` 显式放行免登录直入主界面；
 * 2. 未确认态且 `online === true`：抑制 `showLicenseOverlay`，豁免 `<DeviceBindModal>` 的 `AUTHORIZED` 守卫；
 * 3. 未确认态且 `online === false`（含 2000ms 超时）：直接打开 `<LicenseGateway>`；
 * 4. 支持在线登录弹窗与离线授权弹窗之间的双向显式切换。
 */
export function resolveGateRoutingDecision(input: GateRoutingInput): GateRoutingDecision {
  if (!input.hasDeterminedPhase) {
    return {
      showLicenseOverlay: false,
      exemptBindAuthorizedGuard: false,
      shouldAutoOpenBindModal: false
    }
  }

  // 用户在弹窗间显式双向切换（优先级最高）
  if (input.userForcedOfflineGateway) {
    return {
      showLicenseOverlay: true,
      exemptBindAuthorizedGuard: false,
      shouldAutoOpenBindModal: false
    }
  }
  if (input.userForcedOnlineLogin) {
    return {
      showLicenseOverlay: false,
      exemptBindAuthorizedGuard: true,
      shouldAutoOpenBindModal: true
    }
  }

  // 离线授权文件激活后显式放行免登录直入主界面
  if (input.licenseSource === 'offline_file' && input.licenseStatus === 'AUTHORIZED') {
    return {
      showLicenseOverlay: false,
      exemptBindAuthorizedGuard: false,
      shouldAutoOpenBindModal: false
    }
  }

  // 未确认区域态防门禁死锁分流
  if (!input.regionConfirmed) {
    // 0–2000ms 探针在途期间抑制授权墙抢跑，避免闪烁（Spec §2.4 / §3.4）
    if (input.probeOutcome == null) {
      return {
        showLicenseOverlay: false,
        exemptBindAuthorizedGuard: false,
        shouldAutoOpenBindModal: false
      }
    }
    if (input.probeOutcome.online === true) {
      return {
        showLicenseOverlay: false,
        exemptBindAuthorizedGuard: true,
        shouldAutoOpenBindModal: true
      }
    }
    return {
      showLicenseOverlay: true,
      exemptBindAuthorizedGuard: false,
      shouldAutoOpenBindModal: false
    }
  }

  const baseLicenseBlocked =
    input.licenseStatus != null &&
    input.licenseStatus !== 'AUTHORIZED' &&
    input.licenseStatus !== 'LOCAL_GRACE_PENDING'

  return {
    showLicenseOverlay: baseLicenseBlocked,
    exemptBindAuthorizedGuard: false,
    shouldAutoOpenBindModal: false
  }
}

export interface DeviceBindCheckSnapshot {
  status?: {
    success?: boolean
    bound?: boolean
    requires_device_token?: boolean
  } | null
  hasActiveBindSession?: boolean
  unseated?: boolean
}

/**
 * 失败封闭（fail-closed）个人在线登录门禁判定：
 * - 企业离线授权文件（`licenseSource === 'offline_file'`）与集成测试授权（`licenseSource === 'test'`）显式放行免登录直入主界面；
 * - 其余场景仅当区域已确认且云端明确返回已绑定 + 持有有效设备令牌 + 无挂起绑定/占席会话时放行；
 * - 未登录、未确认区域、凭据缺失或查询异常一律返回 `true`，强制进入登录弹窗。
 */
export function shouldRequireDeviceLogin(input: {
  regionConfirmed: boolean
  licenseSource?: string | null
  bindSnapshot?: DeviceBindCheckSnapshot | null
  checkFailed?: boolean
}): boolean {
  if (input.licenseSource === 'offline_file' || input.licenseSource === 'test') {
    return false
  }
  if (!input.regionConfirmed) {
    return true
  }
  if (input.checkFailed || !input.bindSnapshot) {
    return true
  }
  const res = input.bindSnapshot.status
  const isAuthenticatedBound = Boolean(res?.success && res.bound && !res.requires_device_token)
  if (!isAuthenticatedBound) {
    return true
  }
  if (input.bindSnapshot.hasActiveBindSession || input.bindSnapshot.unseated) {
    return true
  }
  return false
}
