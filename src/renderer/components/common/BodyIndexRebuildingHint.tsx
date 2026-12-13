import React, { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { t } from '@app/languages'

const POLL_INTERVAL_MS = 4000

// 模块级单例轮询状态，避免 Keep-Alive 多视图同时挂载多个 DirectoryHeader 造成重复轮询
const subscribers = new Set<(rebuilding: boolean) => void>()
let currentRebuilding = false
let pollTimer: ReturnType<typeof setTimeout> | null = null
let isPollingInFlight = false

function notifySubscribers(next: boolean): void {
  if (currentRebuilding === next) return
  currentRebuilding = next
  for (const listener of subscribers) {
    listener(next)
  }
}

function stopSharedPoll(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

async function pollBodyIndexReady(): Promise<void> {
  if (isPollingInFlight || subscribers.size === 0) return
  const getBodyIndexReady = window.electronAPI?.database?.getBodyIndexReady
  if (typeof getBodyIndexReady !== 'function') {
    notifySubscribers(false)
    stopSharedPoll()
    return
  }

  isPollingInFlight = true
  try {
    const result = await getBodyIndexReady()
    if (subscribers.size === 0) return

    if (result && 'ok' in result && result.ok === false) {
      // 隔离或未就绪门控态立即停表，避免空转
      notifySubscribers(false)
      stopSharedPoll()
      return
    }

    if (result && 'bodyIndexReady' in result && result.bodyIndexReady === false) {
      notifySubscribers(true)
      stopSharedPoll()
      pollTimer = setTimeout(() => {
        void pollBodyIndexReady()
      }, POLL_INTERVAL_MS)
    } else {
      notifySubscribers(false)
      stopSharedPoll()
    }
  } catch {
    if (subscribers.size > 0) {
      notifySubscribers(false)
    }
    stopSharedPoll()
  } finally {
    isPollingInFlight = false
  }
}

/** 仅用于单元测试重置模块级轮询状态 */
export function __resetBodyIndexPollerForTest(): void {
  stopSharedPoll()
  subscribers.clear()
  currentRebuilding = false
  isPollingInFlight = false
}

/**
 * 搜索区正文索引后台重建轻提示（Spec §2.2 / Ticket 06）。
 *
 * 仅在主进程报告 `bodyIndexReady === false` 时非阻塞展示，
 * 待后台补建就绪后自动隐藏并停止轮询；多 Keep-Alive 实例共享单一轮询定时器。
 */
export const BodyIndexRebuildingHint: React.FC<{ className?: string }> = ({ className }) => {
  const [isRebuilding, setIsRebuilding] = useState(currentRebuilding)

  useEffect(() => {
    const listener = (next: boolean) => setIsRebuilding(next)
    const wasEmpty = subscribers.size === 0
    subscribers.add(listener)
    setIsRebuilding(currentRebuilding)

    if (wasEmpty) {
      void pollBodyIndexReady()
    }

    return () => {
      subscribers.delete(listener)
      if (subscribers.size === 0) {
        stopSharedPoll()
      }
    }
  }, [])

  if (!isRebuilding) return null

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="body-index-rebuilding-hint"
      className={
        className ??
        'flex items-center gap-1.5 px-2.5 py-1 text-xs text-muted-foreground bg-muted/60 border border-border/50 rounded-md'
      }
    >
      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-primary" />
      <span>{t('正在整理正文搜索索引，搜索结果将随进度自动补全')}</span>
    </div>
  )
}
