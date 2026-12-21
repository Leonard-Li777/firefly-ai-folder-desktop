import { describe, it, expect, vi } from 'vitest'
import { WeMMWaveOrchestrator } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import { WeMMHttpError } from '@firefly/core-engine/av-enhance/wemm-engine-client'
import type {
  VideoAvEnhancementDao,
  VideoAvEnhancementRow
} from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'

function makeBaseRow(overrides: Partial<VideoAvEnhancementRow> = {}): VideoAvEnhancementRow {
  return {
    workspace_id: 'ws-1',
    file_fingerprint: 'fp-truncated-001',
    seg_index: 0,
    video_duration_sec: 111.7,
    start_sec: 0,
    end_sec: 111.7,
    has_audio_stream: 1,
    has_effective_audio: 1,
    priority: 0,
    version: 1,
    active_job_id: 'job-1',
    stage2_status: 'processing',
    stage2_chunk_count: 6,
    stage2_committed_chunk_count: 0,
    stage2_retry_count: 0,
    stage2_error_code: 'none',
    stage2_model_ver: null,
    stage3_status: 'pending',
    stage3_summary_json: null,
    stage3_retry_count: 0,
    stage3_error_code: 'none',
    stage3_model_ver: null,
    created_at: 1000,
    updated_at: 1000,
    ...overrides
  } as VideoAvEnhancementRow
}

function makeJobState(overrides: Record<string, unknown> = {}) {
  return {
    jobId: 'job-1',
    workspaceId: 'ws-1',
    leaseId: 'lease-1',
    leaseSeq: { bootId: 'boot-1', seq: 1 },
    abortController: new AbortController(),
    currentWave: 'stage2' as const,
    currentRequestId: null,
    currentSegmentAbortController: null,
    currentSegmentSettledPromise: null,
    searchPreemptCount: 0,
    searchResumeTimer: null,
    pausedByDiskFull: false,
    finalized: false,
    ...overrides
  }
}

function makeConfig() {
  return {
    executionMode: 'stage2_and_stage3_gpu' as const,
    netVramMb: 8192,
    stage2: {
      enabled: true,
      device: 'gpu' as const,
      heartbeatTimeoutMs: 15000
    },
    stage3: {
      enabled: true,
      device: 'gpu' as const,
      audioMode: 'av_native' as const,
      windowSec: 60,
      minTailSec: 10,
      maxFrames: 16 as const,
      totalPixels: 409600,
      userPrompt: 'test stage3 prompt',
      heartbeatTimeoutMs: 15000
    },
    scheduler: {
      streamHeartbeatTimeoutMs: 15000,
      stallTimeoutMs: 60000
    }
  }
}

describe('WeMMWaveOrchestrator 尾部截断/越界 codec_error 容错降级', () => {
  it('Stage 2: 已有至少 1 个 chunk 成功提交后遇 codec_error，保留已提交向量并调用 completeStage2Segment', async () => {
    const row = makeBaseRow()
    const dao = {
      commitStage2Chunk: vi.fn().mockReturnValue({
        status: 'committed',
        version: 2,
        committedChunkCount: 1
      }),
      completeStage2Segment: vi.fn().mockReturnValue({ ok: true, version: 3 }),
      failStage2Segment: vi.fn()
    } as unknown as VideoAvEnhancementDao

    const vectorStore = {
      upsertVector: vi.fn().mockResolvedValue(undefined),
      deleteVectors: vi.fn().mockResolvedValue(undefined)
    }

    const engineClient = {
      streamMediaEmbed: vi.fn().mockImplementation(async (_req, onFrame) => {
        await onFrame({
          type: 'chunk',
          chunkIdx: 0,
          startSec: 0,
          endSec: 20,
          embedding: new Float32Array([1, 0]),
          modelVer: 'wemm-omni-0.9b-v1',
          hasEffectiveAudio: true
        })
        throw new WeMMHttpError({
          message: 'Source-index decoder emitted incomplete RGB frame',
          httpStatus: 500,
          stageErrorCode: 'codec_error',
          isTransient: false,
          retryExempt: false,
          detailCode: 'ERR_CODEC'
        })
      })
    }

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: engineClient as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: vectorStore as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\(8).mp4',
        allowedRoots: ['G:\\video']
      }),
      now: () => 2000
    })

    await (
      orch as unknown as { runStage2SegmentWithRetry: (...args: unknown[]) => Promise<void> }
    ).runStage2SegmentWithRetry(makeJobState(), row, 'gpu', 15000)

    expect(vectorStore.upsertVector).toHaveBeenCalledTimes(1)
    expect(dao.commitStage2Chunk).toHaveBeenCalledTimes(1)
    expect(dao.completeStage2Segment).toHaveBeenCalledTimes(1)
    expect(dao.completeStage2Segment).toHaveBeenCalledWith(
      'ws-1',
      'fp-truncated-001',
      'job-1',
      2,
      'wemm-omni-0.9b-v1',
      { hasEffectiveAudio: true, now: 2000 }
    )
    expect(dao.failStage2Segment).not.toHaveBeenCalled()
  })

  it('Stage 2: 0 个 chunk 提交就遇 codec_error 时，仍按确定性失败标死', async () => {
    const row = makeBaseRow()
    const dao = {
      commitStage2Chunk: vi.fn(),
      completeStage2Segment: vi.fn(),
      failStage2Segment: vi.fn()
    } as unknown as VideoAvEnhancementDao

    const engineClient = {
      streamMediaEmbed: vi.fn().mockRejectedValue(
        new WeMMHttpError({
          message: 'Video has no visual stream',
          httpStatus: 500,
          stageErrorCode: 'codec_error',
          isTransient: false,
          retryExempt: false,
          detailCode: 'ERR_CODEC'
        })
      )
    }

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: engineClient as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: { upsertVector: vi.fn(), deleteVectors: vi.fn() } as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\broken.mp4',
        allowedRoots: ['G:\\video']
      }),
      now: () => 2000
    })

    await (
      orch as unknown as { runStage2SegmentWithRetry: (...args: unknown[]) => Promise<void> }
    ).runStage2SegmentWithRetry(makeJobState(), row, 'gpu', 15000)

    expect(dao.completeStage2Segment).not.toHaveBeenCalled()
    expect(dao.failStage2Segment).toHaveBeenCalledTimes(1)
    expect(dao.failStage2Segment).toHaveBeenCalledWith(
      'ws-1',
      'fp-truncated-001',
      'job-1',
      1,
      'codec_error',
      expect.objectContaining({ terminal: true, incrementRetry: false })
    )
  })

  it('Stage 3: 第 1 窗成功后第 2 窗遇 codec_error，保留已完成窗口摘要并调用 commitStage3Summary', async () => {
    const row = makeBaseRow({ stage2_status: 'done', stage3_status: 'processing' })
    const dao = {
      checkpointStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 2 }),
      commitStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 3 }),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const streamVideoAnalyze = vi
      .fn()
      .mockResolvedValueOnce({
        modelVer: 'wemm-video-2b-v1',
        summary: {
          schemaVersion: 1,
          modelVer: 'wemm-video-2b-v1',
          qualityPreset: 'standard',
          hasEffectiveAudio: true,
          segments: [
            {
              startSec: 0,
              endSec: 60,
              anchorTimeSec: 5,
              summary: '前半段正常画面摘要',
              cameraMovement: [],
              moodTags: [],
              bgmDescription: '',
              speechText: '',
              spokenKeywords: []
            }
          ]
        }
      })
      .mockRejectedValueOnce(
        new WeMMHttpError({
          message: 'codec_error: ffmpeg failed to slice video segment',
          httpStatus: 500,
          stageErrorCode: 'codec_error',
          isTransient: false,
          retryExempt: false,
          detailCode: 'ERR_CODEC'
        })
      )

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: { streamVideoAnalyze } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\(8).mp4',
        allowedRoots: ['G:\\video']
      }),
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(streamVideoAnalyze).toHaveBeenCalledTimes(2)
    expect(dao.checkpointStage3Summary).toHaveBeenCalledTimes(1)
    expect(dao.commitStage3Summary).toHaveBeenCalledTimes(1)
    const committedSummary = (dao.commitStage3Summary as ReturnType<typeof vi.fn>).mock.calls[0][4]
    expect(committedSummary.segments).toHaveLength(1)
    expect(committedSummary.segments[0].summary).toContain('前半段正常画面摘要')
    expect(dao.failStage3Segment).not.toHaveBeenCalled()
  })

  it('Stage 3: 第 1 窗直接遇 codec_error 时，仍按确定性失败标死', async () => {
    const row = makeBaseRow({ stage2_status: 'done', stage3_status: 'processing' })
    const dao = {
      checkpointStage3Summary: vi.fn(),
      commitStage3Summary: vi.fn(),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: {
        streamVideoAnalyze: vi.fn().mockRejectedValue(
          new WeMMHttpError({
            message: 'Video has no visual stream',
            httpStatus: 500,
            stageErrorCode: 'codec_error',
            isTransient: false,
            retryExempt: false,
            detailCode: 'ERR_CODEC'
          })
        )
      } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\broken.mp4',
        allowedRoots: ['G:\\video']
      }),
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(dao.commitStage3Summary).not.toHaveBeenCalled()
    expect(dao.failStage3Segment).toHaveBeenCalledTimes(1)
    expect(dao.failStage3Segment).toHaveBeenCalledWith(
      'ws-1',
      'fp-truncated-001',
      'job-1',
      1,
      'codec_error',
      expect.objectContaining({ terminal: true, incrementRetry: false })
    )
  })

  it('Stage 3: 第 1 窗遇 incomplete RGB frame 自动触发 TS 层容错重编码重试，第 2 窗越界后优雅收尾并清理临时文件', async () => {
    const row = makeBaseRow({ stage2_status: 'done', stage3_status: 'processing' })
    const dao = {
      checkpointStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 2 }),
      commitStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 3 }),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const cleanup = vi.fn().mockResolvedValue(undefined)
    const repairCorruptVideoWindow = vi
      .fn()
      .mockResolvedValueOnce({
        repairedPath: 'C:\\Temp\\ff_wemm_repair_test.mp4',
        allowedRoot: 'C:\\Temp',
        cleanup
      })
      .mockResolvedValueOnce(null)

    const streamVideoAnalyze = vi
      .fn()
      // 第 1 窗首次调用：旧二进制因坏尾报错
      .mockRejectedValueOnce(
        new WeMMHttpError({
          message: 'Source-index decoder emitted incomplete RGB frame',
          httpStatus: 500,
          stageErrorCode: 'codec_error',
          isTransient: false,
          retryExempt: false,
          detailCode: 'ERR_CODEC'
        })
      )
      // 第 1 窗用修复后的临时切片重试：成功
      .mockResolvedValueOnce({
        modelVer: 'wemm-video-2b-v1',
        summary: {
          schemaVersion: 1,
          modelVer: 'wemm-video-2b-v1',
          qualityPreset: 'standard',
          hasEffectiveAudio: true,
          segments: [
            {
              startSec: 0,
              endSec: 16.9,
              anchorTimeSec: 3,
              summary: '容错修复后成功解析的前段画面',
              cameraMovement: [],
              moodTags: [],
              bgmDescription: '',
              speechText: '',
              spokenKeywords: []
            }
          ]
        }
      })
      // 第 2 窗越界 EOF
      .mockRejectedValueOnce(
        new WeMMHttpError({
          message: 'Video has no visual stream',
          httpStatus: 500,
          stageErrorCode: 'codec_error',
          isTransient: false,
          retryExempt: false,
          detailCode: 'ERR_CODEC'
        })
      )

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: { streamVideoAnalyze } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\(8).mp4',
        allowedRoots: ['G:\\video']
      }),
      repairCorruptVideoWindow,
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(repairCorruptVideoWindow).toHaveBeenCalledTimes(2)
    expect(streamVideoAnalyze).toHaveBeenCalledTimes(3)
    const retryReq = streamVideoAnalyze.mock.calls[1][0]
    expect(retryReq.mediaPath).toBe('C:\\Temp\\ff_wemm_repair_test.mp4')
    expect(retryReq.allowedRoots).toContain('C:\\Temp')
    expect(retryReq.startSec).toBe(0)
    expect(retryReq.endSec).toBe(60)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(dao.commitStage3Summary).toHaveBeenCalledTimes(1)
    const committedSummary = (dao.commitStage3Summary as ReturnType<typeof vi.fn>).mock.calls[0][4]
    expect(committedSummary.segments).toHaveLength(1)
    expect(committedSummary.segments[0].summary).toContain('容错修复后成功解析的前段画面')
    expect(dao.failStage3Segment).not.toHaveBeenCalled()
  })

  it('Stage 3: 容错修复返回 null 时不死循环，按确定性 codec_error 失败标死', async () => {
    const row = makeBaseRow({ stage2_status: 'done', stage3_status: 'processing' })
    const dao = {
      checkpointStage3Summary: vi.fn(),
      commitStage3Summary: vi.fn(),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const repairCorruptVideoWindow = vi.fn().mockResolvedValue(null)
    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: {
        streamVideoAnalyze: vi.fn().mockRejectedValue(
          new WeMMHttpError({
            message: 'Source-index decoder emitted incomplete RGB frame',
            httpStatus: 500,
            stageErrorCode: 'codec_error',
            isTransient: false,
            retryExempt: false,
            detailCode: 'ERR_CODEC'
          })
        )
      } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\corrupt-header.mp4',
        allowedRoots: ['G:\\video']
      }),
      repairCorruptVideoWindow,
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(repairCorruptVideoWindow).toHaveBeenCalledTimes(1)
    expect(dao.commitStage3Summary).not.toHaveBeenCalled()
    expect(dao.failStage3Segment).toHaveBeenCalledTimes(1)
    expect(dao.failStage3Segment).toHaveBeenCalledWith(
      'ws-1',
      'fp-truncated-001',
      'job-1',
      1,
      'codec_error',
      expect.objectContaining({ terminal: true, incrementRetry: false })
    )
  })

  it('Stage 3: CPU SenseVoice 返回显式空结果 { text: "", cues: [] } 时清空 WeMM-Video 幻觉 speechText', async () => {
    const row = makeBaseRow({
      video_duration_sec: 45,
      end_sec: 45,
      stage2_status: 'done',
      stage3_status: 'processing'
    })
    const dao = {
      checkpointStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 2 }),
      commitStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 3 }),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: {
        streamVideoAnalyze: vi.fn().mockResolvedValue({
          modelVer: 'wemm-video-2b-v1',
          summary: {
            schemaVersion: 1,
            modelVer: 'wemm-video-2b-v1',
            qualityPreset: 'standard',
            hasEffectiveAudio: true,
            segments: [
              {
                startSec: 0,
                endSec: 45,
                anchorTimeSec: 5,
                summary: '无人机航拍山谷日出全景',
                cameraMovement: [],
                moodTags: [],
                bgmDescription: '轻柔钢琴配乐',
                speechText: '幻觉字幕文本',
                spokenKeywords: []
              }
            ]
          }
        })
      } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\bgm-only.mp4',
        allowedRoots: ['G:\\video']
      }),
      resolveSpeechTranscript: vi.fn().mockResolvedValue({ text: '', cues: [] }),
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(dao.commitStage3Summary).toHaveBeenCalledTimes(1)
    const committedSummary = (dao.commitStage3Summary as ReturnType<typeof vi.fn>).mock.calls[0][4]
    expect(committedSummary.segments).toHaveLength(1)
    expect(committedSummary.segments[0].summary).toBe('无人机航拍山谷日出全景')
    expect(committedSummary.segments[0].speechText).toBe('')
    expect(committedSummary.segments[0].speechCues).toBeUndefined()
  })

  it('Stage 3: CPU SenseVoice 返回 null（失败/跳过）时保留 WeMM-Video 原 speechText', async () => {
    const row = makeBaseRow({
      video_duration_sec: 45,
      end_sec: 45,
      stage2_status: 'done',
      stage3_status: 'processing'
    })
    const dao = {
      checkpointStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 2 }),
      commitStage3Summary: vi.fn().mockReturnValue({ ok: true, version: 3 }),
      failStage3Segment: vi.fn(),
      getWorkspaceEffectiveTier: vi.fn().mockReturnValue('pro')
    } as unknown as VideoAvEnhancementDao

    const orch = new WeMMWaveOrchestrator({
      dao,
      engineClient: {
        streamVideoAnalyze: vi.fn().mockResolvedValue({
          modelVer: 'wemm-video-2b-v1',
          summary: {
            schemaVersion: 1,
            modelVer: 'wemm-video-2b-v1',
            qualityPreset: 'standard',
            hasEffectiveAudio: true,
            segments: [
              {
                startSec: 0,
                endSec: 45,
                anchorTimeSec: 5,
                summary: '室内访谈镜头',
                cameraMovement: [],
                moodTags: [],
                bgmDescription: '',
                speechText: '欢迎收看本期节目',
                spokenKeywords: []
              }
            ]
          }
        })
      } as never,
      vramArbiter: {} as never,
      mainQueue: {} as never,
      vectorStore: {} as never,
      resolveMediaFile: vi.fn().mockResolvedValue({
        mediaPath: 'G:\\video\\interview.mp4',
        allowedRoots: ['G:\\video']
      }),
      resolveSpeechTranscript: vi.fn().mockResolvedValue(null),
      now: () => 2000
    })

    await (
      orch as unknown as {
        runStage3SegmentWithRetry: (...args: unknown[]) => Promise<unknown>
      }
    ).runStage3SegmentWithRetry(
      makeJobState({ currentWave: 'stage3' }),
      row,
      makeConfig(),
      'standard',
      'v1'
    )

    expect(dao.commitStage3Summary).toHaveBeenCalledTimes(1)
    const committedSummary = (dao.commitStage3Summary as ReturnType<typeof vi.fn>).mock.calls[0][4]
    expect(committedSummary.segments).toHaveLength(1)
    expect(committedSummary.segments[0].speechText).toBe('欢迎收看本期节目')
  })
})
