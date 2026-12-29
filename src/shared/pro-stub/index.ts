/**
 * Firefly AI Folder - Open-Source Stub for Pro Module
 * This fallback module is resolved by Vite/TypeScript when building the open-source community edition.
 */

export const isProVersion = false

export function getProCapabilities(): string[] {
  return []
}

export function getProConfig(): Record<string, unknown> | null {
  return null
}

export interface ProGroundTruthTag {
  tagName?: string
  originLocale?: string
  confidence: number
  tagCode?: string
  code?: string
  parentName?: string
  viaParentName?: string
  viaParentCode?: string
  parentCodes?: string[]
  codePath?: string
  namePath?: string
  depth?: number
  group?: string
}

export interface ProPreflightParams {
  filePath: string
  fileName: string
  fileSize: number
  fileCategory: string
  mimeType: string
  contentPreview?: string
  metadata?: Record<string, any>
  stats?: any
  omniPerception?: any
  visualTags?: string[]
  textTags?: Array<string | any>
  /** perception_nsfw 插件有效开关（社区版存根签名与专业版保持一致） */
  nsfwPerceptionEnabled?: boolean
}

export interface ProPreflightResult {
  groundTruthTags: ProGroundTruthTag[]
  flattenedMetadata: Record<string, any>
  qualityScore?: number
}

export interface ProTagReconciliationParams {
  db: any
  fileFingerprint: string
  preflightContext?: {
    groundTruthTags?: ProGroundTruthTag[]
    [key: string]: any
  } | null
  dimResult?: any
  /** Stage 3 文件质量评分阶段获取的多模态内容描述 (multimodalContent) */
  multimodalContent?: string | null
  syncStatus?: number
  authors?: string[]
  language?: string
  fileGroup?: string | { group?: string; label?: string } | any
  extension?: string
  filePath?: string
  onRetagCompleted?: (outcome: any) => void
  clearTagGroups?: ReadonlyArray<'fact' | 'fused' | 'visual' | 'ai'>
  retagTransport?: (
    payload: {
      fileFingerprint: string
      text: string
      language?: string
      allowNewTags: boolean
      excludeNames: string[]
      sourceKind?: 'multimodal_desc' | 'document' | 'summary'
      mediaKind?: 'image' | 'video' | 'audio' | 'document' | 'text' | 'code'
      anchorContextText?: string
    },
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<{
    ok: boolean
    status:
      | 'success_with_tags'
      | 'authoritative_empty'
      | 'no_replacement'
      | 'degraded'
      | 'failed'
      | 'aborted'
    items: Array<{
      code: string
      name: string
      confidence?: number
      via_parent_code?: string
      parent_codes?: string[]
    }>
  }>
  mediaKind?: 'image' | 'video' | 'audio' | 'document' | 'text' | 'code'
  retagEpoch?: number
  validateRetagEpoch?: () => boolean
  abortSignal?: AbortSignal
  forceReanalyze?: boolean
}

export interface ProTagReconciliationResult {
  success: boolean
  tagsWrittenCount: number
}

/**
 * 开源社区版预检降级：仅透传基础元数据，不执行商业级既定事实推导
 */
export function executeProPreflight(params: ProPreflightParams): ProPreflightResult {
  return {
    groundTruthTags: [],
    flattenedMetadata: params.metadata || {}
  }
}

/**
 * 开源社区版预检异步降级：社区版不消费受控词表回源，直接复用同步降级实现
 */
export async function executeProPreflightAsync(
  params: ProPreflightParams,
  _options?: { signal?: AbortSignal }
): Promise<ProPreflightResult> {
  return executeProPreflight(params)
}

/**
 * 开源社区版找补裁决降级：安全空操作，不执行商业级物理事实覆盖与多标签入库
 */
export function executeProTagReconciliation(
  _params: ProTagReconciliationParams
): ProTagReconciliationResult {
  return {
    success: true,
    tagsWrittenCount: 0
  }
}

export interface ProHowNetSlot {
  slotName: string
  zh: string
  targetValue: string
}

export interface ProHowNetDescribeResult {
  word: string
  found: boolean
  isAligned: boolean
  alignmentLevel?: number
  topConcept?: string
  slots: ProHowNetSlot[]
  synonyms: string[]
  antonyms: string[]
  description: string
}

export async function fetchProHowNetDescribe(
  _word: string,
  _port = 38200
): Promise<ProHowNetDescribeResult | null> {
  return null
}

export interface SemanticAlignment {
  tagCode: string
  tagName: string
  omwSynsets: any[]
  hownetSlots?: ProHowNetSlot[]
  hownetDescription?: string
  /** 反义仅 Omni（#669）；stub 不查询主进程 antonym */
  antonyms?: string[]
}

export async function alignTagSemantics(
  tagCode: string,
  tagName: string,
  _dbService: any,
  _omniPort = 38200
): Promise<SemanticAlignment> {
  // ADR-0038 / Issue #682：Desktop 不再查询 OMW 裸 SQL；概念对齐由 Omni 语义包托管
  return {
    tagCode,
    tagName,
    omwSynsets: []
  }
}
/**
 * 开源社区版受控候选异步回源降级：安全空操作，不触发 Pro 私有语义包回源
 */
export async function preResolveControlledCandidates(
  _lemmas: readonly string[],
  _locale?: string,
  _options?: { signal?: AbortSignal }
): Promise<Map<string, string>> {
  return new Map()
}

export {
  isTagAdmissible,
  normalizeLangCode,
  type TagAdmissibilityInput,
  type TagAdmissibilityVerdict
} from '@firefly/shared'

export const FFV1_CODEC_AVAILABLE = false
export const FFV1_CONTENT_TYPE = 'application/x-firefly-f32vec'
export const FFV1_ENCODER_MISSING = 0xff
export const FFV1_MAX_ENCODER_ID = 15
export const FFV1_MAX_VALID_ENCODER_ID = FFV1_MAX_ENCODER_ID

export interface Ffv1DecodedEntry {
  index: number
  encoderId: number
  vector: Float32Array
}

export interface Ffv1DecodeResult {
  requestedCount: number
  dim: number
  hitCount: number
  entries: Array<Ffv1DecodedEntry | null>
}

export type Ffv1DecodedVectorItem = Ffv1DecodedEntry
export type Ffv1DecodedResponse = Ffv1DecodeResult

export function isFfv1ContentType(contentType: string | null | undefined): boolean {
  return Boolean(contentType && contentType.toLowerCase().includes(FFV1_CONTENT_TYPE))
}

export function decodeFfv1VectorResponse(_raw: Uint8Array | ArrayBuffer): Ffv1DecodeResult {
  throw new Error('FFV1 binary codec requires Pro module')
}

export const ARBITER_PREEMPTED_CODE = 'ARBITER_PREEMPTED' as const
export const PLUGIN_EXIT_UNCONFIRMED_CODE = 'E_PLUGIN_EXIT_UNCONFIRMED' as const
export const DEFAULT_PLUGIN_COLD_START_ALLOWANCE_MS = 15_000
export const PLUGIN_MEM_GUARD_CAP_MAX_MB = 4096

export interface ArbiterPreemptedError extends Error {
  code: typeof ARBITER_PREEMPTED_CODE
  classification: 'ARBITER_PREEMPTED'
  isDegraded: false
  shouldRetry: true
  pluginId?: string
  generation?: number
  cause?: unknown
}

export function wrapArbiterPreemptedError(
  rawErr: unknown,
  meta?: { pluginId?: string; generation?: number; reason?: string }
): ArbiterPreemptedError {
  const wrapped = new Error(
    rawErr instanceof Error ? rawErr.message : meta?.reason || 'Plugin preempted'
  ) as ArbiterPreemptedError
  wrapped.name = 'ArbiterPreemptedError'
  wrapped.code = ARBITER_PREEMPTED_CODE
  wrapped.classification = 'ARBITER_PREEMPTED'
  wrapped.isDegraded = false
  wrapped.shouldRetry = true
  if (meta?.pluginId !== undefined) wrapped.pluginId = meta.pluginId
  if (meta?.generation !== undefined) wrapped.generation = meta.generation
  if (rawErr !== undefined) wrapped.cause = rawErr
  return wrapped
}

export function isZeroPoisonArbiterError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as Record<string, unknown>
  return e.code === ARBITER_PREEMPTED_CODE || e.classification === ARBITER_PREEMPTED_CODE
}

export function computePluginAggregateMemGuardCapMb(totalSystemRamMb: number): number {
  if (!Number.isFinite(totalSystemRamMb) || totalSystemRamMb <= 0) return 1024
  return Math.min(PLUGIN_MEM_GUARD_CAP_MAX_MB, Math.floor(0.25 * totalSystemRamMb))
}

export function isPluginTargetId(target: string): target is `plugin:${string}` {
  return (
    typeof target === 'string' && target.startsWith('plugin:') && target.length > 'plugin:'.length
  )
}

export function extractPluginIdFromTarget(target: string): string | null {
  return isPluginTargetId(target) ? target.slice('plugin:'.length) : null
}

export function resolveColdStartPluginDemand(usesGpu: boolean): { ramMb: number; vramMb: number } {
  return usesGpu ? { ramMb: 512, vramMb: 512 } : { ramMb: 512, vramMb: 0 }
}
