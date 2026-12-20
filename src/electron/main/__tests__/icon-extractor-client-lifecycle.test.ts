import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { IconExtractorClient } from '../icon-extractor-client'

type FakeChild = EventEmitter & {
  connected: boolean
  send: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}

function createFakeFork() {
  let lastChild: FakeChild | null = null
  const forkFn = vi.fn(() => {
    const child = new EventEmitter() as FakeChild
    child.connected = true
    child.send = vi.fn()
    child.kill = vi.fn()
    lastChild = child
    return child
  })
  return { forkFn, getChild: () => lastChild }
}

describe('Ticket 02: IconExtractorClient readyReject 与 onReady 监听器清理', () => {
  it('onReady 触发后移除 child 上的 onFail error/exit 监听器，无监听器泄漏', async () => {
    const { forkFn, getChild } = createFakeFork()
    const client = new IconExtractorClient(forkFn as any)
    const readyPromise = (client as any).ensureChildReady()

    const child = getChild()
    expect(child).not.toBeNull()
    // 握手前：spawnChild 的永久监听 + ensureChildReady 的 once('error'/'exit', onFail)
    expect(child!.listenerCount('error')).toBe(2)
    expect(child!.listenerCount('exit')).toBe(2)

    child!.emit('message', { id: -1, ready: true })
    await expect(readyPromise).resolves.toBeUndefined()

    // 握手成功后：onFail 必须被 removeListener 清理，仅保留 spawnChild 的 1 个永久监听器
    expect(child!.listenerCount('error')).toBe(1)
    expect(child!.listenerCount('exit')).toBe(1)

    client.dispose()
  })

  it('handleChildGone 触发独立 readyReject 使 ensureChildReady 明确拒绝（而非误判成功）', async () => {
    const { forkFn, getChild } = createFakeFork()
    const client = new IconExtractorClient(forkFn as any)
    const readyPromise = (client as any).ensureChildReady()

    expect(getChild()).not.toBeNull()
    ;(client as any).handleChildGone()

    await expect(readyPromise).rejects.toThrow('icon-extractor 子进程已退出')
    expect((client as any).readyResolve).toBeNull()
    expect((client as any).readyReject).toBeNull()
  })
})
