/**
 * 影音增强运行态独立 Store（Pull + Push 水合）(Spec v1.11.1 §2.3 / Ticket 06)
 *
 * 职责边界：
 * - 彻底隔离于 `engine-store.ts`，严禁触碰 `EngineSetupStateUI` 或 `FooterNoticeBanner`；
 * - 首帧通过 `runtime-slot:get-footer-state` 水合，持续监听 `runtime-slot:footer-state`，
 *   严格按主进程单调 `projectionRevision` 丢弃乱序旧帧；
 * - 按本机观测时钟记录每个新 `errorSeq` 的首次出现时间戳 `observedAtMs`，
 *   以 O(1) 标量 `(engineBootId, lastConsumedErrorSeq)` 维护已消费上限，`engineBootId` 变更即清零；
 * - 窗口恢复可见时刷新 `visibilityTickMs` 触发 15s TTL 重算。
 */

import { create } from 'zustand'
import type {
  RuntimeSlotFooterPayload,
  RuntimeSlotId
} from '../../electron/runtime-services/engine-bridge/engine-bridge-service/wemm-footer-projection'

export interface WemmErrorObservation {
  errorSeq: number
  observedAtMs: number
}

export interface WemmRuntimeStoreState {
  payload: RuntimeSlotFooterPayload | null
  engineBootId: string
  lastConsumedErrorSeq: number
  lastLlmInteractionAtMs: number
  errorObservedBySlot: Partial<Record<RuntimeSlotId, WemmErrorObservation>>
  visibilityTickMs: number

  applyPayload: (next: RuntimeSlotFooterPayload, nowMs?: number) => void
  markLlmInteraction: (nowMs?: number) => void
  consumeSlotError: (slotId: RuntimeSlotId) => void
  bumpVisibilityTick: (nowMs?: number) => void
  subscribe: () => () => void
  resetForTest: () => void
}

function getPayloadErrorSeq(payload: RuntimeSlotFooterPayload | null): number {
  if (!payload || typeof payload.errorSeq !== 'number') return 0
  return payload.errorSeq
}

const INITIAL_STATE = {
  payload: null as RuntimeSlotFooterPayload | null,
  engineBootId: '',
  lastConsumedErrorSeq: 0,
  lastLlmInteractionAtMs: 0,
  errorObservedBySlot: {} as Partial<Record<RuntimeSlotId, WemmErrorObservation>>,
  visibilityTickMs: 0
}

let activeSubscriberCount = 0
let activeTeardown: (() => void) | null = null

export const useWemmRuntimeStore = create<WemmRuntimeStoreState>((set, get) => ({
  ...INITIAL_STATE,

  applyPayload: (next, nowMs = Date.now()) => {
    const prev = get()
    if (prev.payload !== null && next.projectionRevision <= prev.payload.projectionRevision) {
      return
    }

    const bootChanged =
      Boolean(next.engineBootId) &&
      Boolean(prev.engineBootId) &&
      next.engineBootId !== prev.engineBootId

    const nextEngineBootId = next.engineBootId || prev.engineBootId
    const nextLastConsumed = bootChanged ? 0 : prev.lastConsumedErrorSeq
    const nextObserved: Partial<Record<RuntimeSlotId, WemmErrorObservation>> = bootChanged
      ? {}
      : { ...prev.errorObservedBySlot }

    if (next.phase === 'error' && typeof next.errorSeq === 'number' && next.errorSeq > 0) {
      const existing = nextObserved[next.slot]
      if (!existing || existing.errorSeq !== next.errorSeq) {
        nextObserved[next.slot] = { errorSeq: next.errorSeq, observedAtMs: nowMs }
      }
    } else if (next.phase !== 'error') {
      delete nextObserved[next.slot]
    }

    set({
      payload: next,
      engineBootId: nextEngineBootId,
      lastConsumedErrorSeq: nextLastConsumed,
      errorObservedBySlot: nextObserved
    })
  },

  markLlmInteraction: (nowMs = Date.now()) => {
    const prev = get()
    const maxSeq = getPayloadErrorSeq(prev.payload)
    set({
      lastLlmInteractionAtMs: nowMs,
      lastConsumedErrorSeq: Math.max(prev.lastConsumedErrorSeq, maxSeq)
    })
  },

  consumeSlotError: slotId => {
    const prev = get()
    const observedSeq = prev.errorObservedBySlot[slotId]?.errorSeq ?? 0
    const payloadSeq =
      prev.payload?.slot === slotId && typeof prev.payload.errorSeq === 'number'
        ? prev.payload.errorSeq
        : 0
    const slotSeq = Math.max(observedSeq, payloadSeq)
    const hasObserved = Object.prototype.hasOwnProperty.call(prev.errorObservedBySlot, slotId)
    if (slotSeq <= prev.lastConsumedErrorSeq && !hasObserved) return
    const nextObserved = hasObserved
      ? { ...prev.errorObservedBySlot }
      : prev.errorObservedBySlot
    if (hasObserved) {
      delete nextObserved[slotId]
    }
    set({
      lastConsumedErrorSeq: Math.max(prev.lastConsumedErrorSeq, slotSeq),
      errorObservedBySlot: nextObserved
    })
  },

  bumpVisibilityTick: (nowMs = Date.now()) => {
    set({ visibilityTickMs: nowMs })
  },

  subscribe: () => {
    activeSubscriberCount += 1
    if (activeSubscriberCount === 1 && typeof window !== 'undefined') {
      let disposed = false
      const bridge = (window as any).electronAPI?.runtimeSlot
      let unsubIpc: (() => void) | null = null
      if (bridge && typeof bridge.onFooterStateChanged === 'function') {
        unsubIpc = bridge.onFooterStateChanged((payload: RuntimeSlotFooterPayload) => {
          if (!disposed && payload && typeof payload.projectionRevision === 'number') {
            get().applyPayload(payload)
          }
        })
      }
      if (bridge && typeof bridge.getFooterState === 'function') {
        void bridge
          .getFooterState()
          .then((payload: RuntimeSlotFooterPayload | null) => {
            if (!disposed && payload && typeof payload.projectionRevision === 'number') {
              get().applyPayload(payload)
            }
          })
          .catch(() => {})
      }

      const handleVisibility = () => {
        if (
          !disposed &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible'
        ) {
          get().bumpVisibilityTick()
        }
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibility)
      }

      activeTeardown = () => {
        disposed = true
        unsubIpc?.()
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibility)
        }
      }
    }

    let released = false
    return () => {
      if (released) return
      released = true
      activeSubscriberCount = Math.max(0, activeSubscriberCount - 1)
      if (activeSubscriberCount === 0 && activeTeardown) {
        activeTeardown()
        activeTeardown = null
      }
    }
  },

  resetForTest: () => {
    activeTeardown?.()
    activeTeardown = null
    activeSubscriberCount = 0
    set({ ...INITIAL_STATE })
  }
}))
