/**
 * 分析管道错误结构化分类（Fix-07）
 *
 * 背景：旧实现以 `errorMsg.includes('元数据'/'提取'/'Markitdown'…)` 等中文文案子串
 * 匹配做错误分类，文案或翻译一变即失效。本模块改为结构化依据：
 * - 阶段标记（errorPhase）：由推理阶段调用点边界（processLocalAnalysis / quick-name）
 *   对向上冒泡的错误显式打标；未打标错误保守视为「非推理失败」——不允许 Tier 1
 *   静默降级兜底，防止落库/未知异常被伪装成 AI 推理失败而吞掉；
 * - 超时标记：依赖超时抛出点设置的 `name === 'TimeoutError'`（或 Node 网络层
 *   `code === 'ETIMEDOUT'`），不再匹配「超时」文案。
 */

import { isEngineSwappingError } from '../../engine-bridge/engine-swapping-coordinator'
import { OmniPerceptionHttpError } from '../../system/omni-service/types'

/** 分析管道错误来源阶段 */
export type AnalysisErrorPhase = 'extraction' | 'inference'

/**
 * 结构化超时错误工厂（与 electron-llamaIndex-service 的 runtime/utils/timeout-error.ts 对齐）：
 * 跨包无法共享实现，故 Desktop 侧保留同构工厂；标记契约一致（name/errorType）。
 */
export function createTimeoutError(message: string): Error {
  const error = new Error(message)
  error.name = 'TimeoutError'
  // 对齐 @firefly/types AIErrorType.REQUEST_TIMEOUT 的既有分类词汇（以字符串赋值避免跨包依赖）
  ;(error as Error & { errorType?: string }).errorType = 'REQUEST_TIMEOUT'
  return error
}

/** 可承载阶段标记的错误对象形状 */
interface TaggableError {
  errorPhase?: AnalysisErrorPhase
}

/**
 * 给错误对象打阶段标记并原样返回（供 `.catch(err => { throw tagErrorPhase(err, 'inference') })` 使用）。
 * 冻结对象无法打标时静默跳过，不改变原错误传播。
 */
export function tagErrorPhase<E>(err: E, phase: AnalysisErrorPhase): E {
  if (err && typeof err === 'object') {
    try {
      ;(err as unknown as Error & TaggableError).errorPhase = phase
    } catch {
      // 冻结/只读错误对象：降级标记丢失属可容忍，分类回退到保守默认（非推理失败）
    }
  }
  return err
}

/** 读取错误对象的阶段标记（未打标返回 undefined） */
export function getErrorPhase(err: unknown): AnalysisErrorPhase | undefined {
  return err && typeof err === 'object' ? (err as TaggableError).errorPhase : undefined
}

/** 是否为超时错误（结构化标记，不匹配文案；errorType 对齐 AIErrorType.REQUEST_TIMEOUT） */
export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: string; code?: string; errorType?: string }
  return e.name === 'TimeoutError' || e.code === 'ETIMEDOUT' || e.errorType === 'REQUEST_TIMEOUT'
}

/**
 * Electron `net` 模块连接层失败码白名单。
 *
 * `net.request` / `net.fetch` 的连接失败以 `net::ERR_xxx` 形式出现在 message 中，
 * 与 Node 层 `ECONNREFUSED` / `ECONNRESET` 是**两套互不包含的文案**
 * （`ERR_CONNECTION_REFUSED` 与 `ECONNREFUSED` 没有公共子串），必须分别覆盖。
 *
 * 漏判后果（2026-10-22 事故）：引擎进程退出后端口无监听，队列 166 个文件在 18 秒内
 * 全部以 `文本文件AI分析失败: net::ERR_CONNECTION_REFUSED` 失败并被判为永久 failed ——
 * 既不恢复 pending，也不等待引擎就绪后重试，用户侧只看到「引擎发生错误」。
 * 连接被拒绝/重置/关闭/中止均属「基础设施尚未就绪或正在重启」的瞬态状态，
 * 唯一正确处理是回到 pending 等待引擎恢复。
 */
const ELECTRON_NET_TRANSIENT_CODES = [
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_ABORTED',
  'ERR_CONNECTION_FAILED'
] as const

/** 文本是否命中 Electron net 连接层失败码 */
function matchesElectronNetTransientCode(text: string | undefined): boolean {
  if (!text) return false
  return ELECTRON_NET_TRANSIENT_CODES.some(code => text.includes(code))
}

/**
 * 引擎暖机期文案（HTTP 503 语义，但常在链路上被压成纯文本，status 丢失）。
 *
 * 来源（2026-10-26 / 2026-10-30 实测日志）：
 *   - 萤核引擎反代，模型加载中：`{"error":{"message":"AI engine is starting, please try again","code":503}}`
 *   - 萤核引擎反代，推理服务从未启动：`{"error":{"message":"AI engine service is not started","code":"engine_service_stopped"}}`
 *   - llama-server 直答：`{"error":{"message":"Loading model","type":"unavailable_error","code":503}}`
 * 三者都是「引擎暂时不可用、稍后恢复」的瞬态状态，恢复 pending 等待引擎就绪即可，
 * 严禁判为永久 failed（历史缺陷：被归一化成「缺少choices字段」硬失败，
 * 文件直接失败且渲染层滞留「引擎异常」，与「引擎状态良好」同屏矛盾）。
 *
 * **注意**：`AI engine failed to start`（HTTP 500 / `engine_failed`）**不得**加入本表。
 * 引擎启动失败是确定性错误，必须上浮为永久 failed，否则会无限 pending 重试、故障永不上浮。
 */
const ENGINE_WARMUP_MESSAGES = [
  'AI engine is starting',
  'AI engine service is not started',
  'AI engine is swapping models',
  'engine_swapping',
  'swapping models',
  'Loading model',
  'model is loading',
  '模型加载中'
] as const

/** 文本是否命中引擎暖机期文案 */
function matchesEngineWarmupMessage(text: string | undefined): boolean {
  if (!text) return false
  return isEngineSwappingError(text) || ENGINE_WARMUP_MESSAGES.some(msg => text.includes(msg))
}

/** 传输门控与引擎反代瞬态结构化错误码白名单（鸭子类型识别，不依赖跨包 instanceof） */
const TRANSIENT_ENGINE_ERROR_CODES = new Set([
  'engine_service_stopped',
  'engine_starting',
  'engine_swapping'
])

/**
 * 精准识别反代回报的 `engine_service_stopped`（Proxy Desync / 引擎推理服务未启动）错误。
 * 匹配结构化错误码 `code`/`errorCode`/`error.code === 'engine_service_stopped'`，
 * 或错误消息包含 `'AI engine service is not started'` / `'engine_service_stopped'`。
 */
export function isEngineServiceStoppedError(err: unknown): boolean {
  if (!err) return false
  if (typeof err === 'string') {
    return (
      err.includes('AI engine service is not started') || err.includes('engine_service_stopped')
    )
  }
  if (typeof err !== 'object') return false

  const e = err as {
    code?: unknown
    errorCode?: unknown
    message?: unknown
    error?: { code?: unknown; message?: unknown }
  }
  if (
    e.code === 'engine_service_stopped' ||
    e.errorCode === 'engine_service_stopped' ||
    e.error?.code === 'engine_service_stopped'
  ) {
    return true
  }

  const topMsg = typeof e.message === 'string' ? e.message : ''
  const nestedMsg = typeof e.error?.message === 'string' ? e.error.message : ''
  return (
    topMsg.includes('AI engine service is not started') ||
    topMsg.includes('engine_service_stopped') ||
    nestedMsg.includes('AI engine service is not started') ||
    nestedMsg.includes('engine_service_stopped')
  )
}

/** 是否为基础设施未就绪等瞬态错误（不可静默降级为完成，必须等待就绪或重试） */
export function isTransientInfraError(err: unknown): boolean {
  if (!err) return false

  // 严守 AGENTS.md §2.12：确定性失败 HTTP 500 (ProcessStatus::Failed / engine_failed) 必须上浮为永久错误，绝不混入瞬态重试
  if (typeof err === 'object') {
    const e = err as {
      status?: number
      statusCode?: number
      code?: string
      errorCode?: string
      message?: string
      error?: { code?: string; message?: string }
    }
    const status = e.status ?? e.statusCode ?? 0
    if (
      status === 500 ||
      e.code === 'engine_failed' ||
      e.errorCode === 'engine_failed' ||
      e.error?.code === 'engine_failed' ||
      (typeof e.message === 'string' &&
        (e.message.includes('ProcessStatus::Failed') ||
          e.message.includes('AI engine failed to start')))
    ) {
      return false
    }
  } else if (
    typeof err === 'string' &&
    (err.includes('ProcessStatus::Failed') || err.includes('AI engine failed to start'))
  ) {
    return false
  }

  // 唯一权威 503 模型置换与反代失步判定原语
  if (isEngineSwappingError(err) || isEngineServiceStoppedError(err)) {
    return true
  }

  if (err instanceof OmniPerceptionHttpError) {
    if (err.status === 429 || err.status === 408 || err.status === 503) {
      return true
    }
    return false
  }
  if (typeof err === 'object') {
    const e = err as {
      status?: number
      statusCode?: number
      code?: string
      errorCode?: string
      isTransient?: boolean
      message?: string
    }
    if (
      e.isTransient === true ||
      e.status === 503 ||
      e.status === 429 ||
      e.status === 408 ||
      e.statusCode === 503 ||
      e.code === 'ECONNREFUSED' ||
      e.code === 'ECONNRESET' ||
      e.code === 'EBUSY' ||
      (typeof e.code === 'string' && TRANSIENT_ENGINE_ERROR_CODES.has(e.code)) ||
      (typeof e.errorCode === 'string' && TRANSIENT_ENGINE_ERROR_CODES.has(e.errorCode)) ||
      matchesElectronNetTransientCode(e.code)
    ) {
      return true
    }
  }
  // 非 Error 实例的对象也可能携带 message（如跨进程 IPC 透传的错误快照），
  // 直接 String(err) 会退化成 "[object Object]" 而丢失判据
  const msg =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
        ? (err as { message: string }).message
        : String(err)
  if (msg.includes('ProcessStatus::Failed') || msg.includes('AI engine failed to start')) {
    return false
  }
  return (
    msg.includes('503') ||
    matchesEngineWarmupMessage(msg) ||
    msg.includes('AI 服务未就绪') ||
    msg.includes('AI服务未就绪') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('EBUSY') ||
    msg.includes('服务器未运行') ||
    msg.includes('服务尚未初始化') ||
    matchesElectronNetTransientCode(msg)
  )
}

export {
  classifyWorkerErrorKind,
  type AnalysisErrorKind
} from '../worker-orchestrator/worker-error-classifier'

/** 分析错误分类结果 */
export interface AnalysisErrorClassification {
  /** 是否超时（TimeoutError / ETIMEDOUT 标记） */
  isTimeout: boolean
  /** 是否为基础设施未就绪等瞬态错误 */
  isTransient: boolean
  /** 来源阶段（未打标为 undefined） */
  errorPhase: AnalysisErrorPhase | undefined
  /**
   * 是否允许 Tier 1 命名兜底静默降级 —— 仅推理阶段（inference）的**超时类**失败才允许。
   *
   * 口径依据（slice-3 双层仲裁规格，issue-tier2-slice-3）：Tier 1 静默熔断保底仅 sanction
   * 「Tier 2 超时（默认 10s）或崩溃」：
   * - 超时：单文件推理过慢（如超大 PDF），Tier 1 命名仍可交付，降级为 completed (stage 2)；
   * - 崩溃：引擎进程崩溃在传输层表现为连接类瞬态错误，走 isTransientInfraError 的
   *   pending 等待重试路径，不经过本降级。
   *
   * 严禁降级的其余推理阶段失败（必须 surfaced 为 failed + 错误原因）：
   * - AI 接口契约违规：「AI响应格式异常：缺少choices字段」「收到空响应」「响应无效」
   *   「结果解析失败」等 —— 表明 Tier 2 服务端已无法产出有效推理结果，属系统性故障，
   *   逐文件必然复发。若静默降级，用户会在「全部 completed、无任何错误提示」的状态下
   *   丢失整个 AI 阶段产出，正是 AGENTS.md §2.9 禁止的静默降级（2026-10-20 用户报告：
   *   GPU 阶段 AI 接口错误未标记失败、队列无错误原因，反而标记已完成）。
   */
  allowTier1Fallback: boolean
}

/**
 * 对冒泡到 processFile 外层 catch 的错误做结构化分类。
 */
export function classifyAnalysisError(err: unknown): AnalysisErrorClassification {
  const errorPhase = getErrorPhase(err)
  const isTimeout = isTimeoutError(err)
  const isTransient = isTransientInfraError(err)
  return {
    isTimeout,
    isTransient,
    errorPhase,
    // 关键底线 1：瞬态基础设施未就绪（如 503/启动中/网络拒绝等）绝对禁止静默降级为 Stage 2 完成，
    //   必须恢复 pending 等待引擎就绪后重试；
    // 关键底线 2：AI 接口契约违规类错误（响应格式异常/空响应/解析失败等）同上严禁降级，
    //   它们是逐文件复发的系统性故障，必须 surfaced 为 failed + 错误原因；
    // 仅 slice-3 规格 sanction 的「Tier 2 超时」类允许 Tier 1 兜底（崩溃走瞬态重试路径）。
    allowTier1Fallback:
      !(err instanceof OmniPerceptionHttpError) &&
      errorPhase === 'inference' &&
      isTimeout &&
      !isTransient
  }
}

export type VisualPerceptionErrorDecision =
  | {
      kind: 'reconcile_409'
      failureCode: 'needs_plugin_update' | 'needs_app_update'
      reason?: string
      encoderId?: number
    }
  | {
      kind: 'asset_failure_500'
      failureCode: 'ASSET_MISSING' | 'ASSET_CORRUPT'
      countsForBreaker: true
      encoderId?: number
    }
  | { kind: 'input_rejected_422'; failureCode: 'INPUT_REJECTED'; countsForBreaker: false }
  | { kind: 'transient_retry'; status: number }
  | { kind: 'inference_bounded_retry'; failureCode: string; maxRetries: 2 }
  | { kind: 'unexpected_http'; failureCode: 'unexpected_http'; countsForBreaker: false }

/**
 * 视觉感知 HTTP 全状态码确定性分流（Spec v2.12 §3.3 / Ticket 09）
 */
export function classifyVisualPerceptionError(err: unknown): VisualPerceptionErrorDecision | null {
  if (!(err instanceof OmniPerceptionHttpError)) {
    return null
  }
  if (err.status === 409 || err.code === 'ENGINE_NOT_READY') {
    return {
      kind: 'reconcile_409',
      failureCode: err.reason === 'app_update_needed' ? 'needs_app_update' : 'needs_plugin_update',
      reason: err.reason,
      encoderId: err.encoderId
    }
  }
  if (err.status === 422 || err.code === 'INPUT_REJECTED') {
    return {
      kind: 'input_rejected_422',
      failureCode: 'INPUT_REJECTED',
      countsForBreaker: false
    }
  }
  if (err.code === 'ASSET_MISSING' || err.code === 'ASSET_CORRUPT') {
    return {
      kind: 'asset_failure_500',
      failureCode: err.code,
      countsForBreaker: true,
      encoderId: err.encoderId
    }
  }
  if (err.status === 429 || err.status === 408 || err.status === 503) {
    return { kind: 'transient_retry', status: err.status }
  }
  if (
    err.code === 'INFERENCE_FAILED' ||
    ((err.status === 500 || err.status === 502 || err.status === 504) &&
      err.code.startsWith('HTTP_'))
  ) {
    return {
      kind: 'inference_bounded_retry',
      failureCode: err.code,
      maxRetries: 2
    }
  }
  if (err.status === 413 || (err.status >= 400 && err.status < 500)) {
    return {
      kind: 'unexpected_http',
      failureCode: 'unexpected_http',
      countsForBreaker: false
    }
  }
  return {
    kind: 'inference_bounded_retry',
    failureCode: err.code || `HTTP_${err.status}`,
    maxRetries: 2
  }
}

const UNSUPPORTED_VISUAL_MEDIA_EXTS = new Set([
  '.rmvb',
  '.rm',
  '.swf',
  '.f4v',
  '.vob',
  '.asf',
  '.divx',
  '.xvid',
  '.dat',
  '.heic',
  '.heif',
  '.avif',
  '.raw',
  '.cr2',
  '.nef',
  '.arw',
  '.dng',
  '.psd'
])

const UNSUPPORTED_FORMAT_ERROR_RE =
  /unsupported|not\s+supported|unknown\s+decoder|decoder\b.*\bnot\s+found|could\s+not\s+find\s+codec|invalid\s+format|格式.*不支持|不支持.*格式/i

/**
 * 细分视觉 422 (`INPUT_REJECTED`) 的用户提示原因。
 *
 * Omni 对「解码失败 / 不支持的容器或编码（如 .rmvb）」与「文件本身损坏」统一返回 HTTP 422
 * `INPUT_REJECTED`，因此不得一概断言“文件已损坏”：
 * - `'unsupported_format'`：命中已知不支持/旧版容器扩展名，或后端报错明确指出格式/解码器不支持；
 * - `'unsupported_or_corrupt'`：其余无法区分是编码不支持还是文件损坏的 422 解码拒绝场景。
 */
export function classifyInputRejected422Reason(params: {
  filePath?: string | null
  fileName?: string | null
  error?: unknown
}): 'unsupported_format' | 'unsupported_or_corrupt' {
  const candidateName = (params.filePath || params.fileName || '').trim().toLowerCase()
  const lastSep = Math.max(candidateName.lastIndexOf('/'), candidateName.lastIndexOf('\\'))
  const dotIdx = candidateName.lastIndexOf('.')
  const ext = dotIdx > lastSep ? candidateName.slice(dotIdx) : ''
  if (ext && UNSUPPORTED_VISUAL_MEDIA_EXTS.has(ext)) {
    return 'unsupported_format'
  }

  const rawErrMsg =
    params.error instanceof Error
      ? params.error.message
      : typeof params.error === 'string'
        ? params.error
        : ''
  if (rawErrMsg && UNSUPPORTED_FORMAT_ERROR_RE.test(rawErrMsg)) {
    return 'unsupported_format'
  }

  return 'unsupported_or_corrupt'
}
