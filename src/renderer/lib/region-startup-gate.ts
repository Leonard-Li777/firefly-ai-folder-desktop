/**
 * 渲染层启动分流与防门禁死锁纯控制器（Spec v2.0 §2.4 / Ticket 04）
 *
 * - 渲染层 2000ms 探针超时兜底：超时即进入离线门禁并永久丢弃迟到探针结果；
 * - 未确认态防门禁死锁：online=true 抑制 showLicenseOverlay 并豁免 DeviceBindModal 的 AUTHORIZED 守卫；
 * - 离线授权文件 source === 'offline_file' 显式放行免登录直入主界面。
 */

import { useSyncExternalStore } from 'react'
import {
  applyAppRegionStateSnapshot,
  type AppRegion,
  type AppRegionStateSnapshot
} from './app-region'

export interface RendererProbeOutcome {
  online: boolean
  suggestedRegion?: AppRegion
  timedOut: boolean
}

export const RENDERER_PROBE_TIMEOUT_MS = 4_000
export const AUTH_SYNC_PROBE_WAIT_MS = 1_500

interface InFlightRegionProbeSlot {
  generation: number
  forced: boolean
  promise: Promise<RendererProbeOutcome>
}

let latestProbeGeneration = 0
let inFlightRegionProbe: InFlightRegionProbeSlot | null = null
const generationChangeListeners = new Set<() => void>()

/**
 * 获取当前渲染层正在进行的 region:probe single-flight Promise（若有）
 */
export function getInFlightRegionProbe(): Promise<RendererProbeOutcome> | null {
  return inFlightRegionProbe?.promise ?? null
}

/**
 * 以代次隔离的 single-flight 方式发起渲染层区域探测（Spec v1.9.1）：
 * - (non-force, non-force) -> 复用当前在途 Promise；
 * - (non-force, force) -> 递增 probeGeneration 并替换活跃槽，旧代次落定不触发 onSettled 且不误清当前槽；
 * - (force, any) -> 复用当前 force Promise，避免同帧多处入口重复触发。
 */
export function runSharedRegionProbe(
  probeFn: () => Promise<
    | {
        ok: boolean
        result?: { online: boolean; suggestedRegion?: AppRegion }
        state?: Partial<AppRegionStateSnapshot>
      }
    | null
    | undefined
  >,
  options?: {
    timeoutMs?: number
    force?: boolean
    onSettled?: (outcome: RendererProbeOutcome) => void
  }
): Promise<RendererProbeOutcome> {
  const force = Boolean(options?.force)
  if (inFlightRegionProbe && (!force || inFlightRegionProbe.forced)) {
    return inFlightRegionProbe.promise
  }

  const myGen = ++latestProbeGeneration
  const onSettled = options?.onSettled
  const promise = probeRegionWithTimeout(probeFn, {
    timeoutMs: options?.timeoutMs,
    onStateSnapshot: state => {
      if (myGen === latestProbeGeneration) {
        applyAppRegionStateSnapshot(state)
      }
    },
    onSettled: onSettled
      ? outcome => {
          if (myGen === latestProbeGeneration) {
            onSettled(outcome)
          }
        }
      : undefined
  }).finally(() => {
    if (inFlightRegionProbe?.generation === myGen && myGen === latestProbeGeneration) {
      inFlightRegionProbe = null
    }
  })

  inFlightRegionProbe = {
    generation: myGen,
    forced: force,
    promise
  }
  for (const listener of Array.from(generationChangeListeners)) {
    listener()
  }
  return promise
}

/**
 * 认证前对齐屏障 Step 1：若存在在途探针则在总预算（默认 1500ms）内等待完成；
 * 若等待期间发生代次替换（如 non-force -> force），自动在剩余预算内循环跟随最新代次。
 */
export async function waitForInFlightRegionProbe(
  timeoutMs: number = AUTH_SYNC_PROBE_WAIT_MS
): Promise<boolean> {
  if (!inFlightRegionProbe) {
    return false
  }
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (inFlightRegionProbe) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return true
    }
    const observedSlot = inFlightRegionProbe
    await new Promise<void>(resolve => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        generationChangeListeners.delete(finish)
        resolve()
      }
      generationChangeListeners.add(finish)
      const timer = setTimeout(finish, remaining)
      void observedSlot.promise.then(finish, finish)
    })
    if (!inFlightRegionProbe || inFlightRegionProbe.generation === observedSlot.generation) {
      break
    }
  }
  return true
}

export function _resetInFlightRegionProbeForTesting(): void {
  inFlightRegionProbe = null
  latestProbeGeneration = 0
  generationChangeListeners.clear()
}

/**
 * 带 2000ms 超时熔断的渲染层探针调用器：
 * 超时后立刻返回 `{ online: false, timedOut: true }`，并通过内部 settled 守卫丢弃迟到探针结果。
 */
export function probeRegionWithTimeout(
  probeFn: () => Promise<
    | {
        ok: boolean
        result?: { online: boolean; suggestedRegion?: AppRegion }
        state?: Partial<AppRegionStateSnapshot>
      }
    | null
    | undefined
  >,
  options?: {
    timeoutMs?: number
    onStateSnapshot?: (state: Partial<AppRegionStateSnapshot>) => void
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
        if (res?.ok && res.state) {
          options?.onStateSnapshot?.(res.state)
        }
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
  /** 未激活的 app_env_file 场景允许二次冷启补发探针以检测跨区误装冲突 */
  allowAppEnvConflictProbe?: boolean
  startupPhase: string
  hasStartedProbe: boolean
}

/**
 * 判定当前是否应当发起一次性 `region:probe` 启动探测：
 * - 必须等待 `hasDeterminedPhase === true` 且已离开欢迎向导（`startupPhase !== 'config'`），
 *   避免冷启动尚未完成阶段判定前抢跑锁死 `hasStartedProbeRef` 导致欢迎向导退出后漏探或读到陈旧结果；
 * - 未激活的 `app_env_file` 场景（`allowAppEnvConflictProbe === true`）放开 `regionConfirmed` 拦截。
 */
export function shouldTriggerStartupProbe(input: StartupProbeTriggerInput): boolean {
  if (input.regionConfirmed && !input.allowAppEnvConflictProbe) return false
  if (!input.hasDeterminedPhase) return false
  if (input.startupPhase === 'config') return false
  if (input.hasStartedProbe) return false
  return true
}

export type AuthGateIntent =
  | { kind: 'login' }
  | { kind: 'purchase' }
  | { kind: 'create_workspace'; dirType: 'SPEEDY' | 'PRIVATE' }

export type AuthGateReason =
  | 'has_workspace'
  | 'has_ever_logged_in'
  | 'device_unbound'
  | 'license_hard_block'
  | 'database_degraded'

export type AuthGatePhase = 'editing' | 'submitting' | 'succeeded'

export type AuthGateSession =
  | { mode: 'idle' }
  | {
      mode: 'mandatory'
      phase: AuthGatePhase
      view: 'online' | 'offline'
      reason: AuthGateReason
      pendingIntent?: AuthGateIntent
    }
  | {
      mode: 'optional'
      phase: AuthGatePhase
      view: 'online' | 'offline'
      intent: AuthGateIntent
    }

export type AuthGateAction =
  | { type: 'OPEN_OPTIONAL'; view: 'online' | 'offline'; intent: AuthGateIntent }
  | {
      type: 'SWITCH_VIEW'
      view: 'online' | 'offline'
      onlyIfIntentKind?: AuthGateIntent['kind']
      onlyIfCurrentView?: 'online' | 'offline'
    }
  | { type: 'SET_PHASE'; phase: AuthGatePhase }
  | {
      type: 'PREEMPT_MANDATORY'
      reason: AuthGateReason
      view?: 'online' | 'offline'
      forceReplaceReason?: boolean
      pendingIntent?: AuthGateIntent
    }
  | { type: 'LICENSE_HARD_BLOCK'; view?: 'online' | 'offline' }
  | { type: 'RETRY_DB_MOUNT' }
  | { type: 'GATE_RECONCILED'; isAuthorizedFormalState: boolean }
  | { type: 'AUTH_COMPLETED' }
  | { type: 'AUTH_FAILED' }
  | { type: 'CANCEL' }
  | { type: 'OPEN_REGION_LOGIN'; forPurchase?: boolean; view?: 'online' | 'offline' }
  | { type: 'PURCHASE_RESUME' }
  | { type: 'HYDRATION_RETRY' }

export interface AuthGateReducerContext {
  hydrationFailed?: boolean
}

export interface DerivedAuthGateProps {
  showDegradedPanel: boolean
  showDeviceBindModal: boolean
  showLicenseGateway: boolean
  allowClose: boolean
  showOfflineSwitch: boolean
  skipSuccessDelay: boolean
}

const MANDATORY_REASON_PRIORITY: Record<AuthGateReason, number> = {
  database_degraded: 5,
  license_hard_block: 4,
  device_unbound: 3,
  has_workspace: 2,
  has_ever_logged_in: 2
}

/**
 * 单一受控状态机 AuthGateSession 纯函数 Reducer（Spec v1.8 §2.4 / Ticket 03）
 */
export function reduceAuthGateSession(
  session: AuthGateSession,
  action: AuthGateAction,
  ctx?: AuthGateReducerContext
): AuthGateSession {
  // 水合失败期间：除 HYDRATION_RETRY 外全量短路（含 RETRY_DB_MOUNT / OPEN_REGION_LOGIN / PURCHASE_RESUME / GATE_RECONCILED）
  if (ctx?.hydrationFailed && action.type !== 'HYDRATION_RETRY') {
    return session
  }

  switch (action.type) {
    case 'HYDRATION_RETRY':
      return { mode: 'idle' }

    case 'OPEN_OPTIONAL': {
      if (session.mode !== 'idle') return session
      const view = action.intent.kind === 'purchase' ? 'online' : action.view
      return {
        mode: 'optional',
        phase: 'editing',
        view,
        intent: action.intent
      }
    }

    case 'OPEN_REGION_LOGIN': {
      if (session.mode !== 'idle') return session
      const intent: AuthGateIntent = action.forPurchase ? { kind: 'purchase' } : { kind: 'login' }
      const view = action.forPurchase ? 'online' : (action.view ?? 'online')
      return {
        mode: 'optional',
        phase: 'editing',
        view,
        intent
      }
    }

    case 'SWITCH_VIEW': {
      if (session.mode === 'idle' || session.phase !== 'editing') return session
      if (action.onlyIfCurrentView && session.view !== action.onlyIfCurrentView) {
        return session
      }
      if (action.onlyIfIntentKind) {
        const currentKind =
          session.mode === 'optional' ? session.intent.kind : session.pendingIntent?.kind
        if (currentKind !== action.onlyIfIntentKind) {
          return session
        }
      }
      if (session.view === action.view) return session
      return { ...session, view: action.view }
    }

    case 'SET_PHASE': {
      if (session.mode === 'idle') return session
      if (session.phase === action.phase) return session
      return { ...session, phase: action.phase }
    }

    case 'PREEMPT_MANDATORY': {
      const pendingIntent =
        action.pendingIntent ??
        (session.mode === 'optional'
          ? session.intent
          : session.mode === 'mandatory'
            ? session.pendingIntent
            : undefined)
      if (session.mode === 'mandatory' && !action.forceReplaceReason) {
        const currentPriority = MANDATORY_REASON_PRIORITY[session.reason]
        const incomingPriority = MANDATORY_REASON_PRIORITY[action.reason]
        if (incomingPriority <= currentPriority) {
          // 同级或低级抢占绝不覆盖当前 view，也绝不冲断 submitting / succeeded 锁；仅合并新带入的 pendingIntent
          if (pendingIntent && !session.pendingIntent) {
            return { ...session, pendingIntent }
          }
          return session
        }
      }
      const nextView = action.view ?? (session.mode !== 'idle' ? session.view : 'online')
      return {
        mode: 'mandatory',
        phase: 'editing',
        view: nextView,
        reason: action.reason,
        ...(pendingIntent ? { pendingIntent } : {})
      }
    }

    case 'LICENSE_HARD_BLOCK': {
      return reduceAuthGateSession(
        session,
        {
          type: 'PREEMPT_MANDATORY',
          reason: 'license_hard_block',
          view: action.view ?? 'offline'
        },
        ctx
      )
    }

    case 'RETRY_DB_MOUNT': {
      if (session.mode === 'mandatory' && session.reason === 'database_degraded') {
        if (session.phase === 'submitting') return session
        return { ...session, phase: 'submitting' }
      }
      return session
    }

    case 'GATE_RECONCILED': {
      if (!action.isAuthorizedFormalState) return session
      if (session.mode === 'mandatory' && session.reason === 'database_degraded') {
        return session
      }
      return { mode: 'idle' }
    }

    case 'AUTH_COMPLETED': {
      if (session.mode === 'idle') return session
      return { mode: 'idle' }
    }

    case 'AUTH_FAILED': {
      if (session.mode === 'idle') return session
      if (session.phase === 'editing') return session
      return { ...session, phase: 'editing' }
    }

    case 'CANCEL': {
      if (session.mode === 'optional' && session.phase === 'editing') {
        return { mode: 'idle' }
      }
      return session
    }

    case 'PURCHASE_RESUME': {
      if (session.mode === 'optional' && session.intent.kind === 'purchase') {
        return { mode: 'idle' }
      }
      return session
    }

    default:
      return session
  }
}

/**
 * 唯一弹窗显隐与交互能力派生选择器（Spec v1.8 §2.4）
 */
export function deriveAuthGateProps(session: AuthGateSession): DerivedAuthGateProps {
  const showDegradedPanel = session.mode === 'mandatory' && session.reason === 'database_degraded'
  const showDeviceBindModal =
    session.mode !== 'idle' && !showDegradedPanel && session.view === 'online'
  const showLicenseGateway =
    session.mode !== 'idle' && !showDegradedPanel && session.view === 'offline'
  const allowClose = session.mode === 'optional' && session.phase === 'editing'
  const showOfflineSwitch = !(session.mode === 'optional' && session.intent.kind === 'purchase')
  const skipSuccessDelay = session.mode === 'optional' && session.intent.kind === 'create_workspace'
  return {
    showDegradedPanel,
    showDeviceBindModal,
    showLicenseGateway,
    allowClose,
    showOfflineSwitch,
    skipSuccessDelay
  }
}

export interface StartupGateFlagsInput {
  hasDeterminedPhase: boolean
  regionStateHydrated: boolean
  workspaceDirsHydrated: boolean
  licenseStatusHydrated: boolean
  hydrationFailed: boolean
  regionConfirmed: boolean
  activationEstablished: boolean
  offlineLicenseEvidence: boolean
  mountedDbRegion: AppRegion | null
  startupPhase: 'idle' | 'running' | 'ready' | 'degraded'
  startupDegraded: boolean
  hasWorkspaceDirectories: boolean
  isAuthenticatedBound: boolean
  licenseStatus?: string | null
  licenseSource?: string | null
  sessionLoggedOutOrUnbound?: boolean
}

export interface StartupGateFlags {
  startupGateHydrated: boolean
  isAuthorizedFormalState: boolean
  isGuestPreviewAllowed: boolean
  isMandatoryLogin: boolean
}

export const HYDRATION_TIMEOUT_DEFAULT_MS = 10_000
export const HYDRATION_TIMEOUT_RUNNING_MS = 60_000

export type HydrationFailedReason = 'none' | 'timeout' | 'error'

export interface HydrationTimeoutInput {
  regionStateHydrated: boolean
  regionConfirmed: boolean
  activationEstablished: boolean
  startupPhase: string
}

/**
 * 冷启动水合超时档位分流纯函数（V4.1.3 Spec §3.5 / AC-9）：
 * - 当主进程 IPC 已水合、已确权且已激活，并且处于 `startupPhase === 'running'`（后台拉起 9B 本地模型与 Omni）时，
 *   返回 60_000ms，避免慢冷启动触发 10s 误报；
 * - 其余场景（IPC 未水合或未进入 `running` 态）一律维持 10_000ms fail-closed 兜底。
 */
export function resolveHydrationTimeoutMs(input: HydrationTimeoutInput): number {
  if (
    input.regionStateHydrated &&
    input.regionConfirmed &&
    input.activationEstablished &&
    input.startupPhase === 'running'
  ) {
    return HYDRATION_TIMEOUT_RUNNING_MS
  }
  return HYDRATION_TIMEOUT_DEFAULT_MS
}

/**
 * 水合失败原因状态转移纯函数（V4.1.3 Spec §3.5 / AC-9）：
 * - `'error'` 单向锁定：无论此前为 `'none'` 或 `'timeout'`，一旦发生真实 IPC/引导异常即锁定为 `'error'`；
 * - `'timeout'` 仅在 `'none'` 时写入，绝不降级已锁定的 `'error'`；
 * - `'reset'` 用于人工重试或超时就绪自愈复位为 `'none'`。
 */
export function nextHydrationFailedReason(
  current: HydrationFailedReason,
  event: 'timeout' | 'error' | 'reset'
): HydrationFailedReason {
  if (event === 'reset') return 'none'
  if (event === 'error') return 'error'
  return current === 'none' ? 'timeout' : current
}

/**
 * 判断当前水合失败态是否允许在主进程就绪后自动恢复（V4.1.3 Spec §3.5 / AC-9）：
 * 仅限纯 `'timeout'` 态在 `startupGateHydrated === true` 时自愈，真实 `'error'` 绝不静默清除。
 */
export function shouldAutoRecoverHydrationFailure(input: {
  hydrationFailed: boolean
  reason: HydrationFailedReason
  startupGateHydrated: boolean
}): boolean {
  return input.hydrationFailed && input.reason === 'timeout' && input.startupGateHydrated
}

/**
 * 渲染层唯一四级互斥门禁计算纯函数（Spec v1.8 §2.2）：
 * startupDegraded > isMandatoryLogin > isAuthorizedFormalState > isGuestPreviewAllowed
 */
export function computeStartupGateFlags(input: StartupGateFlagsInput): StartupGateFlags {
  const needsDeferredStartupReady = input.regionConfirmed && input.activationEstablished
  const startupPhaseSettled =
    !needsDeferredStartupReady ||
    input.startupPhase === 'ready' ||
    input.startupPhase === 'degraded'

  const startupGateHydrated =
    input.hasDeterminedPhase &&
    input.regionStateHydrated &&
    input.workspaceDirsHydrated &&
    input.licenseStatusHydrated &&
    startupPhaseSettled

  const isValidOfflineLicense =
    input.licenseSource === 'offline_file' && input.licenseStatus === 'AUTHORIZED'
  const isValidTestLicense = input.licenseSource === 'test' && input.licenseStatus === 'AUTHORIZED'

  const isAuthorizedFormalState =
    !input.startupDegraded &&
    input.startupPhase === 'ready' &&
    input.mountedDbRegion !== null &&
    (isValidOfflineLicense ||
      isValidTestLicense ||
      (input.isAuthenticatedBound && input.regionConfirmed))

  const isGuestPreviewAllowed =
    startupGateHydrated &&
    !input.hydrationFailed &&
    !input.startupDegraded &&
    !isAuthorizedFormalState &&
    !input.activationEstablished &&
    !input.sessionLoggedOutOrUnbound &&
    !input.hasWorkspaceDirectories &&
    !input.offlineLicenseEvidence &&
    input.licenseSource !== 'offline_file'

  const isExpiredOrInvalidOffline =
    !input.isAuthenticatedBound &&
    (input.offlineLicenseEvidence || input.licenseSource === 'offline_file') &&
    input.licenseStatus !== 'AUTHORIZED'

  const isMandatoryLogin =
    startupGateHydrated &&
    !input.hydrationFailed &&
    !input.startupDegraded &&
    !isAuthorizedFormalState &&
    !isGuestPreviewAllowed &&
    (input.activationEstablished ||
      input.hasWorkspaceDirectories ||
      Boolean(input.sessionLoggedOutOrUnbound) ||
      isExpiredOrInvalidOffline)

  return {
    startupGateHydrated,
    isAuthorizedFormalState,
    isGuestPreviewAllowed,
    isMandatoryLogin
  }
}

export interface GateRoutingInput {
  hasDeterminedPhase: boolean
  regionConfirmed: boolean
  probeOutcome: RendererProbeOutcome | null
  licenseStatus?: string | null
  licenseSource?: string | null
  userForcedOfflineGateway?: boolean
  userForcedOnlineLogin?: boolean
  startupGateHydrated?: boolean
  hydrationFailed?: boolean
  isGuestPreviewAllowed?: boolean
  sessionMode?: AuthGateSession['mode']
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
  if (
    !input.hasDeterminedPhase ||
    input.startupGateHydrated === false ||
    input.hydrationFailed === true ||
    (input.isGuestPreviewAllowed === true && (input.sessionMode ?? 'idle') === 'idle')
  ) {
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

  // 离线授权文件或集成测试授权激活后显式放行免登录直入主界面
  if (
    (input.licenseSource === 'offline_file' || input.licenseSource === 'test') &&
    input.licenseStatus === 'AUTHORIZED'
  ) {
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

export interface AuthGateRuntimeSnapshot {
  session: AuthGateSession
  isGuestPreviewAllowed: boolean
  isAuthorizedFormalState: boolean
  startupGateHydrated: boolean
  hydrationFailed: boolean
  cachedProbeView: 'online' | 'offline' | null
  dispatch: (action: AuthGateAction) => void
  openOptionalAuth: (intent: AuthGateIntent, preferredView?: 'online' | 'offline') => void
}

const DEFAULT_AUTH_GATE_RUNTIME: AuthGateRuntimeSnapshot = {
  session: { mode: 'idle' },
  isGuestPreviewAllowed: false,
  isAuthorizedFormalState: false,
  startupGateHydrated: false,
  hydrationFailed: false,
  cachedProbeView: null,
  dispatch: () => {},
  openOptionalAuth: () => {}
}

let currentAuthGateRuntime: AuthGateRuntimeSnapshot = DEFAULT_AUTH_GATE_RUNTIME
const authGateRuntimeListeners = new Set<() => void>()

export function getAuthGateRuntime(): AuthGateRuntimeSnapshot {
  return currentAuthGateRuntime
}

export function setAuthGateRuntime(patch: Partial<AuthGateRuntimeSnapshot>): void {
  const next: AuthGateRuntimeSnapshot = {
    ...currentAuthGateRuntime,
    ...patch
  }
  if (
    next.session === currentAuthGateRuntime.session &&
    next.isGuestPreviewAllowed === currentAuthGateRuntime.isGuestPreviewAllowed &&
    next.isAuthorizedFormalState === currentAuthGateRuntime.isAuthorizedFormalState &&
    next.startupGateHydrated === currentAuthGateRuntime.startupGateHydrated &&
    next.hydrationFailed === currentAuthGateRuntime.hydrationFailed &&
    next.cachedProbeView === currentAuthGateRuntime.cachedProbeView &&
    next.dispatch === currentAuthGateRuntime.dispatch &&
    next.openOptionalAuth === currentAuthGateRuntime.openOptionalAuth
  ) {
    return
  }
  currentAuthGateRuntime = next
  for (const listener of authGateRuntimeListeners) {
    listener()
  }
}

export function resetAuthGateRuntime(): void {
  currentAuthGateRuntime = DEFAULT_AUTH_GATE_RUNTIME
  for (const listener of authGateRuntimeListeners) {
    listener()
  }
}

export function subscribeAuthGateRuntime(listener: () => void): () => void {
  authGateRuntimeListeners.add(listener)
  return () => {
    authGateRuntimeListeners.delete(listener)
  }
}

export function useAuthGateRuntime(): AuthGateRuntimeSnapshot {
  return useSyncExternalStore(subscribeAuthGateRuntime, getAuthGateRuntime, getAuthGateRuntime)
}
