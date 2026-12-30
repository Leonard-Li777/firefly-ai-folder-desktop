import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import Database from 'better-sqlite3'
import type { BilingualSubtitleCueView } from '@firefly/types'
import {
  FakeVramArbiter,
  MockAsrEngine,
  MockMtEngine,
  SubtitleCapabilityCalibrator
} from '@firefly/core-engine'
import { V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL } from '../../../runtime-services/database/database'
import { SubtitleRuntimeService } from '../../../runtime-services/ai/subtitle-runtime-service'
import {
  SUBTITLE_IPC_CHANNELS,
  registerSubtitleIPCHandlers,
  type IpcMainLike,
  type IpcSenderLike
} from '../index'
import {
  applySubtitleGapBridging,
  resolveActiveBilingualCue,
  wrapSubtitleLineNetflix
} from '../../../../renderer/components/subtitles/subtitle-display-utils'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      file_fingerprint TEXT,
      is_ignored INTEGER NOT NULL DEFAULT 0
    );
  `)
  db.exec(V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL)
  return db
}

function createFakeIpc() {
  const handlers = new Map<string, (event: { sender: IpcSenderLike }, ...args: any[]) => any>()
  const ipc: IpcMainLike = {
    handle: (ch, fn) => {
      handlers.set(ch, fn)
    },
    removeHandler: ch => {
      handlers.delete(ch)
    }
  }
  return { handlers, ipc }
}

function createFakeSender(id: number) {
  let destroyed = false
  const destroyListeners: Array<() => void> = []
  const sent: Array<{ channel: string; payload: unknown }> = []
  const sender: IpcSenderLike = {
    id,
    isDestroyed: () => destroyed,
    send: (channel, payload) => sent.push({ channel, payload }),
    once: (_ev, listener) => destroyListeners.push(listener)
  }
  return {
    sender,
    sent,
    destroy: () => {
      destroyed = true
      for (const fn of destroyListeners.splice(0)) fn()
    }
  }
}

describe('Ticket 06 — Electron IPC 闭环、webContents 自动 GC、渲染桥接与 i18n/黑话零违规 (AC-8 / AC-9)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createInMemoryDb()
  })

  afterEach(() => {
    db.close()
  })

  it('全部 11 条 IPC 通道注册完整，且 webContents 销毁后 P0 会话与租约 100% 自动回收', async () => {
    const arbiter = new FakeVramArbiter()
    const svc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine({ detectedLang: 'en' }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      vramArbiter: arbiter
    })

    const { handlers, ipc } = createFakeIpc()
    const reg = registerSubtitleIPCHandlers({ ipc, getService: () => svc })

    for (const ch of SUBTITLE_IPC_CHANNELS) {
      expect(handlers.has(ch), `缺少 IPC 通道 ${ch}`).toBe(true)
    }

    const fakeWin = createFakeSender(42)
    const startRes = await handlers.get('subtitle:start-session')!(
      { sender: fakeWin.sender },
      {
        workspaceId: 1,
        fileFingerprint: 'fp_gc',
        filePath: 'D:\\gc.mp4',
        tgtLang: 'zh-CN',
        bilingualMode: true,
        playheadMs: 0
      }
    )
    expect(startRes.sessionEpoch).toBeGreaterThan(0)
    expect(svc.isSubtitleForegroundActive()).toBe(true)
    expect(arbiter.getActiveHolder()).not.toBeNull()

    // Seek 递增 sessionEpoch
    const seekRes = await handlers.get('subtitle:seek')!(
      { sender: fakeWin.sender },
      { sessionId: startRes.sessionId, positionMs: 15_000 }
    )
    expect(seekRes.sessionEpoch).toBeGreaterThan(startRes.sessionEpoch)

    // 模拟窗口关闭/崩溃触发 webContents destroyed
    fakeWin.destroy()
    await new Promise(r => setTimeout(r, 20))

    expect(svc.isSubtitleForegroundActive()).toBe(false)
    expect(arbiter.getActiveHolder()).toBeNull()
    reg.unregister()
  })

  it('AC-9: capability_limited 弹窗确认后以 P1_USER_IMMEDIATE 插队；模型缺失/损坏/缺辅助文件绝不入队', async () => {
    // 1. capability_limited -> needsUserPromptForQueue = true，确认后 P1 入队
    const modeCSvc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine(),
      mtEngine: new MockMtEngine()
    })
    modeCSvc.calibrator.forceModeC('capability_limited')

    const startCap = await modeCSvc.startSession(1, {
      workspaceId: 1,
      fileFingerprint: 'fp_cap_lim',
      filePath: 'D:\\cap.mp4',
      tgtLang: 'zh-CN',
      bilingualMode: true
    })
    expect(startCap.executionMode).toBe('MODE_C')
    expect(startCap.modeCReason).toBe('capability_limited')
    expect(startCap.needsUserPromptForQueue).toBe(true)

    const enqRes = await modeCSvc.enqueueImmediate({
      workspaceId: 1,
      fileFingerprint: 'fp_cap_lim',
      sourceKey: startCap.sourceKey,
      tgtLang: 'zh-CN',
      triggerSource: 'playback_prompt',
      playheadMs: 12_000
    })
    expect('job' in enqRes).toBe(true)
    if ('job' in enqRes) {
      expect(enqRes.job.priority).toBe('P1_USER_IMMEDIATE')
    }

    // 2. 模型缺失 / 损坏 / 缺辅助文件 / 下载中 -> 绝不弹窗入队且 enqueueImmediate 被拦截
    for (const readiness of [
      'model_missing',
      'model_downloading',
      'model_corrupted',
      'model_aux_file_missing'
    ] as const) {
      const brokenMt = new MockMtEngine({
        healthStatus: { state: 'stopped', modelId: 'hy-mt3-1.8b', modelReadiness: readiness }
      })
      const brokenSvc = new SubtitleRuntimeService({
        db,
        asrEngine: new MockAsrEngine(),
        mtEngine: brokenMt
      })
      const res = await brokenSvc.startSession(2, {
        workspaceId: 1,
        fileFingerprint: `fp_${readiness}`,
        filePath: 'D:\\broken.mp4',
        tgtLang: 'zh-CN',
        bilingualMode: true
      })
      expect(res.modelReadiness).toBe(readiness)
      expect(res.needsUserPromptForQueue).toBe(false)

      const blocked = await brokenSvc.enqueueImmediate({
        workspaceId: 1,
        fileFingerprint: `fp_${readiness}`,
        sourceKey: res.sourceKey,
        tgtLang: 'zh-CN',
        triggerSource: 'playback_prompt'
      })
      expect('blockedReason' in blocked && blocked.blockedReason).toBe(readiness)
    }
  })

  it('AC-8: 间隙桥接仅作用于 80ms<gap<500ms 且非 timingEdited/userEdited，静音 ≥2.5s 才回退摘要，Netflix 折行合规', () => {
    const mkCue = (
      cueId: string,
      startMs: number,
      endMs: number,
      extra?: Partial<BilingualSubtitleCueView>
    ): BilingualSubtitleCueView => ({
      cueId,
      startMs,
      endMs,
      srcText: 'src',
      srcState: 'FINAL',
      tgtText: '译文',
      trStatus: 'TRANSLATED',
      userEdited: false,
      timingEdited: false,
      needsReview: false,
      revision: 1,
      ...extra
    })

    const cues = [
      mkCue('a', 0, 2000), // gap to b = 300ms -> 应桥接至 2299ms (< 2300ms)
      mkCue('b', 2300, 4000, { timingEdited: true }), // gap to c = 300ms 但 timingEdited -> 豁免
      mkCue('c', 4300, 6000), // gap to d = 80ms (边界不满足 > 80ms) -> 不桥接
      mkCue('d', 6080, 8000), // gap to e = 500ms (边界不满足 < 500ms) -> 不桥接
      mkCue('e', 8500, 15300), // duration=6800ms, gap to f=400ms -> 桥接上限 <= 7000ms (15500)
      mkCue('f', 15700, 17000),
      mkCue('g', 20000, 22000) // f 到 g 间隔 3000ms (>= 2.5s)
    ]

    const bridged = applySubtitleGapBridging(cues)
    expect(bridged[0].wasBridged).toBe(true)
    expect(bridged[0].displayEndMs).toBeGreaterThanOrEqual(2000)
    expect(bridged[0].displayEndMs).toBeLessThan(2300)

    expect(bridged[1].wasBridged).toBe(false)
    expect(bridged[1].displayEndMs).toBe(4000)

    expect(bridged[2].wasBridged).toBe(false)
    expect(bridged[3].wasBridged).toBe(false)

    expect(bridged[4].wasBridged).toBe(true)
    expect(bridged[4].displayEndMs - bridged[4].displayStartMs).toBeLessThanOrEqual(7000)

    // 静音 < 2.5s (d->e 仅 500ms) 不回退摘要
    const shortSilence = resolveActiveBilingualCue({
      cues: bridged,
      currentTimeSec: 8.2,
      summaryText: '画面摘要'
    })
    expect(shortSilence.kind).toBe('silence_hold')

    // 静音 >= 2.5s (f->g 为 3.0s) 回退摘要
    const longSilence = resolveActiveBilingualCue({
      cues: bridged,
      currentTimeSec: 18.0,
      summaryText: '画面摘要'
    })
    expect(longSilence.kind).toBe('summary')

    // Netflix 折行约束：简中 ≤ 16 字/行，拉丁 ≤ 42 字符/行
    const zhLines = wrapSubtitleLineNetflix(
      '这是一段超过十六个字需要自动优雅折行的中文字幕内容测试'
    )
    expect(zhLines.length).toBe(2)
    expect(zhLines[0].length).toBeLessThanOrEqual(16)
    expect(zhLines[1].length).toBeLessThanOrEqual(16)

    const enLines = wrapSubtitleLineNetflix(
      'This is a significantly longer English subtitle sentence that must wrap cleanly under forty two characters per line.'
    )
    expect(enLines.length).toBe(2)
    expect(enLines[0].length).toBeLessThanOrEqual(42)
    expect(enLines[1].length).toBeLessThanOrEqual(42)
  })

  it('destroyed webContents 在 subtitle:start-session 中提前退出，不调用 startSession 且不泄露租约', async () => {
    const arbiter = new FakeVramArbiter()
    const svc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine({ detectedLang: 'en' }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      vramArbiter: arbiter
    })
    const startSpy = vi.spyOn(svc, 'startSession')

    const { handlers, ipc } = createFakeIpc()
    const reg = registerSubtitleIPCHandlers({ ipc, getService: () => svc })

    const deadWin = createFakeSender(99)
    deadWin.destroy()

    const res = await handlers.get('subtitle:start-session')!(
      { sender: deadWin.sender },
      {
        workspaceId: 1,
        fileFingerprint: 'fp_dead',
        filePath: 'D:\\dead.mp4',
        tgtLang: 'zh-CN',
        bilingualMode: true,
        playheadMs: 0
      }
    )

    expect(res).toEqual({ cancelled: true, error: 'SENDER_DESTROYED' })
    expect(startSpy).not.toHaveBeenCalled()
    expect(svc.isSubtitleForegroundActive()).toBe(false)
    expect(arbiter.getActiveHolder()).toBeNull()
    reg.unregister()
  })

  it('跨窗口越权 stop-session / seek 被拒绝，且非法入参被运行时校验拦截', async () => {
    const arbiter = new FakeVramArbiter()
    const svc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine({ detectedLang: 'en' }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      vramArbiter: arbiter
    })

    const { handlers, ipc } = createFakeIpc()
    const reg = registerSubtitleIPCHandlers({ ipc, getService: () => svc })

    const winA = createFakeSender(101)
    const winB = createFakeSender(202)

    const startRes = await handlers.get('subtitle:start-session')!(
      { sender: winA.sender },
      {
        workspaceId: 1,
        fileFingerprint: 'fp_own',
        filePath: 'D:\\own.mp4',
        tgtLang: 'zh-CN',
        bilingualMode: true,
        playheadMs: 0
      }
    )

    // 跨窗口 seek / stop 被拒绝
    await expect(
      handlers.get('subtitle:seek')!(
        { sender: winB.sender },
        { sessionId: startRes.sessionId, positionMs: 5_000 }
      )
    ).rejects.toThrow(/Unauthorized/)

    await expect(
      handlers.get('subtitle:stop-session')!(
        { sender: winB.sender },
        { sessionId: startRes.sessionId }
      )
    ).rejects.toThrow(/Unauthorized/)

    // 原窗口正常 stop
    const stopRes = await handlers.get('subtitle:stop-session')!(
      { sender: winA.sender },
      { sessionId: startRes.sessionId }
    )
    expect(stopRes).toEqual({ success: true })

    // 非法 payload 校验拦截
    await expect(
      handlers.get('subtitle:probe-tracks')!(
        { sender: winA.sender },
        { workspaceId: 1, fileFingerprint: '', filePath: 'D:\\x.mp4' }
      )
    ).rejects.toThrow(/fileFingerprint/)

    await expect(
      handlers.get('subtitle:seek')!(
        { sender: winA.sender },
        { sessionId: 'sid_1', positionMs: Number.NaN }
      )
    ).rejects.toThrow(/positionMs/)

    await expect(
      handlers.get('subtitle:set-auto-bg-extract')!({ sender: winA.sender }, { enabled: 'yes' })
    ).rejects.toThrow(/enabled/)

    await expect(
      handlers.get('subtitle:control-queue')!(
        { sender: winA.sender },
        { action: 'pause', applyToAll: false, jobId: '' }
      )
    ).rejects.toThrow(/jobId/)

    reg.unregister()
  })

  it('前端文案与 i18n 静态审计: 零工程黑话、零动态 t() 入参', () => {
    const uiFiles = [
      path.resolve(__dirname, '../../../../renderer/components/subtitles/SubtitleModeCPrompt.tsx'),
      path.resolve(
        __dirname,
        '../../../../renderer/components/subtitles/SubtitleExtractionQueueTab.tsx'
      )
    ]

    const forbiddenJargon = /\b(RTF|TTFT|VAD|GGUF|llama-server|Mode\s+[ABC])\b/i
    const dynamicTCall = /\bt\(\s*(?!['"`])/g

    for (const file of uiFiles) {
      const src = fs.readFileSync(file, 'utf8')
      // 检查所有 t('...') 字符串字面量内不含工程黑话
      const literalMatches = [...src.matchAll(/\bt\(\s*(['"])([\s\S]*?)\1/g)]
      expect(literalMatches.length).toBeGreaterThan(0)
      for (const m of literalMatches) {
        expect(forbiddenJargon.test(m[2]), `${path.basename(file)} 含工程黑话: ${m[2]}`).toBe(false)
      }
      // 严禁动态变量传入 t(...)
      const strippedComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(dynamicTCall.test(strippedComments), `${path.basename(file)} 存在动态 t() 调用`).toBe(
        false
      )
    }
  })

  it('startSession 启动后自动泵送窗口并推送双语 cue-patch，stopSession 后立即停止', async () => {
    const patches: Array<{ windowId: number; cueCount: number; firstTgt: string }> = []
    const svc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine({ detectedLang: 'en', delayMs: 5 }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      resolveVideoDurationMs: async () => 20_000,
      broadcaster: {
        sendCuePatch: (windowId, event) => {
          patches.push({
            windowId,
            cueCount: event.cues.length,
            firstTgt: event.cues[0]?.tgtText ?? ''
          })
        },
        broadcastJobProgress: () => {},
        broadcastJobRemoved: () => {}
      }
    })

    const res = await svc.startSession(99, {
      workspaceId: 1,
      fileFingerprint: 'fp_auto_pump',
      filePath: 'D:\\auto-pump.mp4',
      tgtLang: 'zh-CN',
      bilingualMode: true,
      playheadMs: 0
    })
    expect(res.sessionId).toBeTruthy()

    await new Promise(r => setTimeout(r, 80))
    expect(patches.length).toBeGreaterThan(0)
    expect(patches[0].windowId).toBe(99)
    expect(patches[0].cueCount).toBeGreaterThan(0)
    expect(patches[0].firstTgt).toContain('[zh-CN]')

    await svc.stopSession({ sessionId: res.sessionId })
    expect(svc.isSubtitleForegroundActive()).toBe(false)
  })

  it('快速切换视频时旧会话 stopSession 不会中断已在途的新视频 startSession', async () => {
    let resolveDurationB: ((ms: number) => void) | null = null
    const svc = new SubtitleRuntimeService({
      db,
      asrEngine: new MockAsrEngine({ detectedLang: 'en', delayMs: 5 }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      resolveVideoDurationMs: async filePath => {
        if (filePath.includes('video-b')) {
          return new Promise<number>(resolve => {
            resolveDurationB = resolve
          })
        }
        return 30_000
      }
    })

    // 1. 启动视频 A
    const sessionA = await svc.startSession(7, {
      workspaceId: 1,
      fileFingerprint: 'fp_video_a',
      filePath: 'D:\\video-a.mp4',
      tgtLang: 'zh-CN',
      bilingualMode: true,
      playheadMs: 0
    })
    expect(svc.isSubtitleForegroundActive()).toBe(true)

    // 2. 启动视频 B（异步挂起在 resolveVideoDurationMs），同时旧组件清理触发 stopSession(A)
    const startBPromise = svc.startSession(7, {
      workspaceId: 1,
      fileFingerprint: 'fp_video_b',
      filePath: 'D:\\video-b.mp4',
      tgtLang: 'zh-CN',
      bilingualMode: true,
      playheadMs: 0
    })
    await new Promise(r => setTimeout(r, 10))
    await svc.stopSession({ sessionId: sessionA.sessionId })

    // 3. 放行视频 B：B 不应被旧 stopSession(A) 误杀，应成为活跃会话
    resolveDurationB?.(45_000)
    const sessionB = await startBPromise
    expect(sessionB.sessionId).toBeTruthy()
    expect(sessionB.sessionId).not.toBe(sessionA.sessionId)
    expect(svc.isSubtitleForegroundActive()).toBe(true)

    await svc.stopSession({ sessionId: sessionB.sessionId })
    expect(svc.isSubtitleForegroundActive()).toBe(false)
  })

  it('萤核千寻 (bilingualSupported=false) 下完全跳过翻译模型检查与 MT 推理，直接推送原声 ASR 单语字幕', async () => {
    const patches: any[] = []
    const checkHealthSpy = vi.fn(async () => ({
      modelReadiness: 'model_missing' as const,
      modeCReason: null
    }))
    const translateSpy = vi.fn(async () => {
      throw new Error('search_free 不得调用翻译引擎')
    })
    const svc = new SubtitleRuntimeService({
      db,
      bilingualSupported: false,
      asrEngine: {
        async transcribeWindow() {
          return {
            detectedLang: 'zh',
            cues: [{ startMs: 1_000, endMs: 4_000, text: '同步空间使用教程演示' }]
          }
        }
      },
      mtEngine: {
        checkHealth: checkHealthSpy,
        translateCues: translateSpy
      },
      broadcaster: {
        sendCuePatch: (_winId, evt) => patches.push(evt),
        broadcastJobProgress: () => {},
        broadcastJobRemoved: () => {}
      },
      resolveVideoDurationMs: async () => 30_000
    })

    const res = await svc.startSession(12, {
      workspaceId: 1,
      fileFingerprint: 'fp_search_free_asr',
      filePath: 'F:\\lilun\\Desktop\\同步空间使用教程 [26_2, 3_5] 动画.纪录片.人文.mp4',
      tgtLang: 'zh-CN',
      bilingualMode: true,
      playheadMs: 0
    })

    expect(res.executionMode).toBe('MODE_A')
    expect(res.modelReadiness).toBe('ready')
    expect(res.sessionId).toBeTruthy()

    // 等待 P0 窗口泵送完成首窗 ASR 推送
    const deadline = Date.now() + 2_000
    while (patches.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }

    expect(checkHealthSpy).not.toHaveBeenCalled()
    expect(translateSpy).not.toHaveBeenCalled()
    expect(patches.length).toBeGreaterThan(0)
    expect(patches[0].cues[0].srcText).toBe('同步空间使用教程演示')
    expect(patches[0].cues[0].tgtText).toBe('同步空间使用教程演示')
    expect(patches[0].cues[0].trStatus).toBe('TRANSLATED')

    await svc.stopSession({ sessionId: res.sessionId })
  })

  it('翻译插件已在 DB 激活但引擎未就绪（modelsDir 为非权威兜底）时，返回 MODE_C(modeCReason=null, modelReadiness=ready) 而不误报 model_missing', async () => {
    const { getTranslationModelSetupService } =
      await import('../../../runtime-services/ai/translation-model-setup-service')
    const { modularResourceService } =
      await import('../../../runtime-services/system/modular-resource-service')
    const setupSpy = vi
      .spyOn(getTranslationModelSetupService(), 'resolveModelsDirDetailed')
      .mockResolvedValue({
        modelsDir: 'C:\\non-existent-userdata-models',
        source: 'userdata_fallback',
        authoritative: false
      })
    const moduleSpy = vi
      .spyOn(modularResourceService, 'getModule')
      .mockReturnValue({ id: 'video_ai_bilingual_subtitle', install_state: 'active' } as any)

    try {
      const svc = new SubtitleRuntimeService({
        db,
        bilingualSupported: true,
        asrEngine: {
          async transcribeWindow() {
            return { detectedLang: 'en', cues: [] }
          }
        },
        broadcaster: {
          sendCuePatch: () => {},
          broadcastJobProgress: () => {},
          broadcastJobRemoved: () => {}
        },
        resolveVideoDurationMs: async () => 30_000
      })

      const res = await svc.startSession(15, {
        workspaceId: 1,
        fileFingerprint: 'fp_engine_unavailable_active_plugin',
        filePath: 'D:\\videos\\demo.mp4',
        tgtLang: 'zh-CN',
        bilingualMode: true,
        playheadMs: 0
      })

      expect(res.executionMode).toBe('MODE_C')
      expect(res.modeCReason).toBeNull()
      expect(res.modelReadiness).toBe('ready')
      expect(res.needsUserPromptForQueue).toBe(false)
    } finally {
      setupSpy.mockRestore()
      moduleSpy.mockRestore()
    }
  })

  it('P0 窗口泵遇到 422 UNSUPPORTED_LANGUAGE 时立即终止，不再循环重试', async () => {
    let asrCalls = 0
    const svc = new SubtitleRuntimeService({
      db,
      bilingualSupported: false,
      asrEngine: {
        async transcribeWindow() {
          asrCalls++
          throw new Error(
            'Omni ASR HTTP 422: {"error":"Language \'es\' is not supported","code":"UNSUPPORTED_LANGUAGE"}'
          )
        }
      },
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      resolveVideoDurationMs: async () => 60_000,
      broadcaster: {
        sendCuePatch: () => {},
        broadcastJobProgress: () => {},
        broadcastJobRemoved: () => {}
      }
    })

    const res = await svc.startSession(88, {
      workspaceId: 1,
      fileFingerprint: 'fp_unsupported_lang_stop',
      filePath: 'D:\\unsupported-lang.mp4',
      srcLang: 'es',
      tgtLang: 'zh-CN',
      bilingualMode: false,
      playheadMs: 0
    })
    expect(res.sessionId).toBeTruthy()

    await new Promise(r => setTimeout(r, 120))
    expect(asrCalls).toBe(1)

    await svc.stopSession({ sessionId: res.sessionId })
  })

  it('P0 窗口泵跑完全片后即使未调用 stopSession，也自动释放 Broker 独占租约与分析队列 GPU 让路锁，且 seek 不重复抢占', async () => {
    const foregroundEvents: boolean[] = []
    const acquireSlot = vi.fn(async () => ({ grant: { mode: 'exclusive' } }))
    const releaseSlot = vi.fn(async () => {})
    const heartbeatSlot = vi.fn(async () => {})
    const svc = new SubtitleRuntimeService({
      db,
      bilingualSupported: true,
      asrEngine: new MockAsrEngine({
        delayMs: 5,
        cues: [{ startMs: 1000, endMs: 4000, text: 'hello world' }]
      }),
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      resolveVideoDurationMs: async () => 12_000,
      onForegroundStateChanged: active => {
        foregroundEvents.push(active)
      },
      mtBrokerClient: {
        acquireSlot,
        releaseSlot,
        heartbeatSlot,
        checkCoexistence: async () => ({
          canCoexist: false,
          remainingAfterMtMb: 1800,
          minHeadroomMb: 3072,
          translationWorkerRunning: false
        }),
        checkDiscreteGpuFullPrefetchEligible: async () => ({
          eligible: true,
          activeBackend: 'cuda134',
          freeVramMb: 3990,
          minHeadroomMb: 3072
        })
      },
      broadcaster: {
        sendCuePatch: () => {},
        broadcastJobProgress: () => {},
        broadcastJobRemoved: () => {}
      }
    })

    const res = await svc.startSession(99, {
      workspaceId: 1,
      fileFingerprint: 'fp_pump_complete_auto_release',
      filePath: 'D:\\short-video.mp4',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      bilingualMode: false,
      playheadMs: 0
    })
    expect(res.sessionId).toBeTruthy()
    expect(acquireSlot).toHaveBeenCalledTimes(1)

    await new Promise(r => setTimeout(r, 120))

    expect(releaseSlot).toHaveBeenCalledWith('subtitle_p0_realtime')
    expect(svc.isP0Active()).toBe(false)
    expect(foregroundEvents[foregroundEvents.length - 1]).toBe(false)

    // 全片已完成后在同一挂载会话内 seek，不应重新抢占 Broker 槽位
    svc.seek({ sessionId: res.sessionId, positionMs: 3000 })
    await new Promise(r => setTimeout(r, 50))
    expect(acquireSlot).toHaveBeenCalledTimes(1)

    await svc.stopSession({ sessionId: res.sessionId })
  })

  it('局部视频从片中起播并释放租约后，seek 回片头会按需重申请槽位，若重申请失败则双语模式立即早退不空跑翻译', async () => {
    const translationSetupMod =
      await import('../../../runtime-services/ai/translation-model-setup-service')
    const setupSpy = vi
      .spyOn(translationSetupMod.getTranslationModelSetupService(), 'resolveModelsDirDetailed')
      .mockResolvedValue({
        modelsDir: 'D:\\mock-models',
        source: 'engine_profile',
        authoritative: true
      })
    const installedSpy = vi
      .spyOn(translationSetupMod, 'resolveInstalledTranslationModelPaths')
      .mockReturnValue({
        modelDir: 'D:\\mock-models\\_translation\\hy-mt3-1.8b',
        modelPath: 'D:\\mock-models\\_translation\\hy-mt3-1.8b\\Hy-MT3-1.8B-Q4_K_M.gguf',
        chatTemplatePath: 'D:\\mock-models\\_translation\\hy-mt3-1.8b\\chat_template.jinja',
        tokenizerPath: 'D:\\mock-models\\_translation\\hy-mt3-1.8b\\tokenizer.json',
        tokenizerConfigPath: 'D:\\mock-models\\_translation\\hy-mt3-1.8b\\tokenizer_config.json',
        relativeModelId: '_translation/hy-mt3-1.8b/Hy-MT3-1.8B-Q4_K_M.gguf'
      })

    let acquireAttempts = 0
    const acquireSlot = vi.fn(async () => {
      acquireAttempts++
      // 首次 startSession 成功，第二次 seek 重申请模拟引擎忙碌失败
      if (acquireAttempts === 1) {
        return { grant: { mode: 'exclusive' } }
      }
      throw new Error('ERR_ENGINE_BUSY')
    })
    const releaseSlot = vi.fn(async () => {})
    const heartbeatSlot = vi.fn(async () => {})
    const asrEngine = new MockAsrEngine({
      delayMs: 5,
      cues: [{ startMs: 1000, endMs: 4000, text: 'mid segment text' }]
    })
    const asrSpy = vi.spyOn(asrEngine, 'transcribeWindow')
    const svc = new SubtitleRuntimeService({
      db,
      bilingualSupported: true,
      asrEngine,
      mtEngine: new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 }),
      resolveVideoDurationMs: async () => 30_000,
      mtBrokerClient: {
        acquireSlot,
        releaseSlot,
        heartbeatSlot,
        checkCoexistence: async () => ({
          canCoexist: false,
          remainingAfterMtMb: 1800,
          minHeadroomMb: 3072,
          translationWorkerRunning: false
        }),
        checkDiscreteGpuFullPrefetchEligible: async () => ({
          eligible: false,
          activeBackend: null,
          freeVramMb: 1800,
          minHeadroomMb: 3072
        })
      },
      broadcaster: {
        sendCuePatch: () => {},
        broadcastJobProgress: () => {},
        broadcastJobRemoved: () => {}
      }
    })

    try {
      // 从片中 20s 起播且非全量预取，跑完 [18s, 30s] 后释放槽位但不标记全片完成
      const res = await svc.startSession(100, {
        workspaceId: 1,
        fileFingerprint: 'fp_partial_seek_reacquire',
        filePath: 'D:\\partial-video.mp4',
        srcLang: 'en',
        tgtLang: 'zh-CN',
        bilingualMode: true,
        playheadMs: 20_000
      })
      expect(res.sessionId).toBeTruthy()
      expect(acquireSlot).toHaveBeenCalledTimes(1)

      await new Promise(r => setTimeout(r, 150))
      expect(releaseSlot).toHaveBeenCalledWith('subtitle_p0_realtime')
      const asrCallsBeforeSeek = asrSpy.mock.calls.length
      expect(asrCallsBeforeSeek).toBeGreaterThan(0)

      // seek 回片头触发重申请槽位；重申请失败后应立即早退，不再进入窗口泵送
      svc.seek({ sessionId: res.sessionId, positionMs: 0 })
      await new Promise(r => setTimeout(r, 120))
      expect(acquireSlot).toHaveBeenCalledTimes(2)
      expect(asrSpy.mock.calls.length).toBe(asrCallsBeforeSeek)

      await svc.stopSession({ sessionId: res.sessionId })
    } finally {
      setupSpy.mockRestore()
      installedSpy.mockRestore()
    }
  })
})
