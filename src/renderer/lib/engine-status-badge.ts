/**
 * 引擎状态徽章派生（PRD-0045）
 *
 * 单枚徽章文案优先级（严格互斥）：
 *   引擎异常 > 已启动 > 已连接 > 检测中... / 引擎未部署 / 未连接
 *
 * 着色规则：仅选中态（生效引擎）正常着色；非选中一律置灰，
 * 表示连接/启动与否与当前链路无关。
 */

export type EngineBadgeIcon = 'connected' | 'disconnected' | 'starting' | 'error' | 'started'

export type EngineBadgeStatus =
  | 'error'
  | 'started'
  | 'connected'
  | 'detecting'
  | 'not-deployed'
  | 'disconnected'

export interface LocalBadgeFacts {
  /** 首次加载中且尚无快照 */
  detecting: boolean
  /** AI 服务 ERROR / 引擎异常 */
  failed: boolean
  /** HTTP 探活成功 */
  connected: boolean
  /** 推理服务就绪（raw.status ∈ { ready, processing }，见下方 isEngineServiceReady） */
  started: boolean
  /** 引擎二进制已部署 */
  available: boolean
}

export interface CloudBadgeFacts {
  /** 生效=云端时探活/分析抛错 */
  failed: boolean
  /** 轻量请求有回应（粘性） */
  started: boolean
  /** 已成功拉取模型列表且已选定云端模型 */
  connected: boolean
  /** 探针进行中 */
  probing: boolean
}

export interface EngineBadgeInput {
  selected: boolean
  local?: LocalBadgeFacts
  cloud?: CloudBadgeFacts
}

export interface EngineBadgeResult {
  status: EngineBadgeStatus
  icon: EngineBadgeIcon
  /** 选中态色类；非选中由派生结果统一覆盖为置灰 */
  cls: string
  /** 是否置灰（非选中） */
  grayed: boolean
}

const CLS = {
  error: 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20',
  started: 'bg-green-500/10 text-green-700 dark:text-green-500 border-green-500/20',
  connected: 'bg-green-500/10 text-green-700 dark:text-green-500 border-green-500/20',
  detecting: 'bg-muted text-muted-foreground',
  notDeployed: 'bg-muted text-muted-foreground',
  disconnected: 'bg-yellow-500/10 text-yellow-700 dark:text-yellow-500 border-yellow-500/20',
  grayed: 'bg-muted text-muted-foreground border-border/40'
} as const

function fromLocal(facts: LocalBadgeFacts): EngineBadgeResult {
  // 引擎异常永远最高（压住已启动/已连接）
  if (facts.failed) {
    return { status: 'error', icon: 'error', cls: CLS.error, grayed: false }
  }
  if (facts.started) {
    return { status: 'started', icon: 'started', cls: CLS.started, grayed: false }
  }
  if (facts.connected) {
    return { status: 'connected', icon: 'connected', cls: CLS.connected, grayed: false }
  }
  if (facts.detecting) {
    return { status: 'detecting', icon: 'starting', cls: CLS.detecting, grayed: false }
  }
  if (!facts.available) {
    return { status: 'not-deployed', icon: 'error', cls: CLS.notDeployed, grayed: false }
  }
  return { status: 'disconnected', icon: 'disconnected', cls: CLS.disconnected, grayed: false }
}

function fromCloud(facts: CloudBadgeFacts): EngineBadgeResult {
  if (facts.failed) {
    return { status: 'error', icon: 'error', cls: CLS.error, grayed: false }
  }
  if (facts.started) {
    return { status: 'started', icon: 'started', cls: CLS.started, grayed: false }
  }
  if (facts.connected) {
    return { status: 'connected', icon: 'connected', cls: CLS.connected, grayed: false }
  }
  if (facts.probing) {
    return { status: 'detecting', icon: 'starting', cls: CLS.detecting, grayed: false }
  }
  return { status: 'disconnected', icon: 'disconnected', cls: CLS.disconnected, grayed: false }
}

/**
 * 引擎推理服务状态判定唯一事实源（PRD-0044；契约见 `GET /api/engine/status`）。
 *
 * 引擎侧 `EngineCoordinator::get_status()`
 * （`apps/firefly-ai-engine/src-tauri/src/engine/mod.rs`）会把「有请求正在处理」单独上报：
 *   ProcessStatus::Running + active_requests > 0  => "processing"
 *   ProcessStatus::Running + active_requests == 0 => "ready"
 * 即 **`processing` 与 `ready` 同属「推理服务已启动」，唯一区别是当前是否空闲**。
 *
 * 历史缺陷：UI 侧多处只认 `status === 'ready'`，于是分析文件时状态在
 * `ready` ↔ `processing` 之间反复切换，导致「启动服务 / 停止服务」按钮与
 * 「已启动 / 已连接」徽章交替闪现。凡属「服务是否已启动」的判定一律走下面两个函数，
 * **禁止再散写 `=== 'ready'`**。
 */

/** 引擎推理服务已就绪（llama.cpp 子进程存活且可服务）：空闲 `ready` 或推理中 `processing` */
export function isEngineServiceReady(status?: string | null): boolean {
  return status === 'ready' || status === 'processing'
}

/** 引擎推理服务在线（含拉起中）：已就绪，或正在启动尚未就绪 */
export function isEngineServiceOnline(status?: string | null): boolean {
  return isEngineServiceReady(status) || status === 'starting'
}

/** 引擎健康状况（与熔断器三态同名，另把引擎自报 error 归一为 open） */
export type EngineHealthState = 'closed' | 'half_open' | 'open'

/**
 * 引擎健康状况唯一派生 —— 与「引擎异常」徽章同源，杜绝「引擎异常 + 引擎状态良好」并存。
 *
 * 判定顺序：
 *   1. 引擎自报就绪（ready / processing）⇒ `closed`：推理服务可服务是「健康」的最强证据，
 *      此时若仍按熔断器残留的 open 展示「连续失败」，会与「已启动」徽章反向矛盾；
 *   2. 引擎自报 `raw.status === 'error'` ⇒ `open`（Tier 2 不可用，由基础AI引擎兜底）；
 *   3. 其余以主进程熔断器状态为准（closed / half_open / open）。
 *
 * **渲染层 AI 服务 ERROR 不参与本判定**：它是「某次请求失败」的滞留标记，与引擎进程是否健康
 * 不是同一事实。历史缺陷：徽章读 AI 服务 ERROR、健康卡读熔断器，两套事实各自演进，
 * 于是出现「引擎异常」与「引擎状态良好」同屏并存（用户两次报告）。
 */
export function deriveEngineHealthState(
  snapshot?: { raw?: { status?: string } | null; circuitState?: string | null } | null
): EngineHealthState {
  if (isEngineServiceReady(snapshot?.raw?.status)) return 'closed'
  if (snapshot?.raw?.status === 'error') return 'open'
  const state = snapshot?.circuitState
  return state === 'open' || state === 'half_open' ? state : 'closed'
}

/**
 * 派生引擎状态徽章。文案由调用方按 status 用 t(静态字面量) 包裹（t 只收静态字符串）；
 * 非选中态强制置灰色类（文案仍反映真实状态）。
 */
export function deriveEngineBadge(input: EngineBadgeInput): EngineBadgeResult {
  const base = input.cloud
    ? fromCloud(input.cloud)
    : input.local
      ? fromLocal(input.local)
      : {
          status: 'disconnected' as EngineBadgeStatus,
          icon: 'disconnected' as EngineBadgeIcon,
          cls: CLS.disconnected,
          grayed: false
        }
  if (input.selected) return base
  return { ...base, cls: CLS.grayed, grayed: true }
}

/**
 * 将后端内部标识格式化为用户可读文案
 * （API/配置/目录契约仍保持 `cuda134` 以兼容旧客户端与清单，仅展示层转义为 `cuda13.4`）
 */
export function formatBackendLabel(backend?: string | null): string {
  if (!backend) return ''
  const trimmed = backend.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'cuda134' || lower === 'cuda13') {
    return trimmed === trimmed.toUpperCase() ? 'CUDA13.4' : 'cuda13.4'
  }
  return trimmed
}
