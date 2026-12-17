import { create } from 'zustand'
import { AIServiceStatus } from '@firefly/types'
import { useAIServiceStore } from './ai-service-store'
import { useModelStore } from './model-store'
import { isEngineServiceReady } from '../lib/engine-status-badge'

/**
 * 引擎桥接状态快照（渲染层视图，与主进程 EngineBridgeSnapshot 对齐，宽容解析）
 *
 * PRD-0044：渲染层消费面收窄为 dashboard 等效字段——
 * 显卡名等增项经 raw 透传（引擎 /api/engine/status hardware 字段），
 * 模型计数由桥接层从引擎 /api/models 汇总后经 modelCount 提供。
 */
export type EngineSetupStateUI =
  | 'needs_binary'
  | 'offline'
  | 'needs_backend'
  | 'needs_model'
  | 'ready'

export interface EngineBridgeSnapshotUI {
  connected?: boolean
  circuitState?: string
  available?: boolean
  exePath?: string | null
  devMode?: boolean
  port?: number
  version?: string | null
  backend?: string | null
  /**
   * 当前激活引擎在引擎列表中的适配类型：
   * 'best' | 'compatible' | 'fallback' | null
   * Footer 仅在 'compatible' 时展示「兼容模式」
   */
  backendMatchType?: 'best' | 'compatible' | 'fallback' | null
  /** 当前加载模型（原始路径/id） */
  model?: string | null
  /** 当前加载模型的展示名称（来自 /api/models 的 name 字段；未匹配时为 null） */
  modelName?: string | null
  vramMb?: number | null
  lastError?: string | null
  /** 写入 lastError 时同步缓存的强类型错误码（无错误时为 null） */
  lastErrorCode?: string | null
  /** 引擎侧是否已安装至少一个计算引擎包（在线拉取 /api/engine/list 后填充，未拉取或离线时为 null） */
  hasInstalledEngines?: boolean | null
  /** 主进程派生的结构化引擎配置就绪态 */
  setupState?: EngineSetupStateUI
  updatedAt?: number | null
  /** 引擎已安装模型数量（未连接或引擎未返回时为 null） */
  modelCount?: number | null
  /** 支持的可用模型总数（默认 32） */
  totalModelCount?: number | null
  /** 原始引擎状态（hardware 等 dashboard 增项经此透传） */
  raw?: {
    hardware?: {
      gpu_name?: string
      is_integrated?: boolean
      total_vram_gb?: number
      used_vram_gb?: number
      total_ram_gb?: number
      used_ram_gb?: number
      [key: string]: any
    } | null
    status?: string
    runtime_params?: {
      n_gpu_layers?: number
      threads?: number
      ctx_size?: number
      batch_size?: number
      ubatch_size?: number
      [key: string]: any
    } | null
    arbiter?: {
      phase?: 'idle' | 'serving' | 'swapping' | 'cooling_down'
      eta_ms?: number
      queue_position?: number
      vram_budget_mb?: number
      vram_used_mb?: number
      [key: string]: any
    } | null
    reasonCode?: string
    [key: string]: any
  } | null
}

interface EngineStoreState {
  /** 最近一次桥接快照（未加载时为 null） */
  snapshot: EngineBridgeSnapshotUI | null
  /** 是否正在拉取快照 */
  loading: boolean
  /**
   * 主动拉取一次实时快照（经主进程 healthCheck）。
   * 后台兜底 / 断连重同步探活必须传 `{ recordFailure: false }`
   * （EQ-6：防止停机静置期误开熔断器）；用户显式刷新走默认计入熔断。
   */
  load: (options?: { recordFailure?: boolean }) => Promise<void>
  /** 拉取初始快照并订阅主进程广播；返回取消订阅函数 */
  subscribe: () => () => void
}

/**
 * 辅助：当底层推理引擎进入就绪态时，自愈清除陈旧的历史错误并恢复就绪；
 * 当引擎从 processing 回到 ready 时，同步将 model-store / ai-service-store 中滞留的 PROCESSING 复位为 IDLE，
 * 避免 Footer 在分析结束后长时间停留在「AI 分析进行中...」。
 */
function healStaleAiServiceErrors(snap: EngineBridgeSnapshotUI | null | undefined): void {
  // 显式判空保留 TS 对 snap 的收窄（函数调用无法穿透可选链收窄）
  if (snap && isEngineServiceReady(snap.raw?.status)) {
    const isIdleReady = snap.raw?.status === 'ready'
    const aiStore = useAIServiceStore.getState()
    if (aiStore.status === AIServiceStatus.ERROR) {
      aiStore.clearError()
      aiStore.updateStatus(AIServiceStatus.IDLE)
    } else if (isIdleReady && aiStore.status === AIServiceStatus.PROCESSING) {
      aiStore.updateStatus(AIServiceStatus.IDLE)
    }
    const modelStore = useModelStore.getState()
    if (modelStore.modelMode !== 'cloud') {
      if (modelStore.serviceStatus === AIServiceStatus.ERROR) {
        useModelStore.setState({
          serviceStatus: AIServiceStatus.IDLE,
          lastError: null,
          modelName: snap.modelName || modelStore.modelName
        })
      } else if (isIdleReady && modelStore.serviceStatus === AIServiceStatus.PROCESSING) {
        useModelStore.setState({
          serviceStatus: AIServiceStatus.IDLE,
          modelName: snap.modelName || modelStore.modelName
        })
      }
    }
  }
}

/**
 * 全局引擎状态 store（PRD-0044 任务 #5）
 *
 * 合并页与 Footer 引导条等全局消费方共用这一份快照与订阅，
 * 避免各组件各自 getStatus + 订阅造成重复 IPC 与状态漂移。
 */
export const useEngineStore = create<EngineStoreState>((set, get) => ({
  snapshot: null,
  loading: false,

  load: async (options?: { recordFailure?: boolean }) => {
    if (!window.electronAPI?.engineBridge) {
      return
    }
    set({ loading: true })
    try {
      const snap = (await window.electronAPI.engineBridge.getStatus(
        options
      )) as EngineBridgeSnapshotUI
      set({ snapshot: snap })
      healStaleAiServiceErrors(snap)
    } catch (e) {
      console.error('加载引擎桥接状态失败:', e)
    } finally {
      set({ loading: false })
    }
  },

  subscribe: () => {
    const bridge = window.electronAPI?.engineBridge
    if (!bridge) {
      return () => {}
    }
    void get().load()
    let unsub: (() => void) | undefined
    try {
      unsub = bridge.onStatusChanged(payload => {
        const snap = payload as EngineBridgeSnapshotUI
        set({ snapshot: snap, loading: false })
        healStaleAiServiceErrors(snap)
      })
    } catch (e) {
      console.error('订阅引擎桥接状态失败:', e)
    }
    return () => {
      unsub?.()
    }
  }
}))
