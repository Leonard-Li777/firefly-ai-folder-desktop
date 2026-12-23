/**
 * 持久序号引导徽标顺序跳动调度器（单窗口全局 SSOT）
 *
 * 规则：
 * 1. 所有当前在视口内可见的 badge 实例注册进入队列，按 step 升序排列（同 step 按 id / 注册序稳定排序）。
 * 2. 多个徽标同时可见时，按顺序轮流跳动（每个槽位 BADGE_BOUNCE_SLOT_MS），形成清晰的 1 -> 2 -> 3 操作引导节奏。
 * 3. 若某个徽标被点击关闭或隐藏，立即从队列注销并无缝跳过其动画时间（若恰好轮到它，立刻切到下一个），不留空窗。
 * 4. 当仅剩 1 个可见徽标时，该徽标持续高亮跳动，无需等待空槽位。
 */

export const BADGE_BOUNCE_SLOT_MS = 680

export interface ActiveBadgeEntry {
  instanceId: string
  tooltipId: string
  step: number
  order: number
}

export interface BadgeBounceSnapshot {
  activeInstanceId: string | null
  activeCount: number
}

const activeEntries = new Map<string, ActiveBadgeEntry>()
const listeners = new Set<() => void>()

let nextOrder = 0
let currentActiveId: string | null = null
let hasTickedOnce = false
let slotTimer: ReturnType<typeof setTimeout> | null = null
let cachedSnapshot: BadgeBounceSnapshot = {
  activeInstanceId: null,
  activeCount: 0
}

function getSortedEntries(): ActiveBadgeEntry[] {
  return Array.from(activeEntries.values()).sort((a, b) => {
    if (a.step !== b.step) return a.step - b.step
    if (a.tooltipId !== b.tooltipId) return a.tooltipId.localeCompare(b.tooltipId)
    return a.order - b.order
  })
}

function updateSnapshotAndNotify(): void {
  const count = activeEntries.size
  if (
    cachedSnapshot.activeInstanceId === currentActiveId &&
    cachedSnapshot.activeCount === count
  ) {
    return
  }
  cachedSnapshot = {
    activeInstanceId: currentActiveId,
    activeCount: count
  }
  listeners.forEach(fn => fn())
}

function clearSlotTimer(): void {
  if (slotTimer !== null) {
    clearTimeout(slotTimer)
    slotTimer = null
  }
}

function scheduleNextTick(): void {
  clearSlotTimer()
  if (activeEntries.size <= 1) {
    return
  }
  slotTimer = setTimeout(() => {
    slotTimer = null
    advanceToNext()
  }, BADGE_BOUNCE_SLOT_MS)
}

function advanceToNext(): void {
  const sorted = getSortedEntries()
  if (sorted.length === 0) {
    currentActiveId = null
    hasTickedOnce = false
    clearSlotTimer()
    updateSnapshotAndNotify()
    return
  }
  if (sorted.length === 1) {
    currentActiveId = sorted[0].instanceId
    clearSlotTimer()
    updateSnapshotAndNotify()
    return
  }
  hasTickedOnce = true
  const currentIdx = sorted.findIndex(e => e.instanceId === currentActiveId)
  const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % sorted.length : 0
  currentActiveId = sorted[nextIdx].instanceId
  updateSnapshotAndNotify()
  scheduleNextTick()
}

/** 注册当前可见的 badge 实例（幂等更新） */
export function registerActiveBadge(instanceId: string, tooltipId: string, step: number): void {
  const existing = activeEntries.get(instanceId)
  const hadMultiple = activeEntries.size > 1
  if (existing) {
    if (existing.tooltipId === tooltipId && existing.step === step) {
      return
    }
    existing.tooltipId = tooltipId
    existing.step = step
  } else {
    activeEntries.set(instanceId, {
      instanceId,
      tooltipId,
      step,
      order: nextOrder++
    })
  }

  const sorted = getSortedEntries()
  // 首轮尚未切换过槽位时，始终从最小 step 开始起跳，不受组件挂载先后影响
  if (!hasTickedOnce || !currentActiveId || !activeEntries.has(currentActiveId)) {
    currentActiveId = sorted[0]?.instanceId ?? null
  }

  updateSnapshotAndNotify()

  // 从 0/1 个变为 >= 2 个时立即启动顺序轮播计时器
  if (sorted.length > 1 && (!hadMultiple || slotTimer === null)) {
    scheduleNextTick()
  } else if (sorted.length <= 1) {
    clearSlotTimer()
  }
}

/** 注销已关闭或不可见的 badge 实例，并立即跳过其动画时间 */
export function unregisterActiveBadge(instanceId: string): void {
  if (!activeEntries.has(instanceId)) return

  const sortedBefore = getSortedEntries()
  const removedIdx = sortedBefore.findIndex(e => e.instanceId === instanceId)
  const wasActive = currentActiveId === instanceId

  activeEntries.delete(instanceId)
  const sortedAfter = getSortedEntries()

  if (sortedAfter.length === 0) {
    currentActiveId = null
    hasTickedOnce = false
    clearSlotTimer()
    updateSnapshotAndNotify()
    return
  }

  if (sortedAfter.length === 1) {
    currentActiveId = sortedAfter[0].instanceId
    clearSlotTimer()
    updateSnapshotAndNotify()
    return
  }

  if (wasActive) {
    // 当前正在跳动的徽标被关闭：立即无缝切到下一顺位（跳过剩余动画时间）
    const nextIdx = removedIdx >= 0 ? removedIdx % sortedAfter.length : 0
    currentActiveId = sortedAfter[nextIdx].instanceId
    updateSnapshotAndNotify()
    scheduleNextTick()
  } else {
    // 非当前跳动徽标被关闭：仅更新计数，下一拍自然跳过它
    updateSnapshotAndNotify()
  }
}

export function subscribeBadgeBounce(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getBadgeBounceSnapshot(): BadgeBounceSnapshot {
  return cachedSnapshot
}

/** 测试用：彻底清空调度器状态 */
export function resetBadgeBounceScheduler(): void {
  clearSlotTimer()
  activeEntries.clear()
  currentActiveId = null
  hasTickedOnce = false
  nextOrder = 0
  cachedSnapshot = {
    activeInstanceId: null,
    activeCount: 0
  }
  listeners.forEach(fn => fn())
}
