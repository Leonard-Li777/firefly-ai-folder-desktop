/**
 * Decision Super-Node & Three-Source Graph Smoothing CE 存根
 * （`@pro/decision/decision-super-node-and-graph-smoothing`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号与类型签名；
 * 开源社区版直接透传单文件独立路由结果，不执行 Super-Node 约束求解与直推图平滑。
 */

import type { MediaDomain } from '@firefly/shared'
import type { CanonicalFolderProfile } from '@runtime/ai/canonical-folder-profile'
import type {
  UniversalDecisionItemResult,
  UniversalDecisionTask
} from '@runtime/ai/universal-decision-router'

export interface TemporalGraphSmoothingConfig {
  enabled: boolean
  lambda?: number
  maxIterations?: number
  minSemanticCosine?: number
  protectAutoMinProb?: number
}

export interface SuperNodeUnitDescriptor {
  readonly unitId: number
  readonly memberFileIds: readonly number[]
  readonly isMixedUnit: boolean
  readonly mediaDomains: readonly string[]
  readonly topologyGateContext: {
    readonly mediaDomain: 'general' | MediaDomain
    readonly extension: string
  }
}

export interface SuperNodeAndGraphSmoothingOptions {
  folderProfilesById?: ReadonlyMap<string, CanonicalFolderProfile>
  userLockedFolderByFileId?: ReadonlyMap<number, string>
  rejectedFolderIdsByFileId?: ReadonlyMap<number, ReadonlySet<string>>
  purifiedVectorsByFileId?: ReadonlyMap<number, readonly number[]>
  graphSmoothing?: TemporalGraphSmoothingConfig
}

export function areCarrierDomainsMutuallyExclusive(domainA: string, domainB: string): boolean {
  if (!domainA || !domainB) return false
  if (domainA === domainB) return false
  if (domainA === 'general' || domainB === 'general') return false
  return true
}

export function buildImmutableUnitDescriptorMap(
  _tasks: readonly UniversalDecisionTask[]
): ReadonlyMap<number, SuperNodeUnitDescriptor> {
  return new Map()
}

export function isSingleMediaExclusiveFolder(profile: CanonicalFolderProfile | undefined): boolean {
  if (!profile) return false
  if (profile.isMixedIntent) return false
  if (profile.isSystemOrBinaryDedicated) return true
  if (profile.exclusiveCategoryCode) return true
  if (profile.softCarrierHints.length === 1) return true
  return false
}

export function solveSuperNodeUnits(
  _tasks: readonly UniversalDecisionTask[],
  results: readonly UniversalDecisionItemResult[],
  _options?: SuperNodeAndGraphSmoothingOptions
): {
  results: UniversalDecisionItemResult[]
  unitDescriptors: ReadonlyMap<number, SuperNodeUnitDescriptor>
} {
  return {
    results: results.map(r => ({ ...r, guardedAnswers: { ...r.guardedAnswers } })),
    unitDescriptors: new Map()
  }
}

export function applyThreeSourceGraphSmoothing(
  _tasks: readonly UniversalDecisionTask[],
  results: readonly UniversalDecisionItemResult[],
  _options?: SuperNodeAndGraphSmoothingOptions,
  _unitDescriptors?: ReadonlyMap<number, SuperNodeUnitDescriptor>
): UniversalDecisionItemResult[] {
  return results.map(r => ({ ...r, guardedAnswers: { ...r.guardedAnswers } }))
}
