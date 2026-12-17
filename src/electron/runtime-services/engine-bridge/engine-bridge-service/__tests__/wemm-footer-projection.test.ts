import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  WemmFooterProjection,
  WEMM_STALE_GRACE_MS,
  deriveRuntimeSlotState,
  type EngineSseWeMMSummary,
  type RuntimeSlotFooterPayload
} from '../wemm-footer-projection'
import { ENGINE_TOKEN_ENV_KEY, ENGINE_TOKEN_HEADER } from '../constants'

function makeSummary(overrides: Partial<EngineSseWeMMSummary> = {}): EngineSseWeMMSummary {
  return {
    engineBootId: 'boot-1',
    activeSlot: 'embed',
    arbiterPhase: 'serving',
    focusState: 'held',
    revision: 1,
    updatedAtMs: 1_000,
    ...overrides
  }
}

describe('WemmFooterProjection (Ticket 04)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('derives phase and slot from arbiterPhase, focusState, and errorCode', () => {
    expect(
      deriveRuntimeSlotState({
        activeSlot: 'embed',
        arbiterPhase: 'serving',
        focusState: 'held'
      })
    ).toEqual({ slot: 'wemm_embed', phase: 'serving' })

    expect(
      deriveRuntimeSlotState({
        activeSlot: 'video',
        arbiterPhase: 'idle',
        focusState: 'held'
      })
    ).toEqual({ slot: 'wemm_video', phase: 'starting' })

    expect(
      deriveRuntimeSlotState({
        activeSlot: 'embed',
        arbiterPhase: 'swapping',
        focusState: 'revoking',
        swappingTo: 'llm'
      })
    ).toEqual({ slot: 'wemm_embed', phase: 'swapping' })

    expect(
      deriveRuntimeSlotState({
        activeSlot: 'idle',
        arbiterPhase: 'serving',
        focusState: 'free'
      })
    ).toEqual({ slot: 'llm', phase: 'idle' })

    expect(
      deriveRuntimeSlotState({
        activeSlot: 'video',
        arbiterPhase: 'idle',
        focusState: 'quarantined',
        errorCode: 'WEMM_VRAM_EXHAUSTED'
      })
    ).toEqual({ slot: 'wemm_video', phase: 'error' })
  })

  it('drops stale frames from older SSE connection epochs', () => {
    const broadcasts: RuntimeSlotFooterPayload[] = []
    const proj = new WemmFooterProjection({
      now: () => 5_000,
      onBroadcast: p => broadcasts.push(p)
    })

    proj.bindConnectionEpoch(1)
    expect(proj.applySseSummary(1, makeSummary({ revision: 1 }))).toBe(true)
    expect(proj.getState().phase).toBe('serving')
    expect(proj.getState().projectionRevision).toBe(1)

    // 新连接接管后，旧连接残留帧必须被丢弃
    proj.bindConnectionEpoch(2)
    expect(proj.applySseSummary(1, makeSummary({ activeSlot: 'video', revision: 2 }))).toBe(false)
    expect(proj.getState().slot).toBe('wemm_embed')
    expect(proj.getState().projectionRevision).toBe(1)

    // 新连接帧正常接收
    expect(proj.applySseSummary(2, makeSummary({ activeSlot: 'video', revision: 1 }))).toBe(true)
    expect(proj.getState().slot).toBe('wemm_video')
    expect(proj.getState().projectionRevision).toBe(2)
    expect(broadcasts).toHaveLength(2)
  })

  it('keeps projectionRevision strictly monotonic across Engine restarts (engineBootId change)', () => {
    const proj = new WemmFooterProjection({ now: () => 10_000 })
    proj.bindConnectionEpoch(1)

    expect(proj.applySseSummary(1, makeSummary({ engineBootId: 'boot-A', revision: 42 }))).toBe(
      true
    )
    const rev1 = proj.getState().projectionRevision
    expect(rev1).toBe(1)

    // Engine 重启：engineBootId 变更且内部 revision 归零回到 1，projectionRevision 必须持续递增
    proj.bindConnectionEpoch(2)
    expect(
      proj.applySseSummary(
        2,
        makeSummary({ engineBootId: 'boot-B', activeSlot: 'video', revision: 1 })
      )
    ).toBe(true)
    expect(proj.getState().projectionRevision).toBe(2)
    expect(proj.getState().engineBootId).toBe('boot-B')
    expect(proj.getState().slot).toBe('wemm_video')
  })

  it('marks transient disconnect as stale for up to 20s and recovers via hydrateFromProfile', () => {
    const proj = new WemmFooterProjection({ now: () => 20_000 })
    proj.bindConnectionEpoch(1)
    proj.applySseSummary(1, makeSummary({ activeSlot: 'embed', arbiterPhase: 'serving' }))

    // 瞬态断连：保留上一稳定态并标记 stale
    expect(proj.markTransientDisconnect(1)).toBe(true)
    expect(proj.getState().connectionState).toBe('stale')
    expect(proj.getState().phase).toBe('serving')
    expect(proj.getState().slot).toBe('wemm_embed')

    // 10s 后重连水合恢复 live（未超时）
    vi.advanceTimersByTime(10_000)
    expect(proj.getState().connectionState).toBe('stale')

    proj.bindConnectionEpoch(2)
    expect(
      proj.hydrateFromProfile({
        engineBootId: 'boot-1',
        activeSlot: 'embed',
        arbiterPhase: 'serving',
        focusState: 'held'
      })
    ).toBe(true)
    expect(proj.getState().connectionState).toBe('live')
    expect(proj.getState().phase).toBe('serving')

    // 再过 30s 不应触发旧宽限超时
    vi.advanceTimersByTime(30_000)
    expect(proj.getState().phase).toBe('serving')
    proj.dispose()
  })

  it('resets to idle when stale grace (20s) expires or confirmed offline / 401 occurs', () => {
    const proj = new WemmFooterProjection({ now: () => 30_000 })
    proj.bindConnectionEpoch(1)
    proj.applySseSummary(1, makeSummary({ activeSlot: 'video', arbiterPhase: 'serving' }))

    proj.markTransientDisconnect(1)
    expect(proj.getState().connectionState).toBe('stale')

    vi.advanceTimersByTime(WEMM_STALE_GRACE_MS)
    expect(proj.getState().phase).toBe('idle')
    expect(proj.getState().slot).toBe('llm')
    expect(proj.getState().connectionState).toBe('live')

    // 确认离线 / stopping / hibernated / 401 均立即复位 idle
    proj.applySseSummary(
      1,
      makeSummary({ activeSlot: 'embed', arbiterPhase: 'serving', revision: 2 })
    )
    expect(proj.resetToIdle('stopping')).toBe(true)
    expect(proj.getState().phase).toBe('idle')

    proj.applySseSummary(
      1,
      makeSummary({ activeSlot: 'embed', arbiterPhase: 'serving', revision: 3 })
    )
    expect(proj.resetToIdle('unauthorized_401')).toBe(true)
    expect(proj.getState().phase).toBe('idle')

    proj.applySseSummary(
      1,
      makeSummary({ activeSlot: 'embed', arbiterPhase: 'serving', revision: 4 })
    )
    expect(proj.resetToIdle('hibernated')).toBe(true)
    expect(proj.getState().phase).toBe('idle')
    proj.dispose()
  })

  it('verifies FIREFLY_ENGINE_TOKEN zero-leak contract across preload and lifecycle sources', () => {
    const lifecycleSrc = fs.readFileSync(
      path.resolve(__dirname, '../engine-bridge-lifecycle.ts'),
      'utf8'
    )
    const preloadAiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../../preload/ai-engine.ts'),
      'utf8'
    )
    const baseSrc = fs.readFileSync(path.resolve(__dirname, '../engine-bridge-base.ts'), 'utf8')

    expect(ENGINE_TOKEN_ENV_KEY).toBe('FIREFLY_ENGINE_TOKEN')
    expect(ENGINE_TOKEN_HEADER).toBe('X-Firefly-Engine-Token')

    // 令牌经 env 注入，绝不出现在 spawnArgs 或 preload
    expect(lifecycleSrc).toContain('[ENGINE_TOKEN_ENV_KEY]: this.engineToken')
    expect(lifecycleSrc).not.toMatch(/spawnArgs[\s\S]{0,200}engineToken/)
    expect(preloadAiSrc).not.toContain('FIREFLY_ENGINE_TOKEN')
    expect(preloadAiSrc).not.toContain('X-Firefly-Engine-Token')
    expect(preloadAiSrc).not.toContain('engineToken')
    expect(baseSrc).toContain('crypto.randomBytes(32)')
  })

  it('enforces external unmanaged host (managed===false) takeover contract in lifecycle', () => {
    const lifecycleSrc = fs.readFileSync(
      path.resolve(__dirname, '../engine-bridge-lifecycle.ts'),
      'utf8'
    )
    // 必须调用 shutdown() + 有界轮询 + start()，严禁对外部宿主调用空操作 stop()
    const startIdx = lifecycleSrc.indexOf('public async ensureManagedTokenHost(')
    expect(startIdx).toBeGreaterThan(-1)
    const fnBody = lifecycleSrc.slice(startIdx)
    expect(fnBody).toContain("status.status === 'processing'")
    expect(fnBody).toContain('await this.shutdown()')
    expect(fnBody).toContain('await this.healthCheck({ recordFailure: false })')
    expect(fnBody).toContain('await this.start()')
    expect(fnBody).not.toContain('this.stop()')
  })

  it('binds connectionEpoch before first SSE frame so pre-first-frame disconnect triggers stale + 20s timeout reset', () => {
    const proj = new WemmFooterProjection({ now: () => 40_000 })
    proj.bindConnectionEpoch(1)
    proj.applySseSummary(1, makeSummary({ activeSlot: 'embed', arbiterPhase: 'serving' }))
    expect(proj.getState().phase).toBe('serving')

    // 模拟重连启动（递增 connectionEpoch=2 并立即绑定），但在收到首帧前即断连
    proj.bindConnectionEpoch(2)
    expect(proj.markTransientDisconnect(2)).toBe(true)
    expect(proj.getState().connectionState).toBe('stale')
    expect(proj.getState().phase).toBe('serving')

    // 20s 宽限到期自动复位 idle
    vi.advanceTimersByTime(WEMM_STALE_GRACE_MS)
    expect(proj.getState().phase).toBe('idle')
    expect(proj.getState().slot).toBe('llm')
    expect(proj.getState().connectionState).toBe('live')

    // 源码契约：ensureEventStream / kickEventStreamReconnect 递增后立即 bindConnectionEpoch，
    // connectOnce 遇 401 返回 unauthorized 并在 runStreamLoop 立即复位 idle，stopService 复位 stop
    const streamSrc = fs.readFileSync(path.resolve(__dirname, '../engine-bridge-stream.ts'), 'utf8')
    const lifecycleSrc = fs.readFileSync(
      path.resolve(__dirname, '../engine-bridge-lifecycle.ts'),
      'utf8'
    )
    expect(streamSrc).toMatch(
      /const myEpoch = \+\+this\.connectionEpoch\s+this\.wemmFooterProjection\.bindConnectionEpoch\(myEpoch\)/
    )
    expect(streamSrc).toContain("return 'unauthorized'")
    expect(streamSrc).toContain("this.wemmFooterProjection.resetToIdle('unauthorized_401')")
    expect(lifecycleSrc).toContain("this.wemmFooterProjection.resetToIdle('stop')")
    proj.dispose()
  })
})
