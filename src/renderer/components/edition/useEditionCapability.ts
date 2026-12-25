import {
  getEditionPolicy,
  type EditionCapabilityId,
  type EditionPolicy
} from '../../../shared/edition/index'

/**
 * 读取当前版本策略对象（按需获取，绝不在模块顶层缓存）。
 */
export function useEditionPolicy(): EditionPolicy {
  return getEditionPolicy()
}

/**
 * 声明式检查当前版本是否具备指定能力。
 * search_free 未声明项严格 fail-closed 返回 false。
 */
export function useEditionCapability(capability: EditionCapabilityId): boolean {
  return getEditionPolicy().hasCapability(capability)
}
