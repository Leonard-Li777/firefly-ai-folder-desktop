/**
 * 萤核千寻（search_free）功能边界与能力白名单单一权威定义
 */

import { isSearchFreeEdition, type FireflyEdition } from './edition'

export const SEARCH_FREE_ALLOWED_PAGES = [
  'REAL_DIRECTORY',
  'ANALYZED_DIRECTORY',
  'SEARCH_OVERLAY',
  'PREVIEW_WINDOW'
] as const

export type SearchFreeAllowedPage = (typeof SEARCH_FREE_ALLOWED_PAGES)[number]

export const SEARCH_FREE_ALLOWED_GLOBAL_SETTINGS = [
  'interface',
  'analysis_ignore_rules',
  'unit_recognition',
  'storage_energy'
] as const

export type SearchFreeAllowedGlobalSetting = (typeof SEARCH_FREE_ALLOWED_GLOBAL_SETTINGS)[number]

export const SEARCH_FREE_ALLOWED_WORKSPACE_TABS = [
  'maintenance',
  'unit_recognition',
  'ignore_rules'
] as const

export type SearchFreeAllowedWorkspaceTab = (typeof SEARCH_FREE_ALLOWED_WORKSPACE_TABS)[number]

export const SEARCH_FREE_DISABLED_CAPABILITIES = new Set<string>([
  'virtual_directory',
  'organize',
  'plugin_center',
  'cloud_account',
  'license',
  'external_api',
  'workflow_engine',
  'perception_nsfw',
  'voice_tts',
  'subtitle_translation',
  'bilingual_subtitle',
  'pending_backfill',
  'advanced_ai_prompts',
  'config_audit',
  'basic_ai_engine_settings',
  'content_extraction_settings',
  'workspace_plugins'
])

export const SEARCH_FREE_RETAINED_CAPABILITIES = new Set<string>([
  'basic_asr_subtitle',
  'gemma_unified_search',
  'single_vault',
  'unit_recognition',
  'analysis_ignore_rules',
  'storage_energy'
])

export const SEARCH_FREE_VIDEO_CAP_SEC = 300

export const SEARCH_FREE_HARD_IGNORE_PATTERNS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/target/debug/**',
  '**/target/release/**',
  '**/$RECYCLE.BIN/**',
  '**/System Volume Information/**',
  '**/.Trash/**',
  '**/.DS_Store'
] as const

export function isPageAllowedInEdition(pageId: string, edition?: FireflyEdition): boolean {
  const isFree = edition ? edition === 'search_free' : isSearchFreeEdition()
  if (!isFree) return true
  return (SEARCH_FREE_ALLOWED_PAGES as readonly string[]).includes(pageId)
}

export function isGlobalSettingAllowedInEdition(
  categoryId: string,
  edition?: FireflyEdition
): boolean {
  const isFree = edition ? edition === 'search_free' : isSearchFreeEdition()
  if (!isFree) return true
  const normalized = categoryId.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return (SEARCH_FREE_ALLOWED_GLOBAL_SETTINGS as readonly string[]).includes(normalized)
}

export function isWorkspaceTabAllowedInEdition(tabId: string, edition?: FireflyEdition): boolean {
  const isFree = edition ? edition === 'search_free' : isSearchFreeEdition()
  if (!isFree) return true
  return (SEARCH_FREE_ALLOWED_WORKSPACE_TABS as readonly string[]).includes(tabId)
}

export function isCapabilityEnabledInEdition(
  capability: string,
  edition?: FireflyEdition
): boolean {
  const isFree = edition ? edition === 'search_free' : isSearchFreeEdition()
  if (!isFree) return true
  if (SEARCH_FREE_RETAINED_CAPABILITIES.has(capability)) return true
  return !SEARCH_FREE_DISABLED_CAPABILITIES.has(capability)
}

export function attachEditionTelemetryTag<T extends Record<string, unknown>>(
  payload: T,
  edition?: FireflyEdition
): T & { edition: FireflyEdition } {
  const resolved: FireflyEdition = edition ?? (isSearchFreeEdition() ? 'search_free' : 'full')
  return { ...payload, edition: resolved }
}
