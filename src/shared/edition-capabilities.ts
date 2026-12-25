/**
 * 萤核千寻（search_free）功能边界与能力白名单薄转发层
 *
 * 权威真相源已收敛至 `apps/desktop/src/shared/edition/edition-manifest.ts`。
 * - `perception_nsfw` 已按 v1.3.2 规格在 `search_free` 启用（配合 `sensitiveTagPolicy: 'l1_only'`）；
 * - 未知遗留能力串在 `full` 下保持 permissive（返回 `true`），在 `search_free` 下严格 fail-closed（返回 `false`）；
 * - `SEARCH_FREE_VIDEO_CAP_SEC` 显式读取清单 `editions.search_free.quotas.videoAnalysisCapSec`，不随当前运行版本变化。
 */

import {
  ALL_EDITION_CAPABILITY_IDS,
  EDITION_MANIFEST,
  createEditionPolicy,
  resolveEditionFromRuntime,
  type EditionCapabilityId,
  type FireflyEdition
} from './edition/index'

const SEARCH_FREE_PROFILE = EDITION_MANIFEST.editions.search_free

export const SEARCH_FREE_ALLOWED_PAGES = SEARCH_FREE_PROFILE.allowedPages
export type SearchFreeAllowedPage = (typeof SEARCH_FREE_ALLOWED_PAGES)[number]

export const SEARCH_FREE_ALLOWED_GLOBAL_SETTINGS = SEARCH_FREE_PROFILE.allowedGlobalSettings
export type SearchFreeAllowedGlobalSetting = (typeof SEARCH_FREE_ALLOWED_GLOBAL_SETTINGS)[number]

export const SEARCH_FREE_ALLOWED_WORKSPACE_TABS = SEARCH_FREE_PROFILE.allowedWorkspaceTabs
export type SearchFreeAllowedWorkspaceTab = (typeof SEARCH_FREE_ALLOWED_WORKSPACE_TABS)[number]

export const SEARCH_FREE_DISABLED_CAPABILITIES = new Set<string>(
  ALL_EDITION_CAPABILITY_IDS.filter(cap => !SEARCH_FREE_PROFILE.capabilities[cap])
)

export const SEARCH_FREE_RETAINED_CAPABILITIES = new Set<string>([
  ...ALL_EDITION_CAPABILITY_IDS.filter(cap => SEARCH_FREE_PROFILE.capabilities[cap]),
  'basic_asr_subtitle',
  'asr_mono_subtitle',
  'single_vault'
])

export const SEARCH_FREE_VIDEO_CAP_SEC: number =
  SEARCH_FREE_PROFILE.quotas.videoAnalysisCapSec ?? 300

export const SEARCH_FREE_HARD_IGNORE_PATTERNS = SEARCH_FREE_PROFILE.hardIgnorePatterns

type LegacyCapabilityMapping =
  | { readonly kind: 'direct'; readonly target: EditionCapabilityId }
  | { readonly kind: 'negated'; readonly target: EditionCapabilityId }

/**
 * 新旧能力 ID 穷尽兼容映射表（Slice 1 全仓双射对账，Slice 4 迁完后可退场）。
 */
export const LEGACY_CAPABILITY_MAP: Readonly<Record<string, LegacyCapabilityMapping>> = {
  // 29 项权威能力 ID 1:1 映射
  ...Object.fromEntries(
    ALL_EDITION_CAPABILITY_IDS.map(id => [id, { kind: 'direct', target: id } as const])
  ),
  // 历史遗留能力别名
  basic_asr_subtitle: { kind: 'direct', target: 'subtitle_basic_asr' },
  asr_mono_subtitle: { kind: 'direct', target: 'subtitle_basic_asr' },
  bilingual_subtitle: { kind: 'direct', target: 'subtitle_bilingual' },
  single_vault: { kind: 'negated', target: 'multi_workspace' }
}

export function isPageAllowedInEdition(pageId: string, edition?: FireflyEdition): boolean {
  const resolved = edition ?? resolveEditionFromRuntime()
  return createEditionPolicy(resolved).isPageAllowed(pageId)
}

export function isGlobalSettingAllowedInEdition(
  categoryId: string,
  edition?: FireflyEdition
): boolean {
  const resolved = edition ?? resolveEditionFromRuntime()
  return createEditionPolicy(resolved).isGlobalSettingAllowed(categoryId)
}

export function isWorkspaceTabAllowedInEdition(tabId: string, edition?: FireflyEdition): boolean {
  const resolved = edition ?? resolveEditionFromRuntime()
  return createEditionPolicy(resolved).isWorkspaceTabAllowed(tabId)
}

export function isCapabilityEnabledInEdition(
  capability: string,
  edition?: FireflyEdition
): boolean {
  const resolved = edition ?? resolveEditionFromRuntime()
  const policy = createEditionPolicy(resolved)
  const mapped = LEGACY_CAPABILITY_MAP[capability]

  if (mapped) {
    return mapped.kind === 'direct'
      ? policy.hasCapability(mapped.target)
      : !policy.hasCapability(mapped.target)
  }

  // 未知旧串：full 保持 permissive（防误伤完整版），search_free 严格 fail-closed
  if (resolved === 'full') {
    return true
  }

  if (
    typeof process !== 'undefined' &&
    process.env &&
    (process.env.NODE_ENV === 'development' ||
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST)
  ) {
    console.warn(
      `[edition-capabilities] Unknown capability "${capability}" evaluated in search_free; failing closed (false).`
    )
  }
  return false
}

export function attachEditionTelemetryTag<T extends Record<string, unknown>>(
  payload: T,
  edition?: FireflyEdition
): T & { edition: FireflyEdition } {
  const resolved = edition ?? resolveEditionFromRuntime()
  return createEditionPolicy(resolved).attachTelemetryTag(payload)
}
