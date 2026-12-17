import { describe, it, expect } from 'vitest'
import {
  DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
  getOffloadMode,
  resolveAnalysisTimeoutBudget
} from '../analysis-timeout-policy'

describe('analysis-timeout-policy 分级卸载档位与超时预算策略 (B3 / B4)', () => {
  describe('getOffloadMode', () => {
    it('复用 engine-bridge 快照中的 runtime_params.n_gpu_layers 与 backend 推导档位', () => {
      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'ready', runtime_params: { n_gpu_layers: -1 } }
        })
      ).toBe('full')

      expect(
        getOffloadMode({
          backend: 'vulkan',
          raw: { status: 'processing', runtime_params: { n_gpu_layers: 99 } }
        })
      ).toBe('full')

      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'ready', runtime_params: { n_gpu_layers: 12 } }
        })
      ).toBe('partial')

      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'ready', runtime_params: { n_gpu_layers: 0 } }
        })
      ).toBe('cpu')

      expect(
        getOffloadMode({
          backend: 'cpu',
          raw: { status: 'ready', runtime_params: { n_gpu_layers: -1 } }
        })
      ).toBe('cpu')
    })

    it('非就绪态（stopped/starting/error）或空快照回落 unknown，避免基于陈旧参数误放宽', () => {
      expect(getOffloadMode(null)).toBe('unknown')
      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'stopped', runtime_params: { n_gpu_layers: 12 } }
        })
      ).toBe('unknown')
      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'starting', runtime_params: { n_gpu_layers: 0 } }
        })
      ).toBe('unknown')
      expect(
        getOffloadMode({
          backend: 'cuda',
          raw: { status: 'ready', runtime_params: null }
        })
      ).toBe('unknown')
    })
  })

  describe('resolveAnalysisTimeoutBudget', () => {
    it('文档类文件在 full / partial / cpu 档位下仅放宽 AI 保底并累加至 totalMs，恒满足 cpuCapMs + aiReserveMs === totalMs', () => {
      const fullBudget = resolveAnalysisTimeoutBudget(
        'report.pdf',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        null,
        'full'
      )
      expect(fullBudget).toEqual({
        kind: 'document',
        offloadMode: 'full',
        totalMs: 120000,
        cpuCapMs: 75000,
        aiReserveMs: 45000
      })

      const partialBudget = resolveAnalysisTimeoutBudget(
        'report.pdf',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        null,
        'partial'
      )
      expect(partialBudget).toEqual({
        kind: 'document',
        offloadMode: 'partial',
        totalMs: 165000,
        cpuCapMs: 75000,
        aiReserveMs: 90000
      })
      expect(partialBudget.cpuCapMs + partialBudget.aiReserveMs).toBe(partialBudget.totalMs)

      const cpuBudget = resolveAnalysisTimeoutBudget(
        'report.pdf',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        null,
        'cpu'
      )
      expect(cpuBudget).toEqual({
        kind: 'document',
        offloadMode: 'cpu',
        totalMs: 187500,
        cpuCapMs: 75000,
        aiReserveMs: 112500
      })
      expect(cpuBudget.cpuCapMs + cpuBudget.aiReserveMs).toBe(cpuBudget.totalMs)
    })

    it('音视频文件（含显式 videoParams 动态看门狗分支）在 partial/cpu 档位下不挤压 cpuCapMs 且恒满足相加不变式', () => {
      const audioPartial = resolveAnalysisTimeoutBudget(
        'podcast.mp3',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        null,
        'partial'
      )
      expect(audioPartial.kind).toBe('audio')
      expect(audioPartial.cpuCapMs).toBe(100000)
      expect(audioPartial.aiReserveMs).toBe(100000)
      expect(audioPartial.totalMs).toBe(200000)
      expect(audioPartial.cpuCapMs + audioPartial.aiReserveMs).toBe(audioPartial.totalMs)

      const videoParams = {
        videoFrameQuotaMax: 32,
        videoSoftTokenBudget: 4096,
        videoAsrDurationSec: 600
      }
      const videoFull = resolveAnalysisTimeoutBudget(
        'clip.mp4',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        videoParams,
        'full'
      )
      const videoPartial = resolveAnalysisTimeoutBudget(
        'clip.mp4',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        videoParams,
        'partial'
      )
      const videoCpu = resolveAnalysisTimeoutBudget(
        'clip.mp4',
        DEFAULT_BASE_ANALYSIS_TIMEOUT_MS,
        undefined,
        undefined,
        videoParams,
        'cpu'
      )

      expect(videoFull.kind).toBe('video')
      expect(videoPartial.cpuCapMs).toBe(videoFull.cpuCapMs)
      expect(videoCpu.cpuCapMs).toBe(videoFull.cpuCapMs)
      expect(videoPartial.aiReserveMs).toBe(videoFull.aiReserveMs * 2)
      expect(videoCpu.aiReserveMs).toBe(videoFull.aiReserveMs * 2.5)
      expect(videoFull.cpuCapMs + videoFull.aiReserveMs).toBe(videoFull.totalMs)
      expect(videoPartial.cpuCapMs + videoPartial.aiReserveMs).toBe(videoPartial.totalMs)
      expect(videoCpu.cpuCapMs + videoCpu.aiReserveMs).toBe(videoCpu.totalMs)
    })

    it('极小 baseMs 或 0 时仍保证 MIN_SEGMENT_MS 地板与相加不变式', () => {
      const tiny = resolveAnalysisTimeoutBudget(
        'note.txt',
        5000,
        undefined,
        undefined,
        null,
        'partial'
      )
      expect(tiny.cpuCapMs).toBeGreaterThanOrEqual(1000)
      expect(tiny.aiReserveMs).toBeGreaterThanOrEqual(1000)
      expect(tiny.cpuCapMs + tiny.aiReserveMs).toBe(tiny.totalMs)

      const zero = resolveAnalysisTimeoutBudget('note.txt', 0, undefined, undefined, null, 'cpu')
      expect(zero.cpuCapMs + zero.aiReserveMs).toBe(zero.totalMs)

      const nanBudget = resolveAnalysisTimeoutBudget(
        'note.txt',
        Number.NaN,
        undefined,
        undefined,
        null,
        'partial'
      )
      expect(Number.isFinite(nanBudget.totalMs)).toBe(true)
      expect(Number.isFinite(nanBudget.cpuCapMs)).toBe(true)
      expect(Number.isFinite(nanBudget.aiReserveMs)).toBe(true)
      expect(nanBudget.cpuCapMs + nanBudget.aiReserveMs).toBe(nanBudget.totalMs)
    })
  })
})
