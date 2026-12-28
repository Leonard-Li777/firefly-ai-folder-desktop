/**
 * Ticket 03 (`T2`): `CanonicalFolderProfile` 统一目录画像编译与硬排他收窄
 *
 * 将 4 类目录来源（`preset` / `user_custom` / `ai_generated` / `dynamic_cluster`）
 * 编译为统一的 `CanonicalFolderProfile`，确保：
 * 1. `o.description` 由 `@firefly/i18n-content` 渲染且必含 `leafName + parentScope`（非空断言）；
 * 2. 硬排他严格收窄（复用 `CATEGORY_EXCLUSIVE_CODES` 与 `toDottedExt`，混合意图目录与 `isMixedUnit` 豁免）；
 * 3. 右塔 `o.description` / `siblingContrast` / `exemplars` 统一经 `sanitizeUntrustedText` 清洗。
 */

import { createHash } from 'node:crypto'
import {
  CATEGORY_EXCLUSIVE_CODES,
  FileCategory,
  getFileCategory,
  isCandidateWordAdmissible,
  isNonAtomicNamingPhrase
} from '@firefly/shared'
import {
  SOFT_CARRIER_HINT_LEXICON,
  SYSTEM_OR_TEMP_FOLDER_LEXICON,
  detectDecisionTemplateLocale,
  renderCanonicalFolderDescription,
  type CarrierDomainKey,
  type DecisionTemplateLocale
} from '@firefly/i18n-content/decision-card-templates'
import { sanitizeUntrustedText } from './decision-runtime-port'

export type FolderProfileSource = 'preset' | 'user_custom' | 'ai_generated' | 'dynamic_cluster'

export interface RawFolderProfileInput {
  id: string
  path: string
  source: FolderProfileSource
  leafName?: string
  parentScope?: string
  description?: string
  categoryCode?: string
  allowStayAtParent?: boolean
  exemplars?: readonly string[]
  siblingNames?: readonly string[]
  locale?: DecisionTemplateLocale
  tipAdapterCacheRef?: string
  fewShotHeadRef?: string
  asymmetricProjRef?: string
}

export interface HardExclusionCheckSubject {
  ext?: string
  fileGroup?: string
  magikaLabel?: string
  isMixedUnit?: boolean
}

export interface HardExclusionVerdict {
  excluded: boolean
  reason?: string
}

export interface CanonicalFolderProfile {
  id: string
  path: string
  source: FolderProfileSource
  leafName: string
  parentScope: string
  optionDescription: string
  siblingContrast: string[]
  softCarrierHints: CarrierDomainKey[]
  isMixedIntent: boolean
  isSystemOrBinaryDedicated: boolean
  exclusiveCategoryCode?: string
  allowStayAtParent: boolean
  exemplars: string[]
  profileFingerprint: string
  /** S2+ 个性化引用占位槽位 */
  tipAdapterCacheRef?: string
  fewShotHeadRef?: string
  asymmetricProjRef?: string
}

const DEFAULT_RESERVED_TOKENS = [
  '<|endoftext|>',
  '<|im_start|>',
  '<|im_end|>',
  '<|fim_prefix|>',
  '<|fim_middle|>',
  '<|fim_suffix|>'
] as const

/** 统一扩展名归一化为带点小写（如 `PDF` -> `.pdf`） */
export function toDottedExt(ext?: string | null): string {
  if (!ext) return ''
  const cleaned = ext.trim().toLowerCase().replace(/^\.+/, '')
  return cleaned ? `.${cleaned}` : ''
}

function splitLeafAndParentScope(
  rawPath: string,
  explicitLeaf?: string,
  explicitScope?: string
): {
  leafName: string
  parentScope: string
} {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = normalized.split('/').filter(Boolean)
  const leaf = (explicitLeaf ?? segments[segments.length - 1] ?? normalized ?? '/').trim() || '/'
  const scope =
    explicitScope !== undefined
      ? explicitScope.trim() || '/'
      : segments.length > 1
        ? segments.slice(0, -1).join('/')
        : '/'
  return { leafName: leaf, parentScope: scope }
}

function sanitizeDynamicClusterLeafName(leafName: string, fallbackId: string): string {
  const trimmed = leafName.trim()
  if (!trimmed) return fallbackId
  const localeHint = /[\u4e00-\u9fff]/.test(trimmed) ? 'zh' : 'en'
  const admissible = isCandidateWordAdmissible(trimmed).admissible
  const nonAtomic = isNonAtomicNamingPhrase(trimmed, localeHint)
  if (admissible && !nonAtomic) {
    return trimmed
  }
  // 尝试拆出首个合规原子片段，否则保留清洗后的稳定回退
  const tokens = trimmed
    .split(/[\s/_\-|·,，、]+/)
    .map(t => t.trim())
    .filter(Boolean)
  for (const tok of tokens) {
    const tokLocale = /[\u4e00-\u9fff]/.test(tok) ? 'zh' : 'en'
    if (isCandidateWordAdmissible(tok).admissible && !isNonAtomicNamingPhrase(tok, tokLocale)) {
      return tok
    }
  }
  return trimmed
}

function inferCarrierSignals(text: string): {
  softCarrierHints: CarrierDomainKey[]
  isMixedIntent: boolean
  isSystemOrBinaryDedicated: boolean
} {
  const lower = text.toLowerCase()
  const matchedDomains: CarrierDomainKey[] = []
  let isMixed = false

  for (const [domain, keywords] of Object.entries(SOFT_CARRIER_HINT_LEXICON) as [
    CarrierDomainKey,
    readonly string[]
  ][]) {
    if (keywords.some(kw => lower.includes(kw.toLowerCase()))) {
      if (domain === 'mixed') {
        isMixed = true
      } else {
        matchedDomains.push(domain)
      }
    }
  }

  // 含 >= 2 类载体倾向的目录自动视为混合意图目录
  if (matchedDomains.length >= 2) {
    isMixed = true
  }

  const isSystemOrBinaryDedicated =
    !isMixed &&
    SYSTEM_OR_TEMP_FOLDER_LEXICON.some(kw => lower.includes(kw.toLowerCase())) &&
    matchedDomains.every(d => d === 'executable' || d === 'archive')

  return {
    softCarrierHints: matchedDomains,
    isMixedIntent: isMixed,
    isSystemOrBinaryDedicated
  }
}

/**
 * 批量编译目录画像（同级自动构建 `siblingContrast`，强制非空 `optionDescription`）
 */
export function compileCanonicalFolderProfiles(
  inputs: readonly RawFolderProfileInput[],
  reservedTokens: readonly string[] = DEFAULT_RESERVED_TOKENS
): CanonicalFolderProfile[] {
  // 按 parentScope 分组构建兄弟目录名称表
  const scopeLeaves = new Map<string, string[]>()
  const preSplit = inputs.map(item => {
    const { leafName: rawLeaf, parentScope } = splitLeafAndParentScope(
      item.path,
      item.leafName,
      item.parentScope
    )
    const leafName =
      item.source === 'dynamic_cluster' ? sanitizeDynamicClusterLeafName(rawLeaf, item.id) : rawLeaf
    const list = scopeLeaves.get(parentScope) ?? []
    list.push(leafName)
    scopeLeaves.set(parentScope, list)
    return { item, leafName, parentScope }
  })

  return preSplit.map(({ item, leafName, parentScope }) => {
    const cleanLeaf = sanitizeUntrustedText(leafName, reservedTokens).trim() || item.id
    const cleanScope = sanitizeUntrustedText(parentScope, reservedTokens).trim() || '/'
    const cleanSummary = item.description
      ? sanitizeUntrustedText(item.description, reservedTokens).trim()
      : undefined

    const siblingsPool =
      item.siblingNames && item.siblingNames.length > 0
        ? [...item.siblingNames]
        : (scopeLeaves.get(parentScope) ?? [])
    const siblingContrast = Array.from(
      new Set(
        siblingsPool
          .map(s => sanitizeUntrustedText(s, reservedTokens).trim())
          .filter(s => s.length > 0 && s !== cleanLeaf)
      )
    ).slice(0, 3)

    const { softCarrierHints, isMixedIntent, isSystemOrBinaryDedicated } = inferCarrierSignals(
      `${cleanLeaf} ${cleanScope} ${cleanSummary ?? ''}`
    )

    const locale =
      item.locale ??
      detectDecisionTemplateLocale(`${cleanLeaf} ${cleanScope} ${cleanSummary ?? ''}`)
    const rawDescription = renderCanonicalFolderDescription({
      leafName: cleanLeaf,
      parentScope: cleanScope,
      summary: cleanSummary,
      siblingContrast,
      softCarrierHints,
      locale
    })
    const optionDescription = sanitizeUntrustedText(rawDescription, reservedTokens).trim()
    if (!optionDescription || !optionDescription.includes(cleanLeaf)) {
      throw new Error(`CanonicalFolderProfile optionDescription assertion failed for ${item.id}`)
    }

    const exemplars = (item.exemplars ?? [])
      .map(ex => sanitizeUntrustedText(ex, reservedTokens).trim())
      .filter(Boolean)
      .slice(0, 5)

    const exclusiveCategoryCode =
      !isMixedIntent && item.categoryCode && item.categoryCode in CATEGORY_EXCLUSIVE_CODES
        ? item.categoryCode
        : undefined

    // 低频稳定指纹（不随单次拖拽瞬时状态抖动）
    const profileFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          id: item.id,
          source: item.source,
          leafName: cleanLeaf,
          parentScope: cleanScope,
          optionDescription,
          exclusiveCategoryCode: exclusiveCategoryCode ?? null,
          isMixedIntent,
          isSystemOrBinaryDedicated
        })
      )
      .digest('hex')
      .slice(0, 16)

    return {
      id: item.id,
      path: item.path,
      source: item.source,
      leafName: cleanLeaf,
      parentScope: cleanScope,
      optionDescription,
      siblingContrast,
      softCarrierHints,
      isMixedIntent,
      isSystemOrBinaryDedicated,
      exclusiveCategoryCode,
      allowStayAtParent: Boolean(item.allowStayAtParent),
      exemplars,
      profileFingerprint,
      tipAdapterCacheRef: item.tipAdapterCacheRef,
      fewShotHeadRef: item.fewShotHeadRef,
      asymmetricProjRef: item.asymmetricProjRef
    }
  })
}

/**
 * 收窄版硬排他判定：
 * - 混合意图目录 / `isMixedUnit` 混合逻辑单元 → 一律豁免硬排他（降级为软载体提示）
 * - `.lnk` / `magikaLabel === 'lnk'` 启动器指向纯文档/图片/音视频目录 → 保留硬排他
 * - 系统/临时/可执行二进制专项目录或显式 `CATEGORY_EXCLUSIVE_CODES` 单载体目录 → 保留窄硬排他
 * - 多语言/模糊自定义目录 → 豁免硬排他，仅作 `softCarrierHints`
 */
export function evaluateFolderHardExclusion(
  profile: CanonicalFolderProfile,
  subject: HardExclusionCheckSubject
): HardExclusionVerdict {
  if (profile.isMixedIntent || subject.isMixedUnit) {
    return { excluded: false }
  }

  const dottedExt = toDottedExt(subject.ext)
  const magikaLower = (subject.magikaLabel ?? '').trim().toLowerCase()
  const groupLower = (subject.fileGroup ?? '').trim().toLowerCase()

  // 1. 明确单一物理载体冲突：.lnk 启动器不可归入纯文档/图片/音视频目录
  const isLauncher = magikaLower === 'lnk' || dottedExt === '.lnk' || dottedExt === '.url'
  if (
    isLauncher &&
    profile.softCarrierHints.length === 1 &&
    (profile.softCarrierHints[0] === 'document' ||
      profile.softCarrierHints[0] === 'image' ||
      profile.softCarrierHints[0] === 'video' ||
      profile.softCarrierHints[0] === 'audio')
  ) {
    return { excluded: true, reason: 'launcher_vs_pure_content_folder' }
  }

  // 2. 系统/临时/可执行专项目录：拒绝普通内容文档/图片进入
  if (profile.isSystemOrBinaryDedicated) {
    const isBinaryOrInstaller =
      groupLower === 'executable' ||
      groupLower === 'archive' ||
      dottedExt === '.exe' ||
      dottedExt === '.msi' ||
      dottedExt === '.dll' ||
      dottedExt === '.sys' ||
      dottedExt === '.dmg' ||
      dottedExt === '.pkg'
    if (!isBinaryOrInstaller && (groupLower === 'document' || groupLower === 'image')) {
      return { excluded: true, reason: 'content_vs_system_binary_folder' }
    }
  }

  // 3. 复用 CATEGORY_EXCLUSIVE_CODES 进行受控大类窄硬排他
  if (profile.exclusiveCategoryCode) {
    const allowed =
      CATEGORY_EXCLUSIVE_CODES[
        profile.exclusiveCategoryCode as keyof typeof CATEGORY_EXCLUSIVE_CODES
      ]
    if (allowed && dottedExt) {
      const fileCat: FileCategory = getFileCategory(dottedExt)
      if (
        fileCat !== FileCategory.UNKNOWN &&
        !(allowed as readonly FileCategory[]).includes(fileCat)
      ) {
        return { excluded: true, reason: `category_exclusive:${profile.exclusiveCategoryCode}` }
      }
    }
  }

  return { excluded: false }
}
