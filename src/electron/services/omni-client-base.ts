/**
 * Omni 服务化客户端 SDK（ADR-0038 / PRD #679 / Issue #682）
 * apps/desktop/src/electron/services/omni-client.ts
 *
 * 职责：
 * 1. 消费 Omni 暴露的高阶业务 HTTP API（taxonomy / vector）
 * 2. 屏蔽 Desktop 对 OMW 底层 SQLite 与 file_vectors 堆表的直接依赖
 * 3. 供主库语言分表 tag_aliases 初值补录、虚拟目录渲染与分析向量链路统一调用
 *    （TaxonomyAliasCache 内存总线已按主设计废除，展示别名一律分表直查）
 */

import {
  FFV1_CODEC_AVAILABLE,
  FFV1_CONTENT_TYPE,
  decodeFfv1VectorResponse,
  isFfv1ContentType
} from '@pro'
import { LogCategory, logger } from '@firefly/shared'
import { processReaper } from '../main/process-reaper'
import { omniService, type OmniFetchOptions } from '../runtime-services/system/omni-service'
import {
  type StreamChunkPayload,
  type StreamEndMeta,
  type StreamErrorMeta
} from '../runtime-services/ai/m5-frame-parser'

export type { StreamChunkPayload, StreamEndMeta, StreamErrorMeta }

/** 分类树多叉树节点（对齐 Omni taxonomy.rs TaxonomyNode） */
export interface OmniTaxonomyNode {
  code: string
  name: string
  parentCode?: string | null
  parentCodes: string[]
  source: string
  sortOrder: number
  fileCount?: number
  files?: string[]
  codePath?: string
  /** 经 Omni 路径自愈/合并/子树拒绝后与逻辑 codePath 不等价的物理前缀集合（空表示与 codePath 等价） */
  codePaths?: string[]
  namePath?: string
  depth?: number
  children: OmniTaxonomyNode[]
}

/** 分类树响应 */
export interface OmniTaxonomyTreeResponse {
  locale: string
  rootNodes: OmniTaxonomyNode[]
  totalNodes: number
  /** 标记本次响应来自过期内存缓存降级（Omni 未就绪或超时），调用方不得落盘为最新持久化快照 */
  _fromStaleCache?: boolean
}

/** 多语言别名单行（对齐 Rust TagAliasRow：snake_case；is_canonical 为 INTEGER 0/1） */
export interface OmniTagAliasRow {
  tag_code: string
  lemma: string
  is_canonical: number
  n: number
  count: number
}

/** 多语言别名响应：Vec<TagAliasRow>（对齐 Rust Vec<TagAliasRow>，Slice 7） */
export type OmniTaxonomyAliasesResponse = OmniTagAliasRow[]

/** inspect-tag 回源单项入参（对齐 Rust InspectTagItem，camelCase） */
export interface OmniInspectTagItem {
  tagName: string
  /** 回源场景无父级约束，传空串；端点仍按受控词表精确匹配 lemma 返回 code */
  targetParentCode: string
}

/** inspect-tag 回源单项结果（对齐 Rust InspectTagItemResult，camelCase） */
export interface OmniInspectTagItemResult {
  tagName: string
  isControlled: boolean
  matchedParent: boolean
  code: string | null
  canonicalName: string | null
  parentCodes: string[]
  ancestryMatchedCode: string | null
}

/** inspect-tag 批量回源响应（对齐 Rust InspectTagBatchResponse） */
export interface OmniInspectTagBatchResponse {
  success: boolean
  results: OmniInspectTagItemResult[]
}

/**
 * zvec v3 编码器身份（对齐 apps/omni/crates/omni-core/src/lib.rs `pub mod encoder_id`
 * 与方案 §3.5）：0=Unknown/Legacy, 1=Bekko, 2=ChineseCLIP, 3=MobileCLIP, 4=Gemma。
 * 写入时必须携带向量真实出处，禁止按档位或界面语言猜测。
 */
export const ENCODER_ID = {
  UNKNOWN: 0,
  BEKKO: 1,
  CHINESE_CLIP: 2,
  MOBILE_CLIP: 3,
  GEMMA: 4
} as const

/**
 * 查询侧编码器白名单（方案 §3.5 查询通路表，与引擎 `encoder_id::CLASSIC_384_ALLOWED` 对齐）：
 * classic_light 384 槽只有 Bekko，放行 UNKNOWN 仅为 v2 旧记录过渡。
 */
export const ENCODER_FILTER_CLASSIC_384: readonly number[] = [ENCODER_ID.UNKNOWN, ENCODER_ID.BEKKO]

/**
 * 查询侧编码器白名单：gemma_unified 的 256/512/768 槽。
 * 512 槽与 classic CLIP 共用，v2 记录无法区分编码器，故严格只放行 GEMMA。
 */
export const ENCODER_FILTER_GEMMA: readonly number[] = [ENCODER_ID.GEMMA]

/** 预留：CLIP 文本通道（工单 12），只与 ChineseCLIP 图像塔配对，当前无调用点 */
export const ENCODER_FILTER_CHINESE_CLIP: readonly number[] = [ENCODER_ID.CHINESE_CLIP]

/** 预留：MobileCLIP 诊断（非 zh 界面不启用检索），当前全仓无调用点 */
export const ENCODER_FILTER_MOBILE_CLIP: readonly number[] = [ENCODER_ID.MOBILE_CLIP]

/**
 * 按当前生效嵌入档位解析查询白名单：classic_light → [0, 1]；gemma_unified → [4]。
 * 不提供「缺省不过滤」语义：档位缺失或未知时按 classic_light 处理。
 */
export function resolveQueryEncoderFilter(profile: string | null | undefined): number[] {
  return (profile || '').toLowerCase().includes('gemma')
    ? [...ENCODER_FILTER_GEMMA]
    : [...ENCODER_FILTER_CLASSIC_384]
}

/** 向量写入条目 */
export interface OmniVectorUpsertItem {
  fileFingerprint: string
  vector: number[]
  /** zvec v3 编码器身份（ENCODER_ID），必填：缺失即被 Omni 以 400 encoder_id_required 拒绝 */
  encoderId: number
}

export interface OmniVectorUpsertResponse {
  success: boolean
  count: number
  error?: string
}

export interface OmniVectorMatchItem {
  fileFingerprint: string
  score: number
  rank: number
  /** 命中记录的 zvec v3 编码器身份 */
  encoderId: number
}

export interface OmniVectorSearchResponse {
  matches: OmniVectorMatchItem[]
  durationUs: number
  count: number
  error?: string
}

export interface OmniVectorDeleteResponse {
  success: boolean
  deletedCount: number
  error?: string
}

export interface OmniVectorGetItem {
  fileFingerprint: string
  vector: number[]
  /** 该向量落盘时携带的 zvec v3 编码器身份，供探活/白名单判定 */
  encoderId: number
}

export interface OmniVectorGetResponse {
  vectors: OmniVectorGetItem[]
  count: number
  error?: string
}

/** 真实目录快速文件名检索命中项 */
export interface OmniSearchFsItem {
  path: string
  name: string
  fileFingerprint?: string | null
  isAnalyzed?: boolean
}

/** 真实目录快速文件名检索响应 */
export interface OmniSearchFsResponse {
  items: OmniSearchFsItem[]
  count: number
  durationMs: number
}

/** 目录画像双轨高速采样请求 (POST /api/v1/fs/profile) */
export interface OmniFsProfileRequest {
  dir: string
  maxDepth?: number
  adaptiveMaxDepth?: number
  adaptiveMinSamples?: number
  maxFiles?: number
  timeBudgetMs?: number
  enableEverything?: boolean
}

/** 目录画像采样返回的 L0/L1 候选媒体文件 */
export interface OmniFsProfileCandidateFile {
  path: string
  name: string
  ext: string
  size: number
}

/** 目录画像双轨高速采样响应 (POST /api/v1/fs/profile) */
export interface OmniFsProfileResponse {
  totalSampled: number
  countsByExt: Record<string, number>
  observedEntryNames: string[]
  topLevelSubDirNames: string[]
  sampledFileNames: string[]
  mediaCandidates: OmniFsProfileCandidateFile[]
  effectiveDepth: number
  durationMs: number
  hitTimeBudget: boolean
  source: string
  error?: string
}

/** 段落级语义对齐请求项 */
export interface OmniMatchPassagesItem {
  fileFingerprint: string
  passages: string[]
}

/** 段落级语义对齐匹配结果 */
export interface OmniPassageMatch {
  fileFingerprint: string
  bestPassageIndex: number
  bestPassage: string
  similarity: number
}

/** 段落级语义对齐响应 */
export interface OmniMatchPassagesResponse {
  matches: OmniPassageMatch[]
  durationMs: number
  error?: string
}

/**
 * `/health.clipText` 五字段探活结果（工单 10 引擎侧契约）。
 *
 * `available` 由引擎聚合（图像塔 = chinese_clip && 文本塔就绪 && 词表就绪 &&
 * 首次编码未验证为 false）；desktop 只做消费，不再自行推导。
 */
export interface OmniClipTextHealth {
  available: boolean
  /** 当前激活图像塔标签，只有 `chinese_clip` / `mobileclip` 才可能与对应文本塔同空间 */
  imageEncoder: string | null
  textModelReady: boolean
  vocabReady: boolean
  /** 三态：null = 尚未做过首次编码验证 */
  textOutputVerified: boolean | null
  chineseClip?: OmniClipTextHealth
  mobileClip?: OmniClipTextHealth
}

/**
 * CLIP 文本编码结果（工单 12）。
 *
 * **必须保留 `error`/`status`**：429 `busy` 与超时/传输错误在调用方有截然不同的处理
 * （busy 不清空热态时间戳、不计入熔断），若沿用 `request()` 的 null 语义就无从区分。
 */
export interface OmniEmbedClipTextResult {
  ok: boolean
  /** 引擎业务码或 desktop 侧合成码（`transport` / `timeout` / `bad_shape`） */
  error?: string
  status?: number
  vector?: number[]
  dim?: number
  encoderId?: number
  /** 首次调用是否触发模型加载：**仅用于埋点/UI，不参与超时预算** */
  coldStart?: boolean
  loadMs?: number
  encodeMs?: number
}

/** 探活缓存 TTL：5 分钟（工单 12 AC1） */
const CLIP_TEXT_HEALTH_TTL_MS = 5 * 60 * 1000

const DEFAULT_TIMEOUT_MS = 8000
/** 分类树装配在批量分析并发压力下可能耗时 10~13s，单独放宽超时预算避免 8s 假超时触发退化雪崩 */
const TAXONOMY_TREE_TIMEOUT_MS = 20_000

/**
 * OmniClient：Desktop 侧对 Omni 语义/向量 HTTP 契约的唯一入口
 */
export interface TTSChunkResult {
  buffer: ArrayBuffer
  hitCap: boolean
  steps: number
}

/** Spec §3.3 冻结契约：POST /api/v1/db/quick-check 响应状态 */
export type OmniDbQuickCheckStatus = 'ok' | 'fts_index_corrupt' | 'corrupt' | 'busy_or_unavailable'

/** Spec §3.3 冻结契约：POST /api/v1/db/quick-check 响应体 */
export interface OmniDbQuickCheckResponse {
  status: OmniDbQuickCheckStatus
  real_path?: string
  error_detail?: string
}

/** 异步体检客户端最小超时预算（Spec §3.3：>= 120s） */
const DB_QUICK_CHECK_MIN_TIMEOUT_MS = 120_000

export class OmniClientBase {
  /** 解析当前 Omni 服务基址（随 omni-service 端口探测同步） */
  getBaseUrl(): string {
    return omniService.getBaseUrl()
  }

  protected static readonly TAXONOMY_CACHE_TTL = 10_000 // 10秒TTL（防组件多重挂载并发重复请求，同时保证文件分析入库后敏捷刷新）
  protected _taxonomyTreeCache = new Map<string, { data: OmniTaxonomyTreeResponse; time: number }>()
  protected _inFlightTaxonomyTree = new Map<string, Promise<OmniTaxonomyTreeResponse | null>>()
  /** 硬重置代数：防止 hard=true 清空后，清空前在途的旧请求回写污染新库缓存 */
  protected _taxonomyCacheEpoch = 0
  protected _lastTaxonomyAliasesError: { status: number; errorCode?: string; at: number } | null =
    null
  /** 退出/隔离释放幂等标记（按规范化 dbPath 隔离，避免切库或二次打开后误拦 releaseTaxonomyDb，Spec §2.1 / Ticket 03） */
  protected _releasedTaxonomyDbPaths = new Set<string>()
  /** 损坏隔离停派发标志：主库被判定核心损坏后阻断 taxonomy/检索派发（Spec §2.3 / Ticket 05） */
  protected _quarantineDispatchBlocked = false

  protected normalizeReleaseDbKey(dbPath?: string): string {
    if (!dbPath) return '*'
    const trimmed = dbPath.trim()
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }

  /** 获取当前是否已处于主库损坏停派发状态 */
  isQuarantineDispatchBlocked(): boolean {
    return this._quarantineDispatchBlocked
  }

  /** 设置/解除主库损坏停派发门禁 */
  setQuarantineDispatchBlocked(blocked: boolean): void {
    this._quarantineDispatchBlocked = blocked
    if (blocked) {
      this.clearTaxonomyTreeCache(true)
    }
  }

  /** 获取最近一次 getTaxonomyAliases 的 HTTP 错误元信息（用于识别 503 MODULE_NOT_INSTALLED） */
  getLastTaxonomyAliasesError(): { status: number; errorCode?: string; at: number } | null {
    return this._lastTaxonomyAliasesError
  }

  /**
   * 统一走 OmniService.omniFetch（兼容仅 mock 基础方法的既有单测）
   * @pitfall 严禁在此处包裹吞噬 AbortError / DOMException 的 try/catch（Slice 2 红线），
   * 仅通过 headers 透传回环 FIREFLY_OMNI_TOKEN 鉴权头。
   */
  protected fetchOmni(url: string, init?: OmniFetchOptions): Promise<Response> {
    const token = process.env.FIREFLY_OMNI_TOKEN?.trim()
    const mergedInit: OmniFetchOptions | undefined = token
      ? {
          ...init,
          headers: {
            'X-Omni-Token': token,
            ...(init?.headers ?? {})
          }
        }
      : init
    if (typeof omniService.omniFetch === 'function') {
      return omniService.omniFetch(url, mergedInit)
    }
    const { kind: _k, timeoutMs, internal: _i, signal, ...rest } = mergedInit ?? {}
    const effectiveSignal =
      signal ??
      (typeof timeoutMs === 'number' && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined)
    return fetch(url, {
      ...rest,
      ...(effectiveSignal ? { signal: effectiveSignal } : {})
    })
  }

  protected async request<T>(
    path: string,
    init?: RequestInit,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    retries: number = 2,
    options?: {
      bypassEnsureRunning?: boolean
      allowDuringQuit?: boolean
      onErrorResponse?: (status: number, errorCode?: string) => void
    }
  ): Promise<T | null> {
    if (processReaper.isQuittingState() && !options?.allowDuringQuit) {
      logger.debug(LogCategory.DIMENSION_SERVICE, `[OmniClient] 应用正在退出，短路请求 ${path}`)
      return null
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (processReaper.isQuittingState() && !options?.allowDuringQuit) {
        logger.debug(
          LogCategory.DIMENSION_SERVICE,
          `[OmniClient] 应用退出中终止重试 ${path} (第 ${attempt + 1} 次)`
        )
        return null
      }
      try {
        if (!options?.bypassEnsureRunning) {
          await omniService.ensureRunning()
        }
        const res = await this.fetchOmni(`${this.getBaseUrl()}${path}`, {
          ...init,
          kind: 'call',
          timeoutMs,
          headers: {
            'Content-Type': 'application/json',
            ...(init?.headers ?? {})
          }
        })
        if (!res.ok) {
          let errorCode: string | undefined
          if (res.status === 503 || options?.onErrorResponse) {
            const errBody = (await res.json().catch(() => null)) as Record<string, unknown> | null
            if (typeof errBody?.error === 'string') errorCode = errBody.error
            else if (typeof errBody?.code === 'string') errorCode = errBody.code
            options?.onErrorResponse?.(res.status, errorCode)
          }
          if (processReaper.isQuittingState()) {
            logger.debug(
              LogCategory.DIMENSION_SERVICE,
              `[OmniClient] 退出期 HTTP ${res.status} ${path}，停止重试`
            )
            return null
          }
          logger.warn(
            LogCategory.DIMENSION_SERVICE,
            `[OmniClient] HTTP ${res.status} ${path} (第 ${attempt + 1}/${retries + 1} 次尝试)`
          )
          // 503 MODULE_NOT_INSTALLED 属确定性缺模错误，立即停试不再无谓退避
          if (res.status === 503 && errorCode === 'MODULE_NOT_INSTALLED') {
            return null
          }
          if (attempt < retries) {
            await new Promise(r => setTimeout(r, 400 * (attempt + 1)))
            continue
          }
          return null
        }
        return (await res.json()) as T
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        if (processReaper.isQuittingState()) {
          logger.debug(
            LogCategory.DIMENSION_SERVICE,
            `[OmniClient] 退出期请求短路降级 ${path}: ${msg}`
          )
          return null
        }
        logger.debug(
          LogCategory.DIMENSION_SERVICE,
          `[OmniClient] 请求失败 ${path} (第 ${attempt + 1}/${retries + 1} 次尝试):`,
          msg
        )
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 400 * (attempt + 1)))
          continue
        }
        return null
      }
    }
    return null
  }

  /**
   * 失效分类树内存缓存（文件分析入库后或强制刷新时调用）：
   * - 默认软失效（hard = false）：将已有缓存条目 time 置 0 强制下次拉取最新树，同时保留 data 作网络抖动/超时降级兜底，
   *   且严禁清空 _inFlightTaxonomyTree 防止破坏 Singleflight 引发并发请求雪崩；
   * - 仅在数据库重置/单测隔离等场景传 hard = true 彻底清空。
   */
  clearTaxonomyTreeCache(hard = false): void {
    if (hard) {
      this._taxonomyCacheEpoch += 1
      this._taxonomyTreeCache.clear()
      this._inFlightTaxonomyTree.clear()
      return
    }
    for (const entry of this._taxonomyTreeCache.values()) {
      entry.time = 0
    }
  }

  /**
   * 拉取分类树：GET /api/v1/taxonomy/tree?locale={lang}&db_path={dbPath}
   * 供虚拟目录标签树渲染消费（内置 5 分钟轻量内存缓存与网络抖动过期降级兜底）
   * @param locale 语言代码，如 zh-CN
   * @param root 可选限定子树根 code
   * @param dbPath 主数据库路径，供 Omni 挂载只读关联
   * @param options 可选作用域过滤参数（workspaceId / directoryPrefix / includeFiles）
   */
  async getTaxonomyTree(
    locale = 'zh-CN',
    root?: string,
    dbPath?: string,
    options?: {
      workspaceId?: number | string
      directoryPrefix?: string
      includeFiles?: boolean
      showMissing?: boolean
    }
  ): Promise<OmniTaxonomyTreeResponse | null> {
    if (processReaper.isQuittingState() || this._quarantineDispatchBlocked) {
      logger.debug(
        LogCategory.DIMENSION_SERVICE,
        '[OmniClient] 退出期或主库损坏隔离态，短路 getTaxonomyTree 请求'
      )
      return null
    }
    const wsPart =
      options?.workspaceId !== undefined && options?.workspaceId !== null
        ? String(options.workspaceId)
        : ''
    const dirPart = options?.directoryPrefix || ''
    const incPart = options?.includeFiles ? '1' : '0'
    const missPart = options?.showMissing === false ? '0' : '1'
    const cacheKey = `${locale}::${root || ''}::${dbPath || ''}::${wsPart}::${dirPart}::${incPart}::${missPart}`
    const cached = this._taxonomyTreeCache.get(cacheKey)
    if (cached && Date.now() - cached.time < OmniClientBase.TAXONOMY_CACHE_TTL) {
      return cached.data
    }

    // 并发合并 (Singleflight / In-Flight Request Coalescing)：
    // 若同一 cacheKey 的请求正在在途执行，直接复用该 Promise，彻底杜绝并发惊群击穿打向 Omni
    const inFlight = this._inFlightTaxonomyTree.get(cacheKey)
    if (inFlight) {
      return inFlight
    }

    const reqEpoch = this._taxonomyCacheEpoch
    let fetchPromise!: Promise<OmniTaxonomyTreeResponse | null>
    fetchPromise = (async () => {
      try {
        // 冷启动不得阻塞调用方（已分析目录 / 虚拟目录左侧「分类维度」面板首屏会 await 本方法）：
        // 原实现经 request() 内的 omniService.ensureRunning() 同步等待引擎 spawn 后的探活轮询
        // （最长 200×200ms = 40s），叠加请求本身超时重试，会让面板长时间停在"加载中"。
        // 此处改为：探活不通 ⇒ 触发后台预热并立即降级（返回历史缓存或 null），
        // 引擎就绪后由渲染进程监听 omni:status-changed 主动重取，用户无感补齐受控维度树。
        //
        // 注意：探活必须放在 IIFE 内部（而非创建 fetchPromise 之前）——否则 await 会打开
        // 并发窗口，使下面的 inFlight 登记失去原子性，Singleflight 合并随之失效。
        if (!(await omniService.checkHealth())) {
          void omniService.start().catch((err: unknown) => {
            logger.warn(LogCategory.DIMENSION_SERVICE, '[OmniClient] Omni 引擎后台预热失败:', err)
          })
          if (cached && reqEpoch === this._taxonomyCacheEpoch) {
            logger.warn(
              LogCategory.DIMENSION_SERVICE,
              '[OmniClient] Omni 引擎未就绪，taxonomy 树降级使用历史缓存（已触发后台预热）'
            )
            return { ...cached.data, _fromStaleCache: true }
          }
          logger.warn(
            LogCategory.DIMENSION_SERVICE,
            '[OmniClient] Omni 引擎未就绪，taxonomy 树本次降级为空树（已触发后台预热，就绪后自动重取）'
          )
          return null
        }

        const params = new URLSearchParams({ locale })
        if (root) params.set('root', root)
        if (dbPath) {
          params.set('dbPath', dbPath)
        }
        if (wsPart) {
          params.set('workspaceId', wsPart)
        }
        if (dirPart) {
          params.set('directoryPrefix', dirPart)
        }
        if (options?.includeFiles) {
          params.set('includeFiles', 'true')
        }
        if (options?.showMissing !== undefined) {
          params.set('showMissing', options.showMissing ? 'true' : 'false')
        }
        // 单次 20s 预算且不做重试（retries = 0），防止重查询二次放大超时拖垮前端 25s 加载上限
        this._releasedTaxonomyDbPaths.clear()
        const res = await this.request<OmniTaxonomyTreeResponse>(
          `/api/v1/taxonomy/tree?${params.toString()}`,
          undefined,
          TAXONOMY_TREE_TIMEOUT_MS,
          0
        )
        if (res && res.rootNodes && res.rootNodes.length > 0) {
          if (reqEpoch === this._taxonomyCacheEpoch) {
            this._taxonomyTreeCache.set(cacheKey, { data: res, time: Date.now() })
          }
          return res
        }
        // 降级兜底：若网络请求偶发失败但存在历史缓存，优先使用历史缓存，杜绝受控维度根坍塌
        if (cached && reqEpoch === this._taxonomyCacheEpoch) {
          logger.warn(
            LogCategory.DIMENSION_SERVICE,
            `[OmniClient] getTaxonomyTree 请求失败，降级使用历史缓存数据`
          )
          return { ...cached.data, _fromStaleCache: true }
        }
        return res
      } finally {
        if (this._inFlightTaxonomyTree.get(cacheKey) === fetchPromise) {
          this._inFlightTaxonomyTree.delete(cacheKey)
        }
      }
    })()

    this._inFlightTaxonomyTree.set(cacheKey, fetchPromise)
    return fetchPromise
  }

  /**
   * 主动释放 Omni 缓存的主库只读 SQLite 连接：POST /api/v1/taxonomy/release-db
   * 供 Desktop 在数据库重置、备份恢复、低峰 VACUUM、损坏隔离或退出关库前调用，防止 Windows 文件句柄锁死 (EBUSY/EPERM)。
   * 内部维护 `_taxonomyDbReleased` 幂等状态，避免二次释放产生冗余 warn（Spec §2.1 / Ticket 03）。
   */
  async releaseTaxonomyDb(
    dbPath?: string,
    options?: { force?: boolean; throwOnError?: boolean }
  ): Promise<number> {
    const dbKey = this.normalizeReleaseDbKey(dbPath)
    if (
      !options?.force &&
      (this._releasedTaxonomyDbPaths.has(dbKey) || this._releasedTaxonomyDbPaths.has('*'))
    ) {
      logger.debug(
        LogCategory.DIMENSION_SERVICE,
        '[OmniClient] releaseTaxonomyDb 已释放，跳过重复调用'
      )
      return 0
    }
    if (typeof omniService?.isReady !== 'function' || !omniService.isReady()) {
      if (options?.throwOnError) {
        throw new Error('omni_not_ready')
      }
      return 0
    }
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2000)
      try {
        const res = await this.request<{ success?: boolean; released?: number }>(
          '/api/v1/taxonomy/release-db',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(dbPath ? { dbPath } : {}),
            signal: controller.signal
          },
          2000,
          0,
          { bypassEnsureRunning: true, allowDuringQuit: true }
        )
        if (res !== null) {
          this._releasedTaxonomyDbPaths.add(dbKey)
          return Number(res.released ?? 0)
        }
        if (options?.throwOnError) {
          throw new Error('release_taxonomy_db_failed')
        }
        return 0
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      if (options?.throwOnError) {
        throw err
      }
      if (processReaper.isQuittingState()) {
        logger.debug(
          LogCategory.DIMENSION_SERVICE,
          '[OmniClient] 退出期 releaseTaxonomyDb 调用异常（降级继续退出）:',
          err
        )
      } else {
        logger.warn(
          LogCategory.DIMENSION_SERVICE,
          '[OmniClient] releaseTaxonomyDb 调用失败（降级继续主流程）:',
          err
        )
      }
      return 0
    }
  }

  /**
   * Spec §3.3 冻结契约：POST /api/v1/db/quick-check
   * 委托 Omni 侧只读连接异步执行 PRAGMA quick_check + FTS 完整性核验（客户端超时 >= 120s，走 kind: 'long' 避免长耗时误判不健康）。
   */
  async quickCheckDb(
    dbPath: string,
    options?: { timeoutMs?: number }
  ): Promise<OmniDbQuickCheckResponse> {
    if (processReaper.isQuittingState()) {
      return { status: 'busy_or_unavailable', error_detail: 'app_quitting' }
    }
    if (typeof omniService?.isReady !== 'function' || !omniService.isReady()) {
      return { status: 'busy_or_unavailable', error_detail: 'omni_not_ready' }
    }
    this._releasedTaxonomyDbPaths.delete(this.normalizeReleaseDbKey(dbPath))
    this._releasedTaxonomyDbPaths.delete('*')
    const requestedTimeout =
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : DB_QUICK_CHECK_MIN_TIMEOUT_MS
    const timeoutMs = Math.max(DB_QUICK_CHECK_MIN_TIMEOUT_MS, requestedTimeout)
    try {
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/v1/db/quick-check`, {
        method: 'POST',
        kind: 'long',
        timeoutMs,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ db_path: dbPath })
      })
      if (!res.ok) {
        return { status: 'busy_or_unavailable', error_detail: `http_${res.status}` }
      }
      const data = (await res.json().catch(() => null)) as OmniDbQuickCheckResponse | null
      if (
        data &&
        (data.status === 'ok' ||
          data.status === 'fts_index_corrupt' ||
          data.status === 'corrupt' ||
          data.status === 'busy_or_unavailable')
      ) {
        return data
      }
      return { status: 'busy_or_unavailable', error_detail: 'invalid_or_empty_response' }
    } catch (err) {
      logger.warn(LogCategory.DIMENSION_SERVICE, '[OmniClient] quickCheckDb 调用异常:', err)
      return {
        status: 'busy_or_unavailable',
        error_detail: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /**
   * 拉取多语言别名行：GET /api/v1/taxonomy/aliases?locale={lang}&source={source}&codes={codes}
   * 供主库语言分表初值写入（Fix-01 首建拉全集 / Fix-02 切语言 codes= 补漏）。
   * @param locale 语言区域代码，如 zh-CN
   * @param options.source 受控 source 列表（逗号分隔，如 'tag,dimension'），仅返回 file_tags.source 命中的行
   * @param options.codes 精确 tag_code 列表（内部自动逗号拼接），未命中 code 不出行
   * @param options.prefix 兼容保留的旧前缀过滤（builtin / omw）
   */
  async getTaxonomyAliases(
    locale = 'zh-CN',
    options?: {
      source?: string
      codes?: string[]
      prefix?: string
      timeoutMs?: number
      retries?: number
      bypassEnsureRunning?: boolean
    }
  ): Promise<OmniTagAliasRow[] | null> {
    const params = new URLSearchParams({ locale })
    if (options?.source) params.set('source', options.source)
    if (options?.codes?.length) params.set('codes', options.codes.join(','))
    if (options?.prefix) params.set('prefix', options.prefix)
    this._lastTaxonomyAliasesError = null
    return this.request<OmniTagAliasRow[]>(
      `/api/v1/taxonomy/aliases?${params.toString()}`,
      undefined,
      options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options?.retries ?? 2,
      {
        bypassEnsureRunning: options?.bypassEnsureRunning,
        onErrorResponse: (status, errorCode) => {
          this._lastTaxonomyAliasesError = { status, errorCode, at: Date.now() }
        }
      }
    )
  }

  /**
   * 按 lemma 批量回源语义包受控词：POST /api/v1/taxonomy/inspect-tag
   *
   * 运行时「首见回源」专用：本地 tag_aliases 镜像未命中的 lemma，用本端点查 pack。
   * 端点内部按 lemma 精确匹配 pack 别名表（omw > hownet > builtin 权威优先级），
   * 只返回受控 code（is_controlled_code 校验），**永不返回 _ext**。
   * 回源场景无父级约束，targetParentCode 传空串即可（端点仍按 lemma 匹配返回 code）。
   *
   * @param items 批量 lemma 项
   * @param locale 语言区域代码，如 zh-CN
   * @param timeoutMs 单次请求预算，回源走打标主链路前置，默认 5000ms
   */
  async inspectTags(
    items: OmniInspectTagItem[],
    locale = 'zh-CN',
    timeoutMs = 5000
  ): Promise<OmniInspectTagBatchResponse | null> {
    if (!items.length) return { success: true, results: [] }
    return this.request<OmniInspectTagBatchResponse>(
      '/api/v1/taxonomy/inspect-tag',
      {
        method: 'POST',
        body: JSON.stringify({ items, language: locale })
      },
      timeoutMs
    )
  }

  /**
   * 向量批量写入/更新：POST /api/v1/vector/upsert
   * AI 分析提取 dense embedding 后由 Desktop 调用，向量由 Omni zvec 托管。
   * `encoderId` 必填：Omni 侧缺省即 400 `encoder_id_required`，禁止由本层补默认值。
   */
  async upsertVectors(
    items: OmniVectorUpsertItem[],
    timeoutMs = 15000
  ): Promise<OmniVectorUpsertResponse | null> {
    if (!items.length) return { success: true, count: 0 }
    const payload = {
      items: items.map(item => ({
        fileFingerprint: item.fileFingerprint,
        vector: item.vector,
        encoderId: item.encoderId
      }))
    }
    return this.request<OmniVectorUpsertResponse>(
      '/api/v1/vector/upsert',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      },
      timeoutMs
    )
  }

  /** 便捷写入单文件向量（`encoderId` 必填，语义同 upsertVectors） */
  async upsertVector(
    fileFingerprint: string,
    vector: number[],
    encoderId: number
  ): Promise<OmniVectorUpsertResponse | null> {
    return this.upsertVectors([{ fileFingerprint, vector, encoderId }])
  }

  /**
   * 以向量搜文件：POST /api/v1/vector/search
   * 以文搜图、搜文档、相似文件推荐统一入口。
   * `options.encoderFilter` 必填（无默认值、无「缺省不过滤」兜底）：Omni 侧缺省或空数组即
   * 400 `encoder_filter_required`；白名单由 `resolveQueryEncoderFilter` 按当前档位给出。
   */
  async searchVectors(
    vector: number[],
    topK: number,
    options: {
      encoderFilter: number[]
      threshold?: number
      /** 可选工作区作用域过滤 ID：下推至 Omni 向量引擎前置过滤，防止其他工作区向量占满 Top-K */
      workspaceId?: number
      /**
       * 单次请求预算（毫秒）。缺省沿用 `DEFAULT_TIMEOUT_MS`。
       * CLIP 第 5 路必须显式传冷/热态预算，否则 phase2 会被这条链路拖到
       * `timeoutMs × (retries + 1) + 退避` 的量级，与「热态 ≤800ms」的契约冲突。
       */
      timeoutMs?: number
      /** 重试次数。CLIP 路传 0：预算已按冷/热态给定，重试会成倍放大首屏等待。 */
      retries?: number
    }
  ): Promise<OmniVectorSearchResponse | null> {
    if (this._quarantineDispatchBlocked) {
      logger.debug(
        LogCategory.DIMENSION_SERVICE,
        '[OmniClient] 主库损坏隔离态，短路 searchVectors 请求'
      )
      return null
    }
    const payload: Record<string, unknown> = {
      vector,
      topK,
      threshold: options.threshold,
      encoderFilter: options.encoderFilter
    }
    if (options.workspaceId != null) {
      payload.workspaceId = options.workspaceId
    }
    return this.request<OmniVectorSearchResponse>(
      '/api/v1/vector/search',
      {
        method: 'POST',
        body: JSON.stringify(payload)
      },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.retries ?? 2
    )
  }

  /**
   * 批量按指纹与维度读取反量化向量：POST /api/v1/vector/get
   *
   * Spec §2.2 硬约束：直接委托 `this.fetchOmni`（kind: 'call', timeoutMs, retries: 0），
   * 避免默认 `this.request()` 8s 假超时触发引擎重启误杀。
   */
  async getVectors(
    fileFingerprints: string[],
    dim = 384,
    timeoutMs = 10000,
    options?: { includeVectors?: boolean; signal?: AbortSignal }
  ): Promise<OmniVectorGetResponse | null> {
    if (!fileFingerprints.length) return { vectors: [], count: 0 }
    if (options?.signal?.aborted) return null
    if (processReaper.isQuittingState()) {
      logger.debug(
        LogCategory.DIMENSION_SERVICE,
        '[OmniClient] 应用正在退出，短路 /api/v1/vector/get 请求'
      )
      return null
    }
    if (typeof omniService?.isReady === 'function' && !omniService.isReady()) {
      logger.debug(
        LogCategory.DIMENSION_SERVICE,
        '[OmniClient] Omni 尚未就绪，短路 /api/v1/vector/get 请求'
      )
      return null
    }
    try {
      const includeVectors = options?.includeVectors ?? true
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(includeVectors && FFV1_CODEC_AVAILABLE
          ? { Accept: `${FFV1_CONTENT_TYPE}, application/json` }
          : { Accept: 'application/json' })
      }
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/v1/vector/get`, {
        method: 'POST',
        kind: 'call',
        timeoutMs,
        signal: options?.signal,
        headers,
        body: JSON.stringify(
          includeVectors
            ? { fileFingerprints, dim }
            : { fileFingerprints, dim, includeVectors: false }
        )
      })
      if (!res.ok) {
        logger.warn(
          LogCategory.DIMENSION_SERVICE,
          `[OmniClient] HTTP ${res.status} /api/v1/vector/get`
        )
        return null
      }
      const contentType = res.headers?.get?.('content-type')
      if (includeVectors && FFV1_CODEC_AVAILABLE && isFfv1ContentType(contentType)) {
        const rawBuf = new Uint8Array(await res.arrayBuffer())
        const decoded = decodeFfv1VectorResponse(rawBuf)
        const vectors: Array<{ fileFingerprint: string; vector: number[]; encoderId: number }> = []
        for (let i = 0; i < decoded.entries.length && i < fileFingerprints.length; i++) {
          const entry = decoded.entries[i]
          if (!entry) continue
          vectors.push({
            fileFingerprint: fileFingerprints[i],
            vector: Array.from(entry.vector),
            encoderId: entry.encoderId
          })
        }
        return {
          vectors,
          count: vectors.length
        }
      }
      return (await res.json()) as OmniVectorGetResponse
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      if (
        options?.signal?.aborted ||
        processReaper.isQuittingState() ||
        (typeof omniService?.isReady === 'function' && !omniService.isReady())
      ) {
        logger.debug(
          LogCategory.DIMENSION_SERVICE,
          `[OmniClient] /api/v1/vector/get 请求中止或 Omni 未就绪，已降级返回 null: ${errMsg}`
        )
      } else {
        logger.warn(
          LogCategory.DIMENSION_SERVICE,
          `[OmniClient] /api/v1/vector/get 请求异常: ${errMsg}`
        )
      }
      return null
    }
  }

  /**
   * 轻量批量向量存在性探活（Wave 2）：传 `includeVectors: false`，
   * 跳过 Omni 侧 INT8 反量化与大浮点数组传输，同时完整保留 `fileFingerprint` 与 `encoderId`。
   */
  async checkVectorsExist(
    fileFingerprints: string[],
    dim = 384,
    timeoutMs = 10000
  ): Promise<OmniVectorGetResponse | null> {
    return this.getVectors(fileFingerprints, dim, timeoutMs, { includeVectors: false })
  }

  /**
   * 批前主动预热底座与感知塔：POST /api/v1/engine/warmup（Spec §2.1 / §3.1）
   *
   * - 走 `fetchOmni` `kind: 'long'` + 60s 预算 + `retries: 0`；
   * - 若信号主动 Abort，则原样上抛供队列栅栏识别抢占/暂停/排空；
   * - 非 Abort 异常 / 非 2xx 均 Fail-Open 记录 warn 返回 null。
   */
  async warmupEngine(
    plan: {
      textAndLexicon: boolean
      visionTower: boolean
      nsfwDetector: boolean
      imageOcr: boolean
      ocrModelSize?: 'tiny' | 'small'
    },
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{
    ready: boolean
    textReady: boolean
    trieReady: boolean
    vectorTableReady: boolean
    semanticGraphReady: boolean
    visionReady: boolean
    nsfwReady: boolean
    ocrReady: boolean
    warmupMs: number
    warnings: string[]
  } | null> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : Object.assign(new Error('Aborted'), { name: 'AbortError' })
    }
    try {
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/v1/engine/warmup`, {
        method: 'POST',
        kind: 'long',
        timeoutMs: options?.timeoutMs ?? 60_000,
        signal: options?.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(plan)
      })
      if (!res.ok) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[OmniClient] HTTP ${res.status} /api/v1/engine/warmup 失败，Fail-Open 放行`
        )
        return null
      }
      return await res.json()
    } catch (err) {
      if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err
      }
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[OmniClient] /api/v1/engine/warmup 请求异常，Fail-Open 放行: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    }
  }

  /** 批量删除向量：DELETE /api/v1/vector/delete */
  async deleteVectors(fileFingerprints: string[]): Promise<OmniVectorDeleteResponse | null> {
    if (!fileFingerprints.length) return { success: true, deletedCount: 0 }
    return this.request<OmniVectorDeleteResponse>('/api/v1/vector/delete', {
      method: 'DELETE',
      body: JSON.stringify({ fileFingerprints })
    })
  }

  /**
   * CLIP 文本塔探活：GET /health → `clipText` 五字段（工单 12 AC1）。
   *
   * 5 分钟缓存：探活本身要打一次 HTTP，若每次查询都探活会把首屏延迟抬高一个量级；
   * 缓存按**成功响应**写入，失败不缓存（引擎热启动完成后应立即恢复）。
   */
  protected _clipTextHealthCacheMap: Map<string, { data: OmniClipTextHealth; time: number }> =
    new Map()
  protected _clipTextHealthInFlightMap: Map<string, Promise<OmniClipTextHealth | null>> = new Map()

  async getClipTextHealth(options?: {
    lang?: string | null
    forceRefresh?: boolean
  }): Promise<OmniClipTextHealth | null> {
    const langKey = (options?.lang || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
    const now = Date.now()
    const cached = this._clipTextHealthCacheMap.get(langKey)
    if (!options?.forceRefresh && cached && now - cached.time < CLIP_TEXT_HEALTH_TTL_MS) {
      return cached.data
    }
    // Singleflight：并发查询按语言键共用同一次探活
    const inFlight = this._clipTextHealthInFlightMap.get(langKey)
    if (inFlight) return inFlight

    const task = (async () => {
      try {
        await omniService.ensureRunning()
        const query = options?.lang ? `?lang=${encodeURIComponent(options.lang)}` : ''
        const res = await this.fetchOmni(`${this.getBaseUrl()}/health${query}`, {
          kind: 'probe',
          timeoutMs: 2000
        })
        if (!res.ok) {
          logger.warn(
            LogCategory.SYSTEM,
            `[omni-client] CLIP 文本探活响应异常 (HTTP ${res.status})，本轮按不可用处理`
          )
          return null
        }
        const data = (await res.json()) as { clipText?: Partial<OmniClipTextHealth> }
        const raw = data?.clipText
        if (!raw || typeof raw !== 'object') {
          logger.warn(
            LogCategory.SYSTEM,
            '[omni-client] CLIP 文本探活响应缺少 clipText 载荷，本轮按不可用处理'
          )
          return null
        }
        const health: OmniClipTextHealth = {
          available: raw.available === true,
          imageEncoder: typeof raw.imageEncoder === 'string' ? raw.imageEncoder : null,
          textModelReady: raw.textModelReady === true,
          vocabReady: raw.vocabReady === true,
          textOutputVerified:
            raw.textOutputVerified === true
              ? true
              : raw.textOutputVerified === false
                ? false
                : null,
          chineseClip: raw.chineseClip as OmniClipTextHealth | undefined,
          mobileClip: raw.mobileClip as OmniClipTextHealth | undefined
        }
        this._clipTextHealthCacheMap.set(langKey, { data: health, time: Date.now() })
        return health
      } catch (err) {
        // AGENTS §2.9：检索链路的降级必须留痕，禁止静默吞异常。
        // 频次天然受 CLIP_TEXT_HEALTH_TTL_MS（5 分钟缓存）限制，不会把热路刷成告警风暴。
        logger.warn(
          LogCategory.SYSTEM,
          '[omni-client] CLIP 文本探活失败，本轮按不可用处理:',
          err instanceof Error ? err.message : String(err)
        )
        return null
      } finally {
        this._clipTextHealthInFlightMap.delete(langKey)
      }
    })()
    this._clipTextHealthInFlightMap.set(langKey, task)
    return task
  }

  /** 清空 CLIP 文本探活缓存（档位切换/引擎重启后调用） */
  clearClipTextHealthCache(): void {
    this._clipTextHealthCacheMap.clear()
    this._clipTextHealthInFlightMap.clear()
  }

  /**
   * CLIP 文本塔编码：POST /api/v1/vector/embed-clip-text（工单 12）。
   *
   * 与 `request()` 的区别（**不可合并**）：
   * - 不重试：超时预算由调用方按冷/热态给定，重试会成倍放大首屏等待；
   * - 不吞状态码：429 `busy` 与 503 必须可区分（前者不计熔断失败、不清空热态时间戳）；
   * - 超时由 `AbortSignal.timeout` 施加，`coldStart` 只回传给埋点，不参与预算判定。
   *
   * `encoderId` 留痕（R4-5，ADR-0054）：本接口与向量检索侧的 `encoderId` 是引擎硬编码常量，
   * 不是「这个向量确实来自当前模型」的身份证明；跨嵌入空间唯一真实防护是
   * `getClipTextHealth().imageEncoder === 'chinese_clip'` 门禁。不要因为拿到 `encoderId` 就认为
   * 空间一致已被保证（也不要因此新增字段解析）。
   */
  async embedClipText(
    text: string,
    options: { lang?: string; timeoutMs: number }
  ): Promise<OmniEmbedClipTextResult> {
    const payload = (text ?? '').trim()
    if (!payload) return { ok: false, error: 'empty_text', status: 422 }
    try {
      await omniService.ensureRunning()
      const reqBody: { text: string; lang?: string } = { text: payload }
      if (options?.lang) {
        reqBody.lang = options.lang
      }
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/v1/vector/embed-clip-text`, {
        kind: 'call',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
        timeoutMs: options.timeoutMs
      })
      let body: any = null
      try {
        body = await res.json()
      } catch {
        body = null
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: typeof body?.error === 'string' ? body.error : `http_${res.status}`
        }
      }
      if (!body || !Array.isArray(body.vector) || body.vector.length === 0) {
        return { ok: false, status: res.status, error: 'bad_shape' }
      }
      return {
        ok: true,
        status: res.status,
        vector: body.vector as number[],
        dim: typeof body.dim === 'number' ? body.dim : body.vector.length,
        encoderId: typeof body.encoderId === 'number' ? body.encoderId : undefined,
        coldStart: body.coldStart === true,
        loadMs: typeof body.loadMs === 'number' ? body.loadMs : undefined,
        encodeMs: typeof body.encodeMs === 'number' ? body.encodeMs : undefined
      }
    } catch (err: unknown) {
      const name = err instanceof Error ? err.name : ''
      const error = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'transport'
      return { ok: false, error }
    }
  }

  /**
   * 真实目录快速文件名检索：GET /api/v1/search/fs?dir={dir}&q={q}&limit={limit}
   * 由 Omni 内在 walker 直接扫描磁盘目录返回实时命中（含未 AI 分析文件），
   * 结果中带 fileFingerprint 的项即为已分析文件，可与向量/FTS 候选去重
   */
  async searchFastFs(
    dir: string,
    query: string,
    limit = 100
  ): Promise<OmniSearchFsResponse | null> {
    // 关键防御：若 Omni 尚未完全就绪（未拉起/拉起中/崩溃恢复中），绝不死等 40s，立即返回 null 走本地 FTS5 毫秒级兜底并静默预热
    if (!omniService.isReady()) {
      void omniService.ensureRunning().catch(() => {})
      return null
    }
    const params = new URLSearchParams({ dir: dir, q: query, limit: String(limit) })
    return this.request<OmniSearchFsResponse>(
      `/api/v1/search/fs?${params.toString()}`,
      undefined,
      1500,
      0,
      { bypassEnsureRunning: true }
    )
  }

  /**
   * 目录画像双轨高速采样：POST /api/v1/fs/profile
   * Windows 优先 Everything IPC（空关键词 path:"dir"），不可用或未命中时自动降轨至 Rust 多线程分层 BFS。
   * 若 Omni 尚未就绪，立即返回 null 让调用方零等待回退本地 Node BFS（不主动拉起 Omni，避免轻量探测副作用）。
   */
  async profileDirectoryFastFs(req: OmniFsProfileRequest): Promise<OmniFsProfileResponse | null> {
    if (typeof omniService?.isReady !== 'function' || !omniService.isReady()) {
      return null
    }
    const budgetMs = Math.max(100, Math.min(Math.floor(req.timeBudgetMs ?? 1500), 15000))
    // 略大于 Omni Axum 外层 budgetMs + 300ms 护栏，以便在 504 场景下可正常收到服务端超时响应
    const httpTimeoutMs = budgetMs + 400
    return this.request<OmniFsProfileResponse>(
      '/api/v1/fs/profile',
      {
        method: 'POST',
        body: JSON.stringify({
          ...req,
          timeBudgetMs: budgetMs
        })
      },
      httpTimeoutMs,
      0,
      { bypassEnsureRunning: true }
    )
  }

  /**
   * 段落级语义对齐：POST /api/v1/vector/match-passages
   * 将查询向量与候选文件的前置分段列表对齐，返回每文件最契合段落与相似度，
   * 用于对无字面命中候选生成语义召回摘要。
   *
   * `profile`/`dim` 必须随当前嵌入档位传入：gemma_unified 下由 Omni 端 EmbeddingGemma
   * 文本塔编码（与库内 gemma 槽位同空间）；缺省按 classic_light（bekko-a8m 384d）处理。
   * 严禁在 gemma 档位下省略 profile——那会让 Omni 端回退加载 bekko-a8m。
   *
   * 防重试雪崩契约：段落对齐属于非关键摘要富化路径（失败直接降级首段摘要），
   * 默认 fail-fast（timeoutMs=3000ms、retries=0），严禁沿用 8s×3 次重试阻塞 Phase 2 25 秒。
   */
  async matchPassages(
    query: string,
    items: OmniMatchPassagesItem[],
    options?: {
      profile?: string
      dim?: number
      timeoutMs?: number
      retries?: number
      budgetMs?: number
    }
  ): Promise<OmniMatchPassagesResponse | null> {
    if (!items.length) return { matches: [], durationMs: 0 }
    const timeoutMs = options?.timeoutMs ?? 3000
    const retries = options?.retries ?? 0
    const budgetMs = Math.max(100, Math.floor(options?.budgetMs ?? Math.max(500, timeoutMs - 500)))
    return this.request<OmniMatchPassagesResponse>(
      '/api/v1/vector/match-passages',
      {
        method: 'POST',
        body: JSON.stringify({
          query,
          items,
          profile: options?.profile,
          dim: options?.dim,
          budgetMs
        })
      },
      timeoutMs,
      retries
    )
  }

  /**
   * 触发 Omni 热重载维度执行策略：POST /api/taxonomy/reload-policies (DEC-04)
   * Omni 会重新从主库 system_config 只读读取 DIMENSION_POLICIES 并刷新内存索引
   */
  async reloadDimensionPolicies(): Promise<{ success: boolean; error?: string } | null> {
    return this.request<{ success: boolean; error?: string }>('/api/taxonomy/reload-policies', {
      method: 'POST'
    })
  }

  /** tokenizeText 冷态边沿降噪状态（避免未就绪时逐键刷屏） */
  protected lastTokenizeReadyState: boolean | undefined
}
