/**
 * Universal Decision T1 — CanonicalFileCard 统一文件语义卡片与双模渲染器
 *
 * 铁律：
 * - 所有来自文件名、路径、标签、来源域、快捷方式、摘要的不可信文本一律经 `sanitizeUntrustedText` 清洗；
 * - 双模模板渲染委托 `@firefly/i18n-content/decision-card-templates`，严禁在业务层硬编码自然语言模板；
 * - `canonicalTextHash === '__NULL__'` 或 `canonicalTextHashIsNull === true` 贯穿写回防线，阻断 6 元组 CAS 自动写回。
 */

import path from 'node:path'
import {
  renderDecisionCardV10,
  renderDecisionCardV15,
  type DecisionTemplateLocale
} from '@firefly/i18n-content/decision-card-templates'
import { sanitizeUntrustedText } from './decision-runtime-port'
import { toDottedExt } from './canonical-folder-profile'
import {
  CANONICAL_TEXT_NULL_HASH_SENTINEL,
  type Phase1DecisionFileRecord,
  type Phase2GrayZoneContent
} from '../filesystem/file-semantic-representation-service'

/** 与 Rust T11 `omni_core::provenance::FileProvenanceMeta` 对齐的来源/宿主元数据 */
export interface FileProvenanceMeta {
  downloadHost?: string | null
  targetProgram?: string | null
  targetKind?: string | null
  shortcutDescription?: string | null
  fileDescription?: string | null
  productName?: string | null
  docTitle?: string | null
  isLikelyScreenshot?: boolean
}

const SHORTCUT_TEMPLATE_SUFFIX_RE =
  /(?:\s*[-–—_]\s*(?:快捷方式|shortcut)|\s+(?:快捷方式|shortcut)|快捷方式)$/i

const SYSTEM_DIR_AUTHOR_NOISE = new Set([
  'users',
  'user',
  'desktop',
  'documents',
  'downloads',
  'public',
  'home',
  'appdata'
])

/**
 * 清洗快捷方式（`.lnk`/`.url`）名称中的模板尾缀（如 `"快捷方式"` / `"- Shortcut"`），
 * 保留真实产品名 / 目标应用名；若剥离后为空则回退原名称。
 */
export function denoiseShortcutName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) return ''
  const extMatch = trimmed.match(/(\.(?:lnk|url))$/i)
  const ext = extMatch ? extMatch[1] : ''
  let base = ext ? trimmed.slice(0, -ext.length).trim() : trimmed
  let prev = ''
  while (base !== prev) {
    prev = base
    base = base.replace(SHORTCUT_TEMPLATE_SUFFIX_RE, '').trim()
  }
  if (!base) return trimmed
  return ext ? `${base}${ext}` : base
}

/**
 * 从文件路径中提取 `<user>` 用户名路径段（支持 `C:\Users\<user>\...`、`F:\<user>\...`、
 * `/Users/<user>/...`、`/home/<user>/...`）。
 */
export function extractUserPathSegments(filePath?: string | null): string[] {
  if (!filePath || !filePath.trim()) return []
  const normalized = filePath.replace(/\\/g, '/')
  const found = new Set<string>()
  const patterns = [
    /(?:^|\/)(?:users|home)\/([^/]+)(?:\/|$)/gi,
    /^[A-Za-z]:\/([^/]+)\/(?:desktop|documents|downloads)\b/gi
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(normalized)) !== null) {
      const seg = m[1]?.trim().toLowerCase()
      if (seg && !SYSTEM_DIR_AUTHOR_NOISE.has(seg)) {
        found.add(seg)
      }
    }
  }
  return Array.from(found)
}

/**
 * 判断 `author` 是否为从 `<user>` 路径段或系统目录词自动提取的用户名污染。
 * 仅对匹配路径 `<user>` 段或系统目录噪音词的 `author` 返回 `true`，
 * 保留用户手填或合法 PE 元数据 `author`。
 */
export function isUserPathSegmentAuthor(author?: string | null, filePath?: string | null): boolean {
  const a = (author ?? '').trim().toLowerCase()
  if (!a) return false
  if (SYSTEM_DIR_AUTHOR_NOISE.has(a)) return true
  const userSegs = extractUserPathSegments(filePath)
  return userSegs.includes(a)
}

/** 逻辑单元 / 拓扑上下文桥接对象 */
export interface TopologyContext {
  unitId?: number
  unitName?: string
  unitType?: string
  parentUnitId?: number
  ancestorUnitIds?: number[]
  parentArchive?: string
  directoryId?: number
  temporalClusterId?: string
}

export type DecisionCardVersion = 'v1.0' | 'v1.5'

/** 统一文件语义卡片（阶段 1 轻量生成，阶段 2 灰区可按需富化） */
export interface CanonicalFileCard {
  fileId: number
  fileFingerprint?: string
  rawName: string
  smartName?: string
  ext: string
  fileGroup: string
  magikaLabel?: string
  fileCategory: string
  parentDir: string
  sizeBucket?: string
  mtimeBucket?: string
  tags: string[]
  ancestorTagNames: string[]
  tagCodes: string[]
  codePaths: string[][]
  canonicalTextHash: string
  canonicalTextHashIsNull: boolean
  description?: string
  canonicalTextPrefix?: string
  summarySnippet?: string
  provenanceMeta?: FileProvenanceMeta
  topologyContext?: TopologyContext
  temporalClusterId?: string
  isV15CardReady: boolean
}

export interface BuildCanonicalFileCardOptions {
  phase2?: Phase2GrayZoneContent
  provenanceMeta?: FileProvenanceMeta
  temporalClusterId?: string
}

/** v1.0 / v1.5 粗略 token 预算上限（按 CJK 1 字≈1 token，英文 4 字符≈1 token 估算） */
export const DECISION_CARD_V10_MAX_TOKENS = 80
export const DECISION_CARD_V15_MAX_TOKENS = 216

/** 将文件字节数归类为紧凑尺寸桶标签 */
export function formatSizeBucket(sizeBytes?: number): string | undefined {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return undefined
  }
  if (sizeBytes < 10 * 1024) return '<10KB'
  if (sizeBytes < 512 * 1024) return '10KB-512KB'
  if (sizeBytes < 10 * 1024 * 1024) return '512KB-10MB'
  if (sizeBytes < 200 * 1024 * 1024) return '10MB-200MB'
  return '>200MB'
}

/** 将时间戳归类为 YYYY-MM 粗粒度时间桶 */
export function formatMtimeBucket(mtimeMs?: number, createdAt?: string): string | undefined {
  let ms = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : NaN
  if (!Number.isFinite(ms) && createdAt) {
    const parsed = Date.parse(createdAt)
    if (Number.isFinite(parsed)) ms = parsed
  }
  if (!Number.isFinite(ms)) return undefined
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

/**
 * 计算同目录 15 分钟时间窗口聚合簇 ID（仅当同簇 >= 2 个文件时赋非空簇 ID）
 */
export function computeTemporalClusterIds(
  records: Iterable<Phase1DecisionFileRecord>,
  windowMs: number = 15 * 60 * 1000
): Map<number, string> {
  const buckets = new Map<string, number[]>()
  for (const rec of records) {
    if (typeof rec.mtimeMs !== 'number' || !Number.isFinite(rec.mtimeMs) || rec.mtimeMs <= 0) {
      continue
    }
    const dirKey = rec.directoryId !== undefined ? `d${rec.directoryId}` : 'd0'
    const slot = Math.floor(rec.mtimeMs / windowMs)
    const key = `${dirKey}:t${slot}`
    const list = buckets.get(key) ?? []
    list.push(rec.fileId)
    buckets.set(key, list)
  }

  const out = new Map<number, string>()
  for (const [key, ids] of buckets.entries()) {
    if (ids.length >= 2) {
      for (const id of ids) out.set(id, key)
    }
  }
  return out
}

/** 清洗不可信文本并按码点上限安全截断（不切破 UTF-16 代理对） */
function cleanAndClampField(raw: string, maxCodePoints: number): string {
  const cleaned = sanitizeUntrustedText(raw).replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  return chars.length > maxCodePoints ? chars.slice(0, maxCodePoints).join('').trim() : cleaned
}

/** 提取父目录短名（防完整绝对路径泄露或撑爆 token 预算） */
function extractSafeParentDir(filePath?: string): string {
  if (!filePath || !filePath.trim()) return ''
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const dir = path.posix.dirname(normalized)
  if (!dir || dir === '.' || dir === '/') return ''
  const segs = dir.split('/').filter(Boolean)
  const tail = segs.slice(-2).join('/')
  return cleanAndClampField(tail, 64)
}

/** 估算混合中英文本的 token 数（供严格预算钳制） */
export function estimateDecisionTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1
    } else if (!/\s/.test(ch)) {
      other += 1
    }
  }
  return cjk + Math.ceil(other / 4)
}

/** 按目标 token 上限安全截断（不切破代理对） */
function clampToTokenBudget(text: string, maxTokens: number): string {
  if (estimateDecisionTextTokens(text) <= maxTokens) return text
  const chars = Array.from(text)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = chars.slice(0, mid).join('')
    if (estimateDecisionTextTokens(candidate) <= maxTokens) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return chars.slice(0, lo).join('').trim()
}

/**
 * 写回防线判定：当 `canonical_text_hash` 为 NULL（哨兵 `'__NULL__'`）时，
 * 必须阻断下游 6 元组 CAS 自动写回。
 */
export function canAutoWritebackCanonicalText(
  card: Pick<CanonicalFileCard, 'canonicalTextHash' | 'canonicalTextHashIsNull'>
): boolean {
  if (card.canonicalTextHashIsNull) return false
  if (!card.canonicalTextHash || card.canonicalTextHash === CANONICAL_TEXT_NULL_HASH_SENTINEL) {
    return false
  }
  return true
}

/** 从阶段 1 轻量记录 + 可选阶段 2 灰区富化 / T11 来源元数据构建 CanonicalFileCard */
export function buildCanonicalFileCard(
  phase1: Phase1DecisionFileRecord,
  options?: BuildCanonicalFileCardOptions
): CanonicalFileCard {
  const phase2 = options?.phase2
  const prov = options?.provenanceMeta
  const temporalClusterId = options?.temporalClusterId

  const ext = toDottedExt(phase1.extension || path.extname(phase1.rawName))
  const isShortcut = ext === '.lnk' || ext === '.url'
  const fileGroup =
    cleanAndClampField(phase1.fileGroup || phase1.fileCategory || 'other', 32) || 'other'
  const magikaLabel = phase1.magikaLabel ? cleanAndClampField(phase1.magikaLabel, 32) : undefined
  const rawNameClean = cleanAndClampField(phase1.rawName, 120) || `file_${phase1.fileId}`
  const rawName = isShortcut ? denoiseShortcutName(rawNameClean) : rawNameClean
  const smartNameClean = phase1.smartName ? cleanAndClampField(phase1.smartName, 120) : undefined
  const smartName =
    smartNameClean && isShortcut ? denoiseShortcutName(smartNameClean) : smartNameClean
  const parentDir = extractSafeParentDir(phase1.path)

  const summaryParts = [
    phase1.description,
    phase2?.contentSnippet,
    phase2?.multimodalSnippet,
    phase2?.ocrSnippet,
    phase1.canonicalTextPrefix
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map(s => cleanAndClampField(s, 240))
    .filter(Boolean)

  const summarySnippet = summaryParts.length > 0 ? summaryParts[0] : undefined

  const sanitizedProv: FileProvenanceMeta | undefined = prov
    ? {
        downloadHost: prov.downloadHost ? cleanAndClampField(prov.downloadHost, 64) : undefined,
        targetProgram: prov.targetProgram ? cleanAndClampField(prov.targetProgram, 64) : undefined,
        targetKind: prov.targetKind ? cleanAndClampField(prov.targetKind, 32) : undefined,
        shortcutDescription: prov.shortcutDescription
          ? cleanAndClampField(prov.shortcutDescription, 96)
          : undefined,
        fileDescription: prov.fileDescription
          ? cleanAndClampField(prov.fileDescription, 96)
          : undefined,
        productName: prov.productName ? cleanAndClampField(prov.productName, 64) : undefined,
        docTitle: prov.docTitle ? cleanAndClampField(prov.docTitle, 96) : undefined,
        isLikelyScreenshot: Boolean(prov.isLikelyScreenshot)
      }
    : undefined

  const topologyContext: TopologyContext | undefined =
    phase1.logicalUnit || phase1.parentArchive || temporalClusterId
      ? {
          unitId: phase1.logicalUnit?.unitId,
          unitName: phase1.logicalUnit?.unitName
            ? cleanAndClampField(phase1.logicalUnit.unitName, 64)
            : undefined,
          unitType: phase1.logicalUnit?.unitType,
          parentUnitId: phase1.logicalUnit?.parentUnitId,
          ancestorUnitIds: phase1.logicalUnit?.ancestorUnitIds,
          parentArchive: phase1.parentArchive
            ? cleanAndClampField(phase1.parentArchive, 64)
            : undefined,
          directoryId: phase1.directoryId,
          temporalClusterId
        }
      : undefined

  const hasRichProvenance = Boolean(
    sanitizedProv?.downloadHost ||
    sanitizedProv?.targetProgram ||
    sanitizedProv?.fileDescription ||
    sanitizedProv?.productName ||
    sanitizedProv?.docTitle
  )
  const isV15CardReady = Boolean(summarySnippet || hasRichProvenance || phase1.tags.length > 0)

  return {
    fileId: phase1.fileId,
    fileFingerprint: phase1.fileFingerprint,
    rawName,
    smartName,
    ext,
    fileGroup,
    magikaLabel,
    fileCategory: phase1.fileCategory,
    parentDir,
    sizeBucket: formatSizeBucket(phase1.sizeBytes),
    mtimeBucket: formatMtimeBucket(phase1.mtimeMs, phase1.createdAt),
    tags: phase1.tags.map(t => cleanAndClampField(t, 40)).filter(Boolean),
    ancestorTagNames: phase1.ancestorTagNames.map(t => cleanAndClampField(t, 40)).filter(Boolean),
    tagCodes: [...phase1.tagCodes],
    codePaths: phase1.codePaths.map(p => [...p]),
    canonicalTextHash: phase1.canonicalTextHash,
    canonicalTextHashIsNull: phase1.canonicalTextHashIsNull,
    description: phase1.description ? cleanAndClampField(phase1.description, 160) : undefined,
    canonicalTextPrefix: phase1.canonicalTextPrefix
      ? cleanAndClampField(phase1.canonicalTextPrefix, 240)
      : undefined,
    summarySnippet,
    provenanceMeta: sanitizedProv,
    topologyContext,
    temporalClusterId,
    isV15CardReady
  }
}

/**
 * 渲染单锚点纯卡片决策文本（委托 @firefly/i18n-content/decision-card-templates）：
 * - `v1.0`：<= 80 tokens；
 * - `v1.5`：<= 216 tokens（含来源域、快捷方式/PE 产品信息、逻辑单元与摘要）。
 */
export function buildDecisionText(
  card: CanonicalFileCard,
  version: DecisionCardVersion = 'v1.0',
  locale?: DecisionTemplateLocale
): string {
  const logicalUnitHint = card.topologyContext?.unitName
    ? `${card.topologyContext.unitType ?? 'unit'}:${card.topologyContext.unitName}`
    : card.topologyContext?.parentArchive

  const renderInput = {
    fileName: card.smartName || card.rawName,
    ext: card.ext,
    fileGroup: card.fileGroup,
    magikaLabel: card.magikaLabel,
    parentDir: card.parentDir,
    sizeBucket: card.sizeBucket,
    mtimeBucket: card.mtimeBucket,
    topTags: card.tags.slice(0, 6),
    downloadHost: card.provenanceMeta?.downloadHost ?? undefined,
    targetProgram: card.provenanceMeta?.targetProgram ?? undefined,
    shortcutDescription: card.provenanceMeta?.shortcutDescription ?? undefined,
    fileDescription: card.provenanceMeta?.fileDescription ?? undefined,
    productName: card.provenanceMeta?.productName ?? undefined,
    docTitle: card.provenanceMeta?.docTitle ?? undefined,
    temporalClusterId: card.temporalClusterId,
    logicalUnitHint,
    summarySnippet: card.summarySnippet,
    locale
  }

  const raw =
    version === 'v1.5' ? renderDecisionCardV15(renderInput) : renderDecisionCardV10(renderInput)
  const sanitized = cleanAndClampField(raw, version === 'v1.5' ? 600 : 240)
  const budget = version === 'v1.5' ? DECISION_CARD_V15_MAX_TOKENS : DECISION_CARD_V10_MAX_TOKENS
  return clampToTokenBudget(sanitized, budget)
}
