import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  selectActiveFooterSlot,
  WEMM_FOOTER_ERROR_TTL_MS,
  type FooterEnginePresentation,
  type FooterRuntimeSlotInput
} from '../footer-engine-state'
import { useWemmRuntimeStore } from '../../stores/wemm-runtime-store'
import { resolveSetupErrorPlainHint } from '../../hooks/useAvEnhanceSetup'
import type { RuntimeSlotFooterPayload } from '../../../electron/runtime-services/engine-bridge/engine-bridge-service/wemm-footer-projection'

function makeBasePresentation(
  overrides?: Partial<FooterEnginePresentation>
): FooterEnginePresentation {
  return {
    isProbing: false,
    guideVariant: 'none',
    isCurrentGuideDismissed: false,
    isRecommendationDismissed: false,
    topBanner: 'none',
    showAiError: false,
    hibernationDisplay: 'none',
    ...overrides
  }
}

function makePayload(overrides?: Partial<RuntimeSlotFooterPayload>): RuntimeSlotFooterPayload {
  return {
    projectionRevision: 1,
    connectionState: 'live',
    engineBootId: 'boot-1',
    slot: 'llm',
    phase: 'idle',
    updatedAtMs: 1_000,
    ...overrides
  }
}

function makeSlotInput(
  payload: RuntimeSlotFooterPayload | null,
  overrides?: Partial<FooterRuntimeSlotInput>
): FooterRuntimeSlotInput {
  return {
    payload,
    lastConsumedErrorSeq: 0,
    lastLlmInteractionAtMs: 0,
    errorObservedBySlot: {},
    ...overrides
  }
}

/** Ticket 06 规定的 14 个严禁向用户可见文案透出的内部术语 */
const FORBIDDEN_INTERNAL_TERMS: readonly RegExp[] = [
  /\bWeMM\b/i,
  /Q6_K/,
  /Q4_K_M/,
  /\bmmproj\b/i,
  /audio\.gguf/i,
  /\bVulkan\b/i,
  /\bCUDA\b/i,
  /\bGGUF\b/i,
  /focus_guard/,
  /VramArbiter/,
  /wemm_embed/,
  /wemm_video/,
  /\bav_embed\b/,
  /\bav_video\b/
]

describe('selectActiveFooterSlot & useWemmRuntimeStore (Ticket 06)', () => {
  beforeEach(() => {
    useWemmRuntimeStore.getState().resetForTest()
  })

  it('全 idle 时 100% 等价透传 enginePresentation（含 hibernationDisplay 与 topBanner），下载安装期亦完全透传', () => {
    const base = makeBasePresentation({
      hibernationDisplay: 'hibernated',
      topBanner: 'recommendation'
    })
    const res = selectActiveFooterSlot(base, makeSlotInput(makePayload()), 10_000)
    expect(res.kind).toBe('passthrough')
    expect(res.enginePresentation).toBe(base)
    expect(res.enginePresentation.hibernationDisplay).toBe('hibernated')
    expect(res.enginePresentation.topBanner).toBe('recommendation')
  })

  it('非活动槽位 starting 严禁覆盖前台 LLM serving 态', () => {
    const base = makeBasePresentation()
    // 前台 LLM 处于 starting/serving 时，selectActiveFooterSlot 严禁覆盖，必须 100% 透传
    const payloadLlmServing = makePayload({
      slot: 'llm',
      phase: 'serving'
    })
    expect(selectActiveFooterSlot(base, makeSlotInput(payloadLlmServing), 10_000).kind).toBe(
      'passthrough'
    )

    const payloadLlmStarting = makePayload({
      slot: 'llm',
      phase: 'starting'
    })
    expect(selectActiveFooterSlot(base, makeSlotInput(payloadLlmStarting), 10_000).kind).toBe(
      'passthrough'
    )

    // 仅当活动影音增强槽位（wemm_embed / wemm_video）处于 starting 时才展示 overlay
    const payloadActive = makePayload({
      slot: 'wemm_embed',
      phase: 'starting'
    })
    const activeRes = selectActiveFooterSlot(base, makeSlotInput(payloadActive), 10_000)
    expect(activeRes.kind).toBe('wemm_overlay')
    if (activeRes.kind === 'wemm_overlay') {
      expect(activeRes.state).toBe('starting')
      expect(activeRes.slotId).toBe('wemm_embed')
    }
  })

  it('LLM 抢占 WeMM 过渡期保留 swapping(swappingTo=llm) → cooling_down', () => {
    const base = makeBasePresentation()
    const swapRes = selectActiveFooterSlot(
      base,
      makeSlotInput(
        makePayload({
          slot: 'wemm_video',
          phase: 'swapping',
          swappingTo: 'llm'
        })
      ),
      10_000
    )
    expect(swapRes.kind).toBe('wemm_overlay')
    if (swapRes.kind === 'wemm_overlay') {
      expect(swapRes.state).toBe('swapping')
      expect(swapRes.swappingTo).toBe('llm')
    }

    const coolRes = selectActiveFooterSlot(
      base,
      makeSlotInput(
        makePayload({
          slot: 'wemm_video',
          phase: 'cooling_down',
          swappingTo: 'llm',
          etaMs: 11_200
        })
      ),
      10_000
    )
    expect(coolRes.kind).toBe('wemm_overlay')
    if (coolRes.kind === 'wemm_overlay') {
      expect(coolRes.state).toBe('cooling_down')
      expect(coolRes.cooldownRemainingSec).toBe(12)
    }
  })

  it('本机时钟 15s TTL 到期自动隐退、新 LLM 交互提前隐退、重启 engineBootId 变更后 errorSeq=1 重新展示', () => {
    const base = makeBasePresentation()
    const store = useWemmRuntimeStore.getState()

    // 1. 首次收到 boot-1 errorSeq=1 @ t=1000
    store.applyPayload(
      makePayload({
        projectionRevision: 1,
        engineBootId: 'boot-1',
        slot: 'wemm_embed',
        phase: 'error',
        errorCode: 'WEMM_START_FAILED',
        errorSeq: 1
      }),
      1_000
    )

    const s1 = useWemmRuntimeStore.getState()
    const rDuringTtl = selectActiveFooterSlot(base, s1, 1_000 + WEMM_FOOTER_ERROR_TTL_MS - 1)
    expect(rDuringTtl.kind).toBe('wemm_overlay')
    if (rDuringTtl.kind === 'wemm_overlay') {
      expect(rDuringTtl.state).toBe('error')
      expect(rDuringTtl.slotId).toBe('wemm_embed')
    }

    // 2. 满 15s 自动隐退透传 idle
    const rAfterTtl = selectActiveFooterSlot(base, s1, 1_000 + WEMM_FOOTER_ERROR_TTL_MS)
    expect(rAfterTtl.kind).toBe('passthrough')

    // 3. TTL 内发生新 LLM 交互 -> 提前隐退
    store.markLlmInteraction(2_000)
    const s2 = useWemmRuntimeStore.getState()
    expect(selectActiveFooterSlot(base, s2, 2_500).kind).toBe('passthrough')

    // 4. 引擎重启 engineBootId 变为 boot-2，errorSeq 重置回 1 -> lastConsumedErrorSeq 自动清零并正常展示
    store.applyPayload(
      makePayload({
        projectionRevision: 2,
        engineBootId: 'boot-2',
        slot: 'wemm_embed',
        phase: 'error',
        errorCode: 'WEMM_START_FAILED',
        errorSeq: 1
      }),
      20_000
    )
    const s3 = useWemmRuntimeStore.getState()
    expect(s3.lastConsumedErrorSeq).toBe(0)
    const rReboot = selectActiveFooterSlot(base, s3, 21_000)
    expect(rReboot.kind).toBe('wemm_overlay')
    if (rReboot.kind === 'wemm_overlay') {
      expect(rReboot.state).toBe('error')
      expect(rReboot.errorSeq).toBe(1)
    }
  })

  it('wemm-runtime-store 严格按 projectionRevision 丢弃乱序旧帧', () => {
    const store = useWemmRuntimeStore.getState()
    store.applyPayload(
      makePayload({ projectionRevision: 5, slot: 'wemm_video', phase: 'swapping' }),
      1_000
    )
    store.applyPayload(makePayload({ projectionRevision: 4, slot: 'llm', phase: 'idle' }), 2_000)
    expect(useWemmRuntimeStore.getState().payload?.projectionRevision).toBe(5)
    expect(useWemmRuntimeStore.getState().payload?.phase).toBe('swapping')
  })

  it('payload 已切回 llm/idle 时调用 consumeSlotError 仍可基于 errorObservedBySlot 推进 lastConsumedErrorSeq 并清除观测记录', () => {
    const store = useWemmRuntimeStore.getState()
    store.applyPayload(
      makePayload({
        projectionRevision: 10,
        engineBootId: 'boot-1',
        slot: 'wemm_embed',
        phase: 'error',
        errorCode: 'WEMM_START_FAILED',
        errorSeq: 7
      }),
      1_000
    )
    // payload 切回 llm/idle，不清除 wemm_embed 的错误观测记录
    store.applyPayload(
      makePayload({
        projectionRevision: 11,
        engineBootId: 'boot-1',
        slot: 'llm',
        phase: 'idle'
      }),
      2_000
    )
    expect(useWemmRuntimeStore.getState().errorObservedBySlot.wemm_embed?.errorSeq).toBe(7)
    expect(useWemmRuntimeStore.getState().lastConsumedErrorSeq).toBe(0)

    store.consumeSlotError('wemm_embed')

    const after = useWemmRuntimeStore.getState()
    expect(after.lastConsumedErrorSeq).toBe(7)
    expect(after.errorObservedBySlot.wemm_embed).toBeUndefined()
  })

  it('静态文案守卫：useAvEnhanceSetup 行数 < 80、AvEnhancePanel < 1000 且无 installPlugin 残留、14 个禁用术语出现次数为 0、Footer 100% 静态 t() 字面量', () => {
    const rendererRoot = path.resolve(__dirname, '../..')
    const hookPath = path.join(rendererRoot, 'hooks', 'useAvEnhanceSetup.ts')
    const footerPath = path.join(rendererRoot, 'components', 'common', 'Footer.tsx')
    const panelPath = path.join(
      rendererRoot,
      'components',
      'settings',
      'workspace',
      'AvEnhancePanel.tsx'
    )

    const hookSrc = fs.readFileSync(hookPath, 'utf8')
    const footerSrc = fs.readFileSync(footerPath, 'utf8')
    const panelSrc = fs.readFileSync(panelPath, 'utf8')

    // 1. 行数与旧路径清退红线
    expect(hookSrc.split(/\r?\n/).length).toBeLessThan(80)
    expect(panelSrc.split(/\r?\n/).length).toBeLessThan(1000)
    expect(panelSrc).not.toMatch(/installPlugin/)

    // 2. 提取 Footer.tsx 中所有 t(...) 调用，校验 100% 为静态字符串字面量且不含 14 个禁用术语
    const tCallRegex = /\bt\(\s*([^)]+?)\s*(?:,|\))/g
    const footerCalls = [...footerSrc.matchAll(tCallRegex)]
    expect(footerCalls.length).toBeGreaterThan(0)
    for (const match of footerCalls) {
      const firstArg = match[1].trim()
      expect(/^['"`]/.test(firstArg), `Footer.tsx 检测到非静态字面量 t(${firstArg})`).toBe(true)
      for (const forbidden of FORBIDDEN_INTERNAL_TERMS) {
        expect(firstArg, `Footer.tsx 文案含禁用术语 ${forbidden}: ${firstArg}`).not.toMatch(
          forbidden
        )
      }
    }

    // 3. 校验 useAvEnhanceSetup.ts 中所有大白话错误提示零禁用术语
    const allSetupCodes = [
      'ERR_DISK_SPACE_INSUFFICIENT',
      'ERR_PROXY_AUTH_REQUIRED',
      'ERR_CHECKSUM_MISMATCH',
      'ERR_ENGINE_BINARY_MISSING',
      'ERR_ENGINE_BUSY',
      'ERR_LOCK_HELD',
      'ERR_LOCK_LOST',
      'ERR_PENDING_DELETE_LOCKED',
      'ERR_UNINSTALL_BUSY',
      'ERR_ENGINE_VERSION_TOO_LOW',
      'ERR_CANCELLED',
      'ERR_DOWNLOAD_FAILED',
      'ERR_RELEASE_INVALID',
      'ERR_MODELS_DIR_INVALID',
      'ERR_MIGRATION_IN_PROGRESS',
      'ERR_ENGINE_START_FAILED'
    ] as const
    for (const code of allSetupCodes) {
      const hint = resolveSetupErrorPlainHint(code)
      expect(hint.length).toBeGreaterThan(0)
      for (const forbidden of FORBIDDEN_INTERNAL_TERMS) {
        expect(hint, `useAvEnhanceSetup 提示含禁用术语 ${forbidden}: ${hint}`).not.toMatch(
          forbidden
        )
      }
    }
  })
})
