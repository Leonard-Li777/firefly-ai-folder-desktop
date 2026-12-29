/**
 * R-27（W6）超大文件物理拆分片段：原 `plugin-center-store.ts` 的纯展示/工具前置区。
 * 与主文件同目录，保持全部相对 import 深度不变；由原文件切片生成，既有实现与注释零改动。
 */
import { create } from 'zustand'
import { t } from '@app/languages'
import {
  normalizeCapabilitySlot,
  BUILTIN_MODULE_CATALOG_META,
  BUILTIN_PLUGIN_CATALOG_META,
  type BuiltinSharedResourceId,
  type ModuleAutoUpgradeState,
  type ModuleRuntimeCompatStatus,
  type OfflineImportOutdatedResource,
  type OfflineImportUserErrorCode
} from '@firefly/shared'

export type PluginCategory =
  | 'ai-engine'
  | 'perception'
  | 'media'
  | 'media_enhance'
  | 'tool'
  | 'parser'
  | 'vfs-archive'
export type PluginAuthorCode = 'official' | 'community' | 'third_party'
export type PluginAvailability = 'coming_soon' | 'draft' | 'approved' | 'delisted'
export type PluginInstallState =
  | 'not_installed'
  | 'downloading'
  | 'installed_inactive'
  | 'active'
  | 'error'

export interface DownloadProgress {
  percentage: number
  speed_bytes_per_sec: number
  is_resumed: boolean
}

export interface PluginModuleItem {
  id: string
  name: string
  version: string
  catalog_version?: number
  category: PluginCategory
  capability_slot?: string
  slot_policy?: string
  backend_type?: string
  author_code: PluginAuthorCode
  author_name?: string | null
  availability: PluginAvailability
  delist_reason?: 'general_deprecation' | 'security_violation' | null
  firecore_cost?: number
  total_bytes: number
  install_state: PluginInstallState
  selected_variant?: string | null
  is_running?: boolean
  is_usable?: boolean
  can_activate?: boolean
  can_install?: boolean
  can_uninstall?: boolean
  hold_reasons?: string[]
  description: string
  hardware_requirement?: {
    level: 'minimal' | 'recommended' | 'heavy' | 'high'
    text: string
  }
  icon?: string
  config_schema?: string | null
  user_config?: string | null
  error_message?: string | null
  is_crashed?: boolean
  validation_status?: 'ready' | 'pending_validation' | 'pending_repair' | 'legacy'
  validation_message?: string
  compat_status?: ModuleRuntimeCompatStatus
  auto_upgrade_state?: ModuleAutoUpgradeState
  compat_user_error_code?: OfflineImportUserErrorCode
  compatState?: 'current' | 'compatible_outdated'
  outdatedResources?: OfflineImportOutdatedResource[]
  deferredApply?: boolean
  download_progress?: DownloadProgress
  contributes?: {
    settings?: import('@firefly/types').PluginSettingsContribution
  }
  resources?: Array<{
    resource_id: string
    asset_name: string
    expected_bytes: number
    expected_sha256?: string
  }>
}

export interface ModularResourceProgressPayload {
  moduleId: string
  resourceId: string
  downloadedBytes: number
  expectedBytes: number
  percentage: number
  speedBytesPerSec: number
  isResumed: boolean
  state: 'downloading' | 'verifying' | 'extracting' | 'completed' | 'failed'
  errorMessage?: string
}

export interface EnvironmentVisibility {
  isDev: boolean
  isEnterpriseOffline: boolean
  developerModeEnabled: boolean
  allowDeveloperMode: boolean
  allowLocalPluginImport: boolean
  allowOfflineImport: boolean
  allowOfflineExport: boolean
}

export interface EnvironmentVisibilityEnvelope {
  epoch: string
  revision: number
  visibility: Readonly<EnvironmentVisibility>
}

/**
 * 离线包与插件中心错误码白名单大白话字典（恪守 RULE 2.16 大白话禁术语铁律）
 * 以函数动态返回，确保 t() 在调用时取当前语言，切换语言后不会残留旧译文
 */
export function getPluginErrorMessages(): Record<string, string> {
  return {
    SIGNATURE_INVALID: t('插件签名校验未通过，安装包可能已被损坏或非法篡改，已安全终止。'),
    ASSET_HASH_MISMATCH: t('插件核心模型或资源文件校验不一致，文件可能已损坏，请重新下载或获取。'),
    MODULE_ACTIVE_CONFLICT: t('该插件当前正在运行中，请先切换至其他同类型插件或将其卸载后再试。'),
    VERSION_CONFLICT: t('检测到已安装同等或更高版本的插件，无需重复安装。'),
    RESOURCE_CONFLICT: t('插件所需资源与现有组件存在版本冲突，无法直接覆盖。'),
    QUOTA_EXCEEDED: t('电脑磁盘剩余存储空间不足，无法解压或安装该插件，请清理磁盘空间后重试。'),
    ZIP_ENTRY_REJECTED: t('离线安装包内包含非法路径或被禁止的文件，系统已安全拦截。'),
    JOB_SUPERSEDED: t('已有更高优先级的离线包任务正在进行，当前操作已取消。'),
    RESOURCE_DIR_INVALID: t('插件资源目录命名格式不合规，安装已取消。'),
    MANIFEST_INVALID: t('插件描述配置文件格式有误或缺失必要信息，无法读取。'),
    MANIFEST_MISSING: t('离线安装包中缺少必要的插件信息描述文件。'),
    BUNDLE_EMPTY: t('离线总包中未包含任何可用的插件内容。'),
    EXPORT_BUSY: t('当前有其他离线任务正在运行，请稍候再试。'),
    EMPTY_SOURCE: t('当前没有满足官方安全验证的已安装插件可供导出，请先导入或安装官方插件。'),
    SOURCE_RESOURCE_CORRUPTED: t(
      '检测到部分插件资源文件不完整或已损坏，无法打包导出，请修复后再试。'
    ),
    IO_FAILURE: t('写入导出文件失败，请检查目标磁盘空间及写入权限后重试。'),
    CANCELLED: t('已取消本次离线包操作。'),
    BUSY: t('系统正在执行其他校验或导出任务，请稍候再试。'),
    IMPORT_BUSY: t('当前有离线包正在解压或安装中，请稍候再试。'),
    VERIFICATION_CRASH_LIMIT: t('离线包安全校验连续异常，为保障系统安全已停止处理该文件。'),
    NETWORK_ERROR: t('网络连接超时或中断，请检查网络后重试。'),
    PERMISSION_DENIED: t('系统权限不足，无法写入插件目录，请以管理员身份运行或检查目录权限。'),
    UNSUPPORTED_ARCH: t('当前电脑硬件或系统架构不受该插件支持。'),
    CHECKSUM_FAILED: t('文件完整性校验失败，请重新获取安装包。'),
    DOWNLOAD_FAILED: t('组件资源下载失败，请检查网络连接后重试。'),
    MODULE_NOT_FOUND: t('未找到对应的插件信息，可能已被移除。'),
    MODULE_ROLLBACK: t('插件激活校验未通过，已自动为您恢复至原运行状态。'),
    MODEL_CORRUPT: t('检测到插件模型文件不完整或损坏，请重新下载修复。'),
    MODEL_MISSING: t('插件核心模型文件缺失，请重新下载或修复该插件后重试'),
    MODEL_LOAD_FAILED: t('本地智能引擎加载模型失败，请点击重试或重启软件后再试'),
    FAST_READY_TIMEOUT: t('插件快速检测超时，后台正在校验中。'),
    SLOT_REQUIRED_EMPTY: t('当前分类必须保留一个启用的插件，无法直接停用。'),
    CANNOT_DEACTIVATE_REQUIRED_SLOT: t('基础 AI 引擎为系统核心底座，必须保持激活，无法直接停用。'),
    CANNOT_UNINSTALL_LAST_REQUIRED_SLOT: t(
      '必须先安装并启用另一款可替换的基础 AI 引擎，才能卸载当前使用的引擎。'
    ),
    AEAD_DECRYPT_FAILED: t('插件文件可能被篡改或密钥版本不匹配，请从官方源下载'),
    DECRYPT_FAILED: t('插件文件可能被篡改或密钥版本不匹配，请从官方源下载'),
    HTTP_503: t('插件文件可能被篡改或密钥版本不匹配，请从官方源下载'),
    INVALID_USER_CONFIG: t('配置格式不正确，请检查输入内容后重试。'),
    UNKNOWN_ERROR: t('插件操作发生未知异常，请稍后重试。'),
    // 目录管理与镜像下载大白话提示 (RULE 2.16 & Spec §7.4)
    EMPTY_PATH: t('请先选择一个有效的文件夹路径'),
    PATH_NOT_ASCII: t('文件夹路径不能包含中文，请选择纯英文路径'),
    PATH_HAS_WHITESPACE: t('文件夹路径中不能有空格，请去掉空格后重试'),
    PATH_ILLEGAL_CHAR: t('文件夹名称包含不支持的特殊字符或以句点结尾，请更换文件夹'),
    PATH_RESERVED_DEVICE_NAME: t('文件夹名称不能使用系统保留字（如 CON、PRN 等）'),
    PATH_TOO_LONG: t('文件夹层级太深，请选择路径更短的文件夹'),
    PATH_NOT_WRITABLE: t('该文件夹没有写入权限，请更换其他磁盘位置'),
    PATH_NOT_A_DIRECTORY: t('所选位置是一个文件，请选择一个文件夹'),
    PATH_NOT_ABSOLUTE: t('请选择完整的磁盘绝对路径'),
    UNC_PATH_FORBIDDEN: t('不支持局域网共享路径，请选择本地磁盘文件夹'),
    SAME_AS_CURRENT: t('所选文件夹与当前正在使用的插件目录相同，无需迁移'),
    NESTED_PATH_FORBIDDEN: t('不能选择当前插件目录的子文件夹或上级文件夹，请重新选择其他位置'),
    INSUFFICIENT_SPACE: t('目标磁盘可用空间不足，请清理磁盘后重试'),
    SYSTEM_DIR_FORBIDDEN: t('不能选择系统核心文件夹或磁盘根目录，请选择普通自定义文件夹'),
    ILLEGAL_PATH_FORMAT: t('文件夹路径格式不正确，请重新选择有效的本地文件夹'),
    PATH_TRAVERSAL_DETECTED: t('文件夹路径不合法，请重新选择本地磁盘上的普通文件夹'),
    DIR_CHANGE_GATE_ACTIVE: t('插件目录变更需重启软件生效，暂无法进行其他操作'),
    DISK_FULL_DURING_MIGRATION: t('迁移过程中磁盘空间耗尽，已自动取消并安全还原'),
    MIGRATION_CANCELLED: t('已取消插件目录迁移，保持原目录不变'),
    MIGRATION_NOT_CANCELLABLE: t('目录迁移已进入最后提交阶段，无法取消，请稍候'),
    HASH_MISMATCH: t('文件复制过程中发现损坏，已自动安全回滚'),
    SYMLINK_REJECTED: t('不支持包含快捷方式或符号链接的目录'),
    TARGET_MODULE_LOCKED: t('目标文件夹中的旧模型文件正被其他程序占用，无法覆盖'),
    NETWORK_TIMEOUT: t('网络连接缓慢或超时，正在自动切换备用网络重试'),
    // 离线插件导入门禁 6 态动作导向错误码（v1.9 §3.1，零黑话零诱导换底座）
    UPDATE_DESKTOP_REQUIRED: t('当前软件版本过旧，无法使用此插件包，请先更新软件后重试。'),
    REDOWNLOAD_PACKAGE_REQUIRED: t(
      '该离线插件包版本已不再兼容当前软件，请重新下载最新版离线插件包后再导入。'
    ),
    PACKAGE_CORRUPT_OR_TAMPERED: t(
      '离线插件包校验未通过，文件可能损坏或非官方签发，请重新获取官方安装包。'
    ),
    VERSION_CONFLICT_OR_ACTIVE: t(
      '该功能组件当前正在运行或存在版本冲突，请稍后重试或重启软件后再导入。'
    ),
    DOWNGRADE_REJECTED: t('当前已安装更高版本的功能组件，无法直接降级导入旧版本安装包。'),
    LOCAL_RUNTIME_UNAVAILABLE: t('本地校验服务暂时不可用，请稍后重试；如多次失败请尝试重启软件。'),
    MODULE_UPGRADE_REQUIRED: t('当前组件版本与软件不兼容，请先更新组件后再启用。')
  }
}

/**
 * 从任意抛出的错误值中安全提取「人类可读」消息，绝不把对象原样 String() 化。
 *
 * 背景 bug：直接 String(errorObject) 会得到 "[object Object]"。
 * 该辅助函数保证返回值总是字符串：
 * - 字符串错误 → 原样返回
 * - Error 实例 → 取 .message
 * - 普通对象 → 依次取 message / errorMessage / msg / description 等人类可读字段
 * - 兜底 → 空字符串（由调用方降级为 UNKNOWN_ERROR 大白话，绝不返回 JSON / [object Object]）
 */
export function extractRawMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (!error || typeof error !== 'object') return error == null ? '' : String(error)

  const obj = error as Record<string, unknown>
  // 只取「人类可读」字段；code/errorCode 已在上游统一码表里处理，
  // 这里若再兜底会把 "EBUSY" 这类码当成文案直出给用户。
  const candidates = [obj.message, obj.errorMessage, obj.msg, obj.description]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c
  }
  // Error 实例可能有非自身可枚举的 message，单独兜底
  if (error instanceof Error && error.message) return error.message
  // 最后手段：结构化信息仅用于开发排障，不直接展示给用户，
  // 返回空串让调用方降级为 UNKNOWN_ERROR 大白话（避免 JSON / [object Object] 直出）。
  return ''
}

/** 高精 AEAD 解密失败标识（第一优先级早退，防止 HTTP_503 抢跑吞掉解密错误） */
const AEAD_DECRYPT_PATTERNS: readonly RegExp[] = [
  /aead_decrypt_failed/i,
  /aeaddecryptfailed/i,
  /decrypt_failed/i,
  /解密失败/,
  /密钥版本不匹配/
]

function isAeadDecryptIndicator(value: string): boolean {
  if (!value) return false
  return AEAD_DECRYPT_PATTERNS.some(pattern => pattern.test(value))
}

/** 第三优先级：底层 ORT/EP 推理与自检特征整句拦截模式 */
const ORT_EP_INTERCEPT_PATTERNS: readonly RegExp[] = [
  /coremlexecutionprovider/i,
  /executionprovider/i,
  /coreml_execution_provider/i,
  /onnxruntime/i,
  /non-zero status code/i,
  /status message:/i,
  /internal_inference_error/i,
  /hardware_ep_runtime_failed/i,
  /dml_runtime_failed/i, // 兼容双读旧码，V4.2.0 起删除（ADR-0091 / BACKLOG #286）
  /\b(?:ort|dml|coreml)[_-][a-z0-9_-]+\b/i,
  /modelunavailable\s*[:(]/i
]

/** 第三优先级：HTTP/传输层/IPC 特征整句拦截模式 */
const HTTP_TRANSPORT_IPC_PATTERNS: readonly RegExp[] = [
  /\bhttp(?:\/[\d.]+)?[\s_/-]*[1-5]\d{2}\b/i,
  /request failed with status|status code [1-5]\d{2}/i,
  /\b(?:internal server error|bad request|service unavailable)\b/i,
  /und_err_/i,
  /other side closed/i,
  /fetch failed/i,
  /\bE(?:CONN\w+|PIPE|TIMEDOUT)\b/i,
  /socket hang up/i,
  /\bAbortError\b/i,
  /Error invoking remote method/i
]

/** 末级纵深防御：字母边界全词匹配纯底层技术/引擎词（不误伤 IMPORT/EXPORT/REPORT/PORT 及业务 JSON/token 文案） */
const FALLBACK_JARGON_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z])(?:ORT|DML|COREML)[_-][A-Z0-9_-]+(?![A-Za-z0-9])/i,
  /(?<![A-Za-z])(?:ONNX|Checksum|CRC32|SHA-?256|Ed25519|JSON\s{0,4}Schema|user_config|CoreML|DirectML|CUDA|ORT)(?![A-Za-z0-9])/i,
  /(?<![A-Za-z])HTTP(?:\/\d(?:\.\d)?)?[\s_/-]?[1-5]\d{2}(?![A-Za-z0-9])/i
]

/**
 * 将底层错误对象或消息转换为零黑话的大白话排障提示
 */
export function formatPluginErrorMessage(error: unknown): string {
  const messages = getPluginErrorMessages()
  if (!error) return messages.UNKNOWN_ERROR

  const errObj =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null
  const codeField = typeof errObj?.code === 'string' ? errObj.code.trim() : ''
  const errorCodeField = typeof errObj?.errorCode === 'string' ? errObj.errorCode.trim() : ''

  const rawInputMessage = extractRawMessage(error).trim()
  const rawMessage = rawInputMessage
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
    .trim()

  // 第一优先级（高精 AEAD 解密早退，独立于 messages 查表）：
  // 分别检查 code、errorCode 与 rawMessage，防止 HTTP_503 抢跑误吞 AEAD_DECRYPT_FAILED
  if (
    isAeadDecryptIndicator(codeField) ||
    isAeadDecryptIndicator(errorCodeField) ||
    isAeadDecryptIndicator(rawMessage)
  ) {
    return messages.AEAD_DECRYPT_FAILED
  }

  // 第二优先级（结构化错误码查表与 ModelUnavailable 差异化引导）：
  // ① 依次按 errObj.code 与 errObj.errorCode 查表（严禁用 ?? 丢弃第二个字段）
  const normalizedCode = codeField.toUpperCase()
  if (normalizedCode && messages[normalizedCode]) {
    return messages[normalizedCode]
  }
  const normalizedErrorCode = errorCodeField.toUpperCase()
  if (normalizedErrorCode && messages[normalizedErrorCode]) {
    return messages[normalizedErrorCode]
  }

  // ② 提取 ModelUnavailable (<atomic_code>) 括号内原子码实现 model_missing / model_load_failed 差异化引导
  const modelUnavailableMatch = rawMessage.match(/ModelUnavailable\s*\(([a-z0-9_]+)\)/i)
  if (modelUnavailableMatch) {
    const innerCode = modelUnavailableMatch[1].toUpperCase()
    if (messages[innerCode]) {
      return messages[innerCode]
    }
  }

  // ③ 全词边界匹配已知错误码（防止 EBUSY 误撞 BUSY 子串）
  const tokenMatches = rawMessage.match(/\b[A-Z][A-Z0-9_]{2,}\b/g)
  if (tokenMatches) {
    for (const token of tokenMatches) {
      if (token === 'EBUSY') {
        return t('文件正在被其他程序占用，请关闭相关应用后重试。')
      }
      if (messages[token]) {
        return messages[token]
      }
    }
  }

  // 常见系统原生 IO / 网络 / 历史小写 http_503 兼容转换
  if (rawMessage.toLowerCase().includes('http_503')) {
    return messages.HTTP_503
  }
  if (rawMessage.includes('EBUSY') || rawMessage.includes('resource busy')) {
    return t('文件正在被其他程序占用，请关闭相关应用后重试。')
  }
  if (rawMessage.includes('EACCES') || rawMessage.includes('permission denied')) {
    return messages.PERMISSION_DENIED
  }
  if (rawMessage.includes('ENOSPC') || rawMessage.includes('no space left')) {
    return messages.QUOTA_EXCEEDED
  }
  if (
    rawMessage.includes('ECONNRESET') ||
    rawMessage.includes('ETIMEDOUT') ||
    rawMessage.includes('fetch failed')
  ) {
    return messages.NETWORK_ERROR
  }

  // 本地检索引擎拉起/重启/校验异常转译为大白话（阻断底层工程术语直出 UI）
  if (
    rawMessage.includes('未找到 firefly-omni') ||
    rawMessage.includes('未找到检索式引擎可执行文件')
  ) {
    return t('基础智能引擎组件缺失，可能被安全软件拦截或安装包不完整，请重新安装软件后重试')
  }
  if (rawMessage.includes('检索式引擎组件版本过旧') || rawMessage.includes('CLI 契约')) {
    return t('基础智能引擎组件版本不匹配，请重新安装最新版软件后重试')
  }
  if (rawMessage.includes('启动探活超时')) {
    return t('基础智能引擎启动超时，请稍等片刻后点击重试，或重启软件再试')
  }
  if (rawMessage.includes('数据库尚未初始化') || rawMessage.includes('DatabaseNotReadyError')) {
    return t('本地存储正在初始化，请稍等片刻后点击重试')
  }
  if (
    rawMessage.includes('单轨挂载清单') ||
    rawMessage.includes('Omni 引擎重启') ||
    rawMessage.includes('firefly-omni') ||
    rawMessage.includes('PreserveFailClosed') ||
    rawMessage.includes('引擎正在停止中')
  ) {
    return t('本地智能引擎暂时没能正常启动，请点击重试或重启软件后再试')
  }

  // 第三优先级（底层推理/自检/HTTP/传输层/IPC 异常整句拦截）
  // 注意：不可直接对 rawInputMessage 无条件匹配 `Error invoking remote method`，
  // 否则会劫持所有经 Electron IPC 抛出的正常中文业务提示；仅在剥离 IPC 前缀后仍残留
  // 该标记、或裸英文底层异常（不含中文）时才拦截。
  const hasIpcWrapperPrefix = /^Error invoking remote method '[^']+':/i.test(rawInputMessage)
  const isUnwrappedNativeIpcError =
    hasIpcWrapperPrefix && (!rawMessage || !/[\u4e00-\u9fff]/.test(rawMessage))
  if (
    ORT_EP_INTERCEPT_PATTERNS.some(pattern => pattern.test(rawMessage)) ||
    HTTP_TRANSPORT_IPC_PATTERNS.some(pattern => pattern.test(rawMessage)) ||
    isUnwrappedNativeIpcError
  ) {
    return t('本地智能引擎自检未通过，请点击重试；如仍失败可返回上一步换一种安装方式或重启软件再试')
  }

  // 末级纵深防御：命中底层技术/引擎词时整句回落为通用大白话引导（不做词级挖空拼接，杜绝残句）
  if (FALLBACK_JARGON_PATTERNS.some(pattern => pattern.test(rawMessage))) {
    return messages.UNKNOWN_ERROR
  }

  if (!rawMessage || /^[\s:：,，.。;；()（）\-_/\\]+$/.test(rawMessage)) {
    return messages.UNKNOWN_ERROR
  }
  return rawMessage
}

export interface IModularResourceBridge {
  list: (filter?: {
    scope?: 'market' | 'installed'
    category?: string
    includeDraft?: boolean
  }) => Promise<PluginModuleItem[]>
  getDevMode?: () => Promise<boolean>
  setDevMode?: (payload: { enabled: boolean }) => Promise<boolean>
  install: (moduleId: string) => Promise<PluginModuleItem>
  enqueueBackgroundInstalls?: (moduleIds: string[]) => Promise<string[]>
  uninstall: (moduleId: string) => Promise<PluginModuleItem>
  updateState: (
    moduleId: string,
    patch: {
      active?: boolean
      userConfig?: Record<string, unknown> | string | null
      selectedVariant?: string
      userConsent?: boolean
    }
  ) => Promise<PluginModuleItem>
  abortAll?: () => Promise<boolean>
  reconcile?: () => Promise<unknown>
  smokeTest?: (payload: {
    profile: 'classic_light' | 'gemma_unified'
    model_paths?: Record<string, string>
    test_tokens?: string[]
  }) => Promise<{ success: boolean; latency_ms?: number; error?: string; errorCode?: string }>
  getPendingTombstones?: () => Promise<
    Array<{ path: string; registeredAt: string; reason?: string }>
  >
  hasPendingTombstones?: () => Promise<boolean>
  restartApp?: () => Promise<boolean>
  exportOfflinePackage?: (payload: {
    moduleId: string
    targetFilePath?: string
  }) => Promise<string | null>
  importOfflinePackage?: (payload?: {
    archivePath?: string
    preferredEngineId?: string
    autoActivateModuleIds?: string[]
  }) => Promise<PluginModuleItem | null>
  exportOfflineBundle?: () => Promise<string | null>
  getEnvironmentVisibility?: () => Promise<EnvironmentVisibilityEnvelope>
  setDeveloperMode?: (payload: { enabled: boolean }) => Promise<EnvironmentVisibilityEnvelope>
  onEnvironmentVisibilityChanged?: (
    callback: (envelope: EnvironmentVisibilityEnvelope) => void
  ) => () => void
  pickAndImportLocalPlugin?: () => Promise<{
    canceled: boolean
    module?: PluginModuleItem
    error?: string
  }>
  pickDirectory?: () => Promise<string | null>
  getPluginDirInfo?: () => Promise<any>
  validatePluginDir?: (targetPath: string) => Promise<any>
  changePluginDir?: (targetPath: string) => Promise<any>
  /** 首次运行引导期专用：无资产可迁移时直接设定安装目录，不进入重启写冻结 */
  applyInitialPluginDir?: (targetPath: string) => Promise<{
    success: boolean
    appliedPath?: string
    errorCode?: string
  }>
  cancelDirMigration?: () => Promise<any>
  cleanupOldDir?: () => Promise<any>
  dismissOldDirCleanup?: () => Promise<any>
  isOldDirCleanupDismissed?: () => Promise<any>
  onDirMigrationProgress?: (callback: (payload: any) => void) => () => void
  onProgress?: (callback: (event: ModularResourceProgressPayload) => void) => () => void
  onOfflineImportProgress?: (
    callback: (event: {
      stage: 'verifying' | 'extracting' | 'committing' | 'completed'
      fileName: string
      percentage: number
    }) => void
  ) => () => void
  onCrash?: (callback: (event: any) => void) => () => void
}

export type PluginCenterFocusSlot =
  | import('@firefly/types').ExternalApiPluginSlot
  | 'av_enhance'
  | 'general'

export interface PluginCenterState {
  isOverlayOpen: boolean
  configuringModuleId: string | null
  searchKeyword: string
  selectedCategory: string
  modules: PluginModuleItem[]
  isLoading: boolean
  isDeveloperMode: boolean
  scope: 'market' | 'installed'
  environmentVisibility: EnvironmentVisibilityEnvelope | null
  isExportingBundle: boolean
  isImportingBundle: boolean
  isTogglingSlot: boolean
  focusSlot: PluginCenterFocusSlot | null

  // 弹层开关动作
  setOverlayOpen: (open: boolean) => void | Promise<void>
  openOverlay: (options?: { focusSlot?: PluginCenterFocusSlot }) => void | Promise<void>
  clearFocusSlot: () => void
  closeOverlay: () => void
  toggleOverlay: () => void | Promise<void>

  // 筛选与搜索
  setSearchKeyword: (keyword: string) => void
  setSelectedCategory: (category: string) => void
  setDeveloperMode: (enabled: boolean) => Promise<void>
  setScope: (scope: 'market' | 'installed') => void

  // 环境可见性与时钟防护
  applyVisibilityEnvelope: (envelope: EnvironmentVisibilityEnvelope) => boolean
  loadEnvironmentVisibility: () => Promise<EnvironmentVisibilityEnvelope | null>
  subscribeEnvironmentVisibility: () => () => void

  // 插件管理与 IPC 持久化读写
  loadModules: () => Promise<PluginModuleItem[]>
  setConfiguringModuleId: (id: string | null) => void
  installPlugin: (id: string) => Promise<void>
  uninstallPlugin: (id: string) => Promise<void>
  togglePluginActive: (id: string, active: boolean) => Promise<void>
  updateUserConfig: (id: string, userConfig: string | null) => Promise<void>
  updateDownloadProgress: (id: string, progress: DownloadProgress) => void
  subscribeProgress: () => () => void
  hasPendingTombstones: boolean
  pendingTombstones: Array<{ path: string; registeredAt: string; reason?: string }>
  checkPendingTombstones: () => Promise<void>
  restartApp: () => Promise<void>
  markPluginCrashed: (pluginId: string) => void
  restartPlugin: (pluginId: string) => Promise<boolean>
  exportOfflinePackage: (moduleId: string) => Promise<string | null>
  exportOfflineBundle: () => Promise<string | null>
  importOfflinePackage: (archivePath?: string) => Promise<PluginModuleItem | null>
  pickAndImportLocalPlugin: () => Promise<boolean>
  resetForTest: () => void

  // 目录管理与安全迁移状态 (Issue 02 - 06)
  dirInfo: any | null
  dirPhase: 'STABLE' | 'MIGRATING' | 'PENDING_RESTART'
  isOldDirCleanupDismissed: boolean
  dirMigrationProgress: any | null
  pickDirectory: () => Promise<string | null>
  loadDirInfo: () => Promise<any | null>
  validatePluginDir: (targetPath: string) => Promise<any>
  changePluginDir: (targetPath: string) => Promise<any>
  cancelDirMigration: () => Promise<any>
  cleanupOldDir: () => Promise<any>
  dismissOldDirCleanup: () => Promise<void>
  subscribeDirMigrationProgress: () => () => void
}

/**
 * 从 @firefly/shared 唯一事实源组装前端初始化种子体积与资源清单，彻底防止与后端脱节及退役资源残留
 */
export function buildSeedCatalogFields(moduleId: string): {
  total_bytes: number
  resources: Array<{ resource_id: string; asset_name: string; expected_bytes: number }>
} {
  const modMeta = BUILTIN_MODULE_CATALOG_META[moduleId]
  if (!modMeta) return { total_bytes: 0, resources: [] }
  return {
    total_bytes: modMeta.totalBytes,
    resources: modMeta.resourceIds.map((rid: BuiltinSharedResourceId) => {
      const resMeta = BUILTIN_PLUGIN_CATALOG_META[rid]
      return {
        resource_id: rid,
        asset_name: resMeta.assetName,
        expected_bytes: resMeta.expectedBytes
      }
    })
  }
}

/**
 * 预置插件目录种子：以函数动态返回，展示文案在调用时按当前语言翻译
 */
export function getInitialPlugins(): PluginModuleItem[] {
  return [
    {
      id: 'engine_classic_light',
      name: t('标准极速语义搜索'),
      version: '1.0.0',
      category: 'ai-engine',
      capability_slot: 'base_embedding',
      slot_policy: 'exclusive_required',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      ...buildSeedCatalogFields('engine_classic_light'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'workspace',
          tabTitle: t('基础 AI 引擎'),
          componentId: 'basic_ai_engine',
          priority: 10
        }
      },
      description: t(
        '【通过意思找文件与图片】根据你描述的大致意思快速搜索照片和文档。占用极少内存，即使老电脑和低配轻薄本也能流畅运行。不支持音视频'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求极低 · 老电脑与轻薄本首选')
      },
      icon: 'Feather'
    },
    {
      id: 'engine_gemma_unified',
      name: t('高精度全能语义搜索'),
      version: '1.0.0',
      category: 'ai-engine',
      capability_slot: 'base_embedding',
      slot_policy: 'exclusive_required',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      ...buildSeedCatalogFields('engine_gemma_unified'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'workspace',
          tabTitle: t('基础 AI 引擎'),
          componentId: 'basic_ai_engine',
          priority: 10
        }
      },
      description: t(
        '【更聪明的全能搜索大脑】对复杂句子和图片、音视频的理解更深入精准，找东西更懂你的心思。推荐 8GB 或以上内存电脑使用。'
      ),
      hardware_requirement: {
        level: 'recommended',
        text: t('推荐配置 · 电脑内存 8GB 或以上')
      },
      icon: 'Layers'
    },
    {
      id: 'pocket-cpu-int8-onnx',
      name: t('轻量CPU引擎'),
      version: '1.0.0',
      category: 'ai-engine',
      capability_slot: 'ai_engine_cpu',
      slot_policy: 'exclusive_optional',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'draft',
      ...buildSeedCatalogFields('pocket-cpu-int8-onnx'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: t('生成式引擎'),
          componentId: 'ai_engine_config',
          priority: 15
        }
      },
      description: t(
        '【办公轻薄本标配】支持智能文件名深度润色、描述提取与内容深度解析，如果已启用萤核引擎则不需要此插件。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求极低 · 纯CPU运行')
      },
      icon: 'Cpu'
    },
    {
      id: 'perception_nsfw',
      name: t('敏感内容过滤与安全识别'),
      version: '1.2.0',
      category: 'perception',
      capability_slot: 'perception_nsfw',
      slot_policy: 'exclusive_optional',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      ...buildSeedCatalogFields('perception_nsfw'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'workspace',
          tabTitle: t('文件内容萃取'),
          componentId: 'content_extraction',
          priority: 20
        }
      },
      description: t(
        '【私密与敏感图文标记】自动识别私密敏感图片与包含露骨敏感描述的文档/AIGC文本并打上标记，防止投屏查看时尴尬。所有电脑均可极速运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求极低 · 极速处理')
      },
      icon: 'ShieldAlert'
    },
    {
      id: 'asr_sensevoice_onnx',
      name: t('语音识别与字幕提取'),
      version: '1.0.0',
      category: 'perception',
      capability_slot: 'voice_asr',
      slot_policy: 'exclusive_optional',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      ...buildSeedCatalogFields('asr_sensevoice_onnx'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'workspace',
          tabTitle: t('文件内容萃取'),
          componentId: 'content_extraction',
          priority: 25
        }
      },
      description: t(
        '【录音与视频自动转文字】听懂视频和录音里的说话内容并提取原文字幕，可以直接搜索“某句话是谁说的”（原语字幕和双语字幕必须）。轻量高效，普通电脑即可流畅运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅运行')
      },
      icon: 'Mic'
    },
    {
      id: 'tts_moss_onnx',
      name: t('个性化声音克隆与朗读'),
      version: '1.0.0',
      category: 'media',
      capability_slot: 'voice_tts',
      slot_policy: 'exclusive_optional',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      // moss-tts 插件暂以 draft 状态发布：插件中心（scope=market，非开发者模式）不展示
      availability: 'draft',
      ...buildSeedCatalogFields('tts_moss_onnx'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: t('个性化声音克隆'),
          componentId: 'tts',
          priority: 30
        }
      },
      description: t(
        '【支持克隆专属声音】内置声音提取器，上传一段录音即可克隆专属声音朗读文章。支持 50+ 精选音色与自定义克隆。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅发音')
      },
      icon: 'Volume2'
    },
    {
      id: 'tts_m5_onnx',
      name: t('极速语音合成与朗读'),
      version: '1.0.0',
      category: 'media',
      capability_slot: 'voice_tts',
      slot_policy: 'exclusive_optional',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      ...buildSeedCatalogFields('tts_m5_onnx'),
      install_state: 'not_installed',
      contributes: {
        settings: {
          scope: 'global',
          tabTitle: t('极速语音朗读'),
          componentId: 'tts',
          priority: 30
        }
      },
      description: t(
        '【极速省电朗读】按下播放毫秒级即刻发声，内置 50+ 丰富高品质声线，长篇文档朗读流畅不卡顿。普通轻薄本流畅运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求极低 · 普通轻薄本流畅发音')
      },
      icon: 'Zap'
    },
    {
      id: 'diffusion_studio',
      name: t('本地生图 Studio'),
      version: '0.1.0',
      category: 'ai-engine',
      capability_slot: 'advanced_ai_engine',
      slot_policy: 'exclusive_optional',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      total_bytes: 3824100000,
      install_state: 'not_installed',
      description: t(
        '【电脑本地自己画图】输入一句话即可在本地画出精美图片，不花一分钱。需要较好的独立显卡。'
      ),
      hardware_requirement: {
        level: 'high',
        text: t('较高配置 · 需要独立显卡')
      },
      icon: 'Sparkles'
    },
    {
      id: 'archive_vfs_parser',
      name: t('压缩包透视与深度解析器'),
      version: '1.0.0',
      category: 'parser',
      capability_slot: 'parser',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【不用解压直接搜压缩包】不用解压 zip/rar 就能直接查看和搜索里面的文件内容，无额外电脑负担。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求极低 · 无额外负担')
      },
      icon: 'Archive'
    },
    {
      id: 'pack-pro-design',
      name: t('专业设计资产扩展包'),
      version: '1.0.0',
      category: 'parser',
      capability_slot: 'parser',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【不用装专业软件也能搜和看设计稿】看懂平面设计稿、相机原图、工程图纸、3D 模型与动效素材，按内容和文字秒搜，普通电脑可流畅运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('普通电脑流畅运行 · 按需下载')
      },
      icon: 'Palette'
    },
    {
      id: 'face_recognition_tool',
      name: t('人脸识别与相册人物聚类'),
      version: '0.1.0',
      category: 'perception',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【自动认出照片里是谁】自动识别照片中的人脸，把同一个人的照片归到一起，按人物快速翻找相册。普通电脑即可运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅运行')
      },
      icon: 'ScanFace'
    },
    {
      id: 'object_detection_pro',
      name: t('专业物体检测'),
      version: '0.1.0',
      category: 'perception',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【照片里有什么一眼标出】自动框出并识别照片里的常见物体（人、车、动物、物品等），可按物体内容搜图。普通电脑即可运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅运行')
      },
      icon: 'ScanSearch'
    },
    {
      id: 'password_vault_cracker',
      name: t('密码管家与本地加密破解'),
      version: '0.1.0',
      category: 'tool',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【两条路帮你打开加密文件】① 有密码：统一记住你的压缩包/Office 密码，下次解压不用再手动输入；② 忘了密码：用专业高效的破解技术，在你的电脑本地自动找回，全程不上云，文件不外泄。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑即可运行')
      },
      icon: 'KeyRound'
    },
    {
      id: 'wemm-stage2-omni-0.9b',
      name: t('音画深度检索增强'),
      version: '1.0.0',
      category: 'media_enhance',
      capability_slot: 'av_embed',
      slot_policy: 'exclusive_optional',
      backend_type: 'ai_engine',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      delist_reason: null,
      total_bytes: 1_625_513_024,
      install_state: 'not_installed',
      description: t(
        '【看懂画面又听懂声音的精准检索】深度理解视频画面与背景声音，支持按画面细节、音效与对话精准搜到具体片段。推荐搭配独立显卡使用。'
      ),
      hardware_requirement: {
        level: 'high',
        text: t('推荐独立显卡（6GB 及以上显存）')
      },
      icon: 'Sparkles',
      contributes: {
        settings: {
          scope: 'workspace',
          componentId: 'pending_backfill',
          tabTitle: t('影音深度增强')
        }
      }
    },
    {
      id: 'wemm-stage3-video-2b',
      name: t('长视频深度理解与分段摘要'),
      version: '1.0.0',
      category: 'media_enhance',
      capability_slot: 'av_video',
      slot_policy: 'exclusive_optional',
      backend_type: 'ai_engine',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      delist_reason: null,
      total_bytes: 5_322_645_088,
      install_state: 'not_installed',
      description: t(
        '【自动拆解长视频重点与精彩章节】深度理解完整视频剧情与关键场景，生成精细分段摘要与精准标签。需 8GB 及以上独立显卡（推荐 12GB+）。'
      ),
      hardware_requirement: {
        level: 'high',
        text: t('独立显卡（8GB 及以上显存，推荐 12GB+）')
      },
      icon: 'Layers',
      contributes: {
        settings: {
          scope: 'workspace',
          componentId: 'pending_backfill',
          tabTitle: t('影音深度增强')
        }
      }
    },
    {
      id: 'image_video_enhance',
      name: t('图片视频高清化'),
      version: '0.1.0',
      category: 'media_enhance',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【低清照片视频一键变清晰】对低分辨率的图片和视频进行智能高清化，老照片、手机截屏、模糊视频放大后依然看得清。普通电脑即可运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅运行')
      },
      icon: 'Wand2'
    },
    {
      id: 'image_video_deobfuscate',
      name: t('图片视频去打码'),
      version: '0.1.0',
      category: 'media_enhance',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【识别并还原打码区域】自动找出图片、视频中被局部打码的位置，用智能修复技术尝试还原原内容。建议有独立显卡的电脑开启。'
      ),
      hardware_requirement: {
        level: 'high',
        text: t('较高配置 · 需要独立显卡')
      },
      icon: 'Eraser'
    },
    {
      id: 'image_video_dewatermark',
      name: t('图片视频去水印'),
      version: '0.1.0',
      category: 'media_enhance',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【识别并干净去除局部水印】自动找出图片、视频中的水印位置并干净抹除，画面自然不留痕。普通电脑即可运行。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('配置要求低 · 普通电脑流畅运行')
      },
      icon: 'Stamp'
    },
    {
      id: 'video_ai_bilingual_subtitle',
      name: t('通用离线翻译'),
      version: '1.0.0',
      category: 'ai-engine',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      backend_type: 'ai_engine',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      delist_reason: null,
      total_bytes: 1_358_125_916,
      install_state: 'not_installed',
      description: t(
        '【视频双语字幕与文档多语言翻译】内置本地离线翻译模型，支持外语视频边播边看双语字幕以及文档多语言翻译。推荐 16GB 内存及核显或独立显卡以获得实时双语体验；普通电脑也可后台离线翻译。'
      ),
      hardware_requirement: {
        level: 'recommended',
        text: t('推荐 16GB 内存 · 核显/独显可实时翻译')
      },
      icon: 'Languages'
    },
    {
      id: 'file_ai_cover',
      name: t('文件AI封面图'),
      version: '0.1.0',
      category: 'ai-engine',
      capability_slot: 'advanced_ai_engine',
      slot_policy: 'exclusive_optional',
      author_code: 'official',
      author_name: null,
      availability: 'coming_soon',
      delist_reason: null,
      total_bytes: 0,
      install_state: 'not_installed',
      description: t(
        '【无封面文档自动配图】为没有封面的文本类文件智能生成好看的AI封面图，浏览整理时一眼认出文件内容。建议有独立显卡的电脑开启。'
      ),
      hardware_requirement: {
        level: 'high',
        text: t('较高配置 · 需要独立显卡')
      },
      icon: 'FileImage'
    },
    {
      id: 'decision_model_cpu_onnx',
      name: t('本地决策模型（CPU ONNX）'),
      version: '1.0.0',
      category: 'ai-engine',
      capability_slot: 'tool',
      slot_policy: 'multi_active',
      backend_type: 'omni_onnx',
      author_code: 'official',
      author_name: null,
      availability: 'approved',
      delist_reason: null,
      ...buildSeedCatalogFields('decision_model_cpu_onnx'),
      install_state: 'not_installed',
      description: t(
        '【低置信度标签复核与智能归类】纯 CPU 本地运行，零额外显存占用；未安装或关闭时自动回退至确定性规则基线。'
      ),
      hardware_requirement: {
        level: 'minimal',
        text: t('纯 CPU 运行 · 支持 AVX2 / VNNI / Apple Silicon')
      },
      icon: 'Scale'
    }
  ]
}

export let injectedModularResourceBridge: IModularResourceBridge | null = null

/**
 * 供集成测试或预加载桥显式注入自定义 ModularResource IPC 桥
 */
export function setModularResourceBridgeForTest(bridge: IModularResourceBridge | null): void {
  injectedModularResourceBridge = bridge
}

export function getModularResourceBridge(): IModularResourceBridge | null {
  if (injectedModularResourceBridge) {
    return injectedModularResourceBridge
  }
  if (typeof window !== 'undefined') {
    if ((window as any).electronAPI?.modularResource) {
      return (window as any).electronAPI.modularResource as IModularResourceBridge
    }
    if ((window as any).modularResource) {
      return (window as any).modularResource as IModularResourceBridge
    }
  }
  return null
}

/**
 * 按当前渲染层语言实时解析插件展示文案：
 * - 官方内置插件优先使用 getInitialPlugins() 的构建期静态 t('...') 文案（支持热切语言，不被后端种子/旧库中文覆盖）；
 * - 非内置第三方插件直接回退展示其自身字段。
 */
export function resolveLocalizedPluginDisplay(
  module: Pick<PluginModuleItem, 'id' | 'name' | 'description' | 'hardware_requirement'>
): {
  name: string
  description: string
  hardware_requirement?: PluginModuleItem['hardware_requirement']
} {
  const seed = getInitialPlugins().find(s => s.id === module.id)
  if (seed) {
    return {
      name: seed.name,
      description: seed.description,
      hardware_requirement: seed.hardware_requirement ?? module.hardware_requirement
    }
  }
  return {
    name: module.name || module.id,
    description: module.description || '',
    hardware_requirement: module.hardware_requirement
  }
}

export function normalizeRemoteModuleItem(raw: any): PluginModuleItem {
  const seed = getInitialPlugins().find(s => s.id === raw.id)
  const mergedContributes =
    raw.contributes && seed?.contributes?.settings?.tabTitle
      ? {
          ...raw.contributes,
          settings: raw.contributes.settings
            ? {
                ...raw.contributes.settings,
                tabTitle: seed.contributes.settings.tabTitle
              }
            : raw.contributes.settings
        }
      : (raw.contributes ?? seed?.contributes)
  return {
    id: raw.id,
    name: seed?.name || raw.name || raw.id,
    version: raw.version || seed?.version || '1.0.0',
    catalog_version: raw.catalog_version ?? 1,
    category: raw.category === 'vfs-archive' ? 'parser' : raw.category || seed?.category || 'tool',
    capability_slot: normalizeCapabilitySlot(raw.capability_slot ?? seed?.capability_slot),
    slot_policy: raw.slot_policy ?? seed?.slot_policy,
    backend_type: raw.backend_type ?? seed?.backend_type,
    author_code: raw.author_code || seed?.author_code || 'official',
    author_name: raw.author_name !== undefined ? raw.author_name : (seed?.author_name ?? null),
    availability: raw.availability || seed?.availability || 'approved',
    firecore_cost: raw.firecore_cost ?? 0,
    total_bytes: raw.total_bytes ?? seed?.total_bytes ?? 0,
    install_state: raw.install_state || 'not_installed',
    selected_variant: raw.selected_variant ?? null,
    description: seed?.description || raw.description || '',
    hardware_requirement: seed?.hardware_requirement || raw.hardware_requirement,
    icon: raw.icon || seed?.icon,
    config_schema: raw.config_schema ?? null,
    user_config: raw.user_config ?? null,
    error_message: raw.error_message ?? null,
    is_running: raw.is_running,
    is_usable: raw.is_usable,
    can_activate: raw.can_activate,
    can_install: raw.can_install,
    can_uninstall: raw.can_uninstall,
    hold_reasons: raw.hold_reasons,
    validation_status: raw.validation_status,
    validation_message: raw.validation_message,
    // 关键：透传设置贡献（contributes），否则 handleOpenConfig 拿不到 componentId，
    // 生成式 CPU 引擎等插件会误落入 INTERFACE 兜底，跳到「界面与显示偏好」而非目标 tab。
    contributes: mergedContributes,
    ...(raw.download_progress ? { download_progress: raw.download_progress } : {})
  }
}

export async function syncDevModeFromBridge(
  set: (state: Partial<PluginCenterState>) => void
): Promise<boolean> {
  const bridge = getModularResourceBridge()
  if (bridge && typeof bridge.getDevMode === 'function') {
    try {
      const res = await bridge.getDevMode()
      const isDev =
        typeof res === 'boolean'
          ? res
          : Boolean((res as any)?.devModeEffective ?? (res as any)?.enabled)
      set({ isDeveloperMode: isDev })
      return isDev
    } catch {
      // 忽略探活异常
    }
  }
  return false
}
