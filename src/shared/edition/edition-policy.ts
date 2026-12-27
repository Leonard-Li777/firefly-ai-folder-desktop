/**
 * 纯数据策略深模块 (EditionPolicy)
 *
 * // @pitfall: 纯浏览器安全叶子模块，严禁引入 node:* 或反向导入 pro/
 */

import {
  EDITION_MANIFEST,
  type EditionBundleManifest,
  type EditionCapabilityId,
  type EditionIdentity,
  type EditionPluginManifestEntry,
  type EditionUpgradeSlotConfig,
  type EditionUpgradeSlotId,
  type FireflyEdition,
  type SensitiveTagLevelPolicy
} from './edition-manifest'
import { resolveEditionFromRuntime } from './edition-resolver'

export interface EditionPolicy {
  readonly edition: FireflyEdition
  /** 是否为萤核千寻（search_free）免费极速版 */
  readonly isSearchFree: boolean
  readonly identity: EditionIdentity
  readonly bundledPlugins: readonly EditionPluginManifestEntry[]
  /** 基于清单 capabilities 查表；未声明项一律 fail-closed 返回 false */
  hasCapability(capability: EditionCapabilityId): boolean
  isPageAllowed(pageId: string): boolean
  isGlobalSettingAllowed(categoryId: string): boolean
  isWorkspaceTabAllowed(tabId: string): boolean
  getSensitiveTagPolicy(): SensitiveTagLevelPolicy
  /** 跨进程与序列化统一用 number | null（null 表示无上限），避免 Infinity 经 JSON 变 null 的歧义 */
  getMaxWorkspaceCount(): number | null
  getVideoAnalysisCapSec(): number | null
  getHardIgnorePatterns(): readonly string[]
  /** 千寻版返回纯数据槽位配置，full 版恒返回 null */
  resolveUpgradeSlot(slot: EditionUpgradeSlotId): EditionUpgradeSlotConfig | null
  attachTelemetryTag<T extends Record<string, unknown>>(payload: T): T & { edition: FireflyEdition }
}

function normalizeSettingCategoryId(categoryId: string): string {
  return categoryId.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

const policyCache = new Map<FireflyEdition, EditionPolicy>()

/**
 * 纯函数工厂：基于 `EDITION_MANIFEST` 构造不可变 `EditionPolicy`（单测优先使用，零全局状态污染）。
 */
export function createEditionPolicy(edition: FireflyEdition): EditionPolicy {
  const cached = policyCache.get(edition)
  if (cached) return cached

  const profile = EDITION_MANIFEST.editions[edition]
  const allowedPagesSet = new Set<string>(profile.allowedPages)
  const allowedSettingsSet = new Set<string>(profile.allowedGlobalSettings)
  const allowedTabsSet = new Set<string>(profile.allowedWorkspaceTabs)
  const hardIgnorePatterns = Object.freeze([...profile.hardIgnorePatterns])
  const identity = Object.freeze({ ...profile.identity })
  const bundledPlugins = Object.freeze(profile.bundledPlugins.map(p => Object.freeze({ ...p })))

  const policy: EditionPolicy = Object.freeze({
    edition,
    isSearchFree: edition === 'search_free',
    identity,
    bundledPlugins,
    hasCapability(capability: EditionCapabilityId): boolean {
      const value = (profile.capabilities as Record<string, boolean | undefined>)[capability]
      if (typeof value === 'boolean') return value
      // 未在清单声明的能力一律 fail-closed，避免拼写漂移或旧 ID 静默放行
      return false
    },
    isPageAllowed(pageId: string): boolean {
      if (edition === 'full') return true
      return allowedPagesSet.has(pageId)
    },
    isGlobalSettingAllowed(categoryId: string): boolean {
      if (edition === 'full') return true
      return allowedSettingsSet.has(normalizeSettingCategoryId(categoryId))
    },
    isWorkspaceTabAllowed(tabId: string): boolean {
      if (edition === 'full') return true
      return allowedTabsSet.has(tabId)
    },
    getSensitiveTagPolicy(): SensitiveTagLevelPolicy {
      return profile.quotas.sensitiveTagPolicy
    },
    getMaxWorkspaceCount(): number | null {
      return profile.quotas.maxWorkspaceCount
    },
    getVideoAnalysisCapSec(): number | null {
      return profile.quotas.videoAnalysisCapSec
    },
    getHardIgnorePatterns(): readonly string[] {
      return hardIgnorePatterns
    },
    resolveUpgradeSlot(slot: EditionUpgradeSlotId): EditionUpgradeSlotConfig | null {
      if (edition === 'full') return null
      const entry = profile.upgradeSlots[slot]
      return entry ? Object.freeze({ ...entry }) : null
    },
    attachTelemetryTag<T extends Record<string, unknown>>(
      payload: T
    ): T & { edition: FireflyEdition } {
      return { ...payload, edition }
    }
  })

  policyCache.set(edition, policy)
  return policy
}

/**
 * 按当前运行时解析结果获取对应不可变策略对象（按需读取，严禁在业务模块顶层缓存）。
 */
export function getEditionPolicy(): EditionPolicy {
  return createEditionPolicy(resolveEditionFromRuntime())
}

export function getEditionManifest(): EditionBundleManifest {
  return EDITION_MANIFEST
}
