import '@test/mocks/electron-mock'
import { describe, it, expect, vi } from 'vitest'
import { PathCosineService } from '@firefly/core-engine'
import {
  OrganizeVectorMatchOrchestrator,
  type CosineStreamProgressEvent
} from '../organize-vector-match-orchestrator'

function makeUnitVec(dim: number, seed: number): number[] {
  const vec = new Array<number>(dim)
  let sumSq = 0
  for (let i = 0; i < dim; i++) {
    const v = Math.sin(seed * 13.37 + i * 0.71)
    vec[i] = v
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq) || 1
  return vec.map(v => v / norm)
}

function createOrchestrator() {
  return new OrganizeVectorMatchOrchestrator({
    getDb: () => null,
    getConfig: () =>
      ({
        getValue: (key: string) => {
          if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
          if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
          return undefined
        }
      }) as any,
    getOmniService: () =>
      ({
        batchEmbedText: vi.fn().mockResolvedValue({ vectors: [] })
      }) as any,
    getCosineService: () => PathCosineService.getInstance()
  })
}

describe('OrganizeVectorMatchOrchestrator streaming & compact protocol (Ticket 02 & 04)', () => {
  it('3,500 文件按 1,000 分 4 批执行，结果与全量单批等价且携带递增 batchSeq 进度', async () => {
    const dim = 32
    const paths = ['工作/合同', '工作/财务', '生活/照片', '学习/论文']
    const injectedPathVectors: Record<string, number[]> = {}
    paths.forEach((p, idx) => {
      injectedPathVectors[p] = makeUnitVec(dim, 100 + idx)
    })

    const fileIds: number[] = []
    const injectedFileVectors: Record<number, number[]> = {}
    for (let i = 1; i <= 3500; i++) {
      fileIds.push(i)
      injectedFileVectors[i] = makeUnitVec(dim, i)
    }

    const orchestrator = createOrchestrator()
    const progressEvents: CosineStreamProgressEvent[] = []
    const chunkSizes: number[] = []

    const streamed = await orchestrator.execute(
      {
        taskId: 'task-3500',
        fileIds,
        paths,
        injectedPathVectors,
        injectedFileVectors
      },
      undefined,
      {
        taskId: 'task-3500',
        chunkSize: 1000,
        yieldIntervalFiles: 250,
        onStreamProgress: evt => progressEvents.push(evt),
        onChunkResult: chunk => chunkSizes.push(chunk.fileIds.length)
      }
    )

    expect(streamed.cancelled).toBeFalsy()
    expect(chunkSizes).toEqual([1000, 1000, 1000, 500])
    expect(progressEvents[0]).toMatchObject({
      taskId: 'task-3500',
      batchSeq: 1,
      phase: 'prepare',
      processedFiles: 0,
      totalFiles: 3500
    })
    const matchingEvents = progressEvents.filter(e => e.phase === 'matching')
    expect(matchingEvents.map(e => e.processedFiles)).toEqual([1000, 2000, 3000, 3500])
    // batchSeq 严格单调递增
    for (let i = 1; i < progressEvents.length; i++) {
      expect(progressEvents[i].batchSeq).toBeGreaterThan(progressEvents[i - 1].batchSeq)
    }

    // 与全量单批执行结果完全等价
    const fullSingle = await orchestrator.execute(
      {
        taskId: 'task-full',
        fileIds,
        paths,
        injectedPathVectors,
        injectedFileVectors
      },
      undefined,
      {
        taskId: 'task-full',
        chunkSize: 5000,
        yieldIntervalFiles: 5000
      }
    )

    expect(Object.keys(streamed.matches || {}).length).toBe(3500)
    for (const sampleId of [1, 500, 1001, 2500, 3500]) {
      expect(streamed.matches?.[sampleId]).toEqual(fullSingle.matches?.[sampleId])
    }
  })

  it('compact=true 仅返回 pathTable + compactMatches 并严格省略旧 matches 字段', async () => {
    const dim = 16
    const paths = ['项目/前端', '项目/后端']
    const injectedPathVectors: Record<string, number[]> = {
      '项目/前端': makeUnitVec(dim, 1),
      '项目/后端': makeUnitVec(dim, 2)
    }
    const injectedFileVectors: Record<number, number[]> = {
      10: makeUnitVec(dim, 1),
      20: makeUnitVec(dim, 2)
    }

    const orchestrator = createOrchestrator()
    const compactRes = await orchestrator.execute({
      taskId: 'task-compact',
      compact: true,
      fileIds: [10, 20],
      paths,
      injectedPathVectors,
      injectedFileVectors
    })

    expect(compactRes.compact).toBe(true)
    expect('matches' in compactRes).toBe(false)
    expect(Array.isArray(compactRes.pathTable)).toBe(true)
    expect(compactRes.pathTable!.length).toBeGreaterThan(0)
    expect(compactRes.compactMatches?.[10]?.length).toBeGreaterThan(0)
    const [pathIdx, score, isLeafFlag] = compactRes.compactMatches![10][0]
    expect(compactRes.pathTable![pathIdx]).toBe('项目/前端')
    expect(score).toBeGreaterThan(0.5)
    expect(isLeafFlag === 0 || isLeafFlag === 1).toBe(true)
  })

  it('暂停后点击取消在 < 300ms 内中止并丢弃未完成缓冲', async () => {
    const dim = 16
    const paths = ['A/B', 'C/D']
    const injectedPathVectors = { 'A/B': makeUnitVec(dim, 1), 'C/D': makeUnitVec(dim, 2) }
    const fileIds = Array.from({ length: 2000 }, (_, i) => i + 1)
    const injectedFileVectors: Record<number, number[]> = {}
    for (const id of fileIds) injectedFileVectors[id] = makeUnitVec(dim, id)

    const orchestrator = createOrchestrator()
    const abortController = new AbortController()
    let paused = false
    let resumeResolve: (() => void) | null = null

    const runPromise = orchestrator.execute(
      {
        taskId: 'task-pause-cancel',
        fileIds,
        paths,
        injectedPathVectors,
        injectedFileVectors
      },
      undefined,
      {
        taskId: 'task-pause-cancel',
        chunkSize: 500,
        signal: abortController.signal,
        waitIfPaused: async () => {
          while (paused && !abortController.signal.aborted) {
            await new Promise<void>(resolve => {
              resumeResolve = resolve
            })
          }
        },
        onChunkResult: () => {
          // 第 1 批完成后立即进入暂停态
          paused = true
        }
      }
    )

    // 等待进入暂停态
    await new Promise(resolve => setTimeout(resolve, 40))
    const cancelStart = Date.now()
    abortController.abort()
    resumeResolve?.()

    const res = await runPromise
    const cancelElapsed = Date.now() - cancelStart

    expect(res.cancelled).toBe(true)
    expect(cancelElapsed).toBeLessThan(300)
    expect(Object.keys(res.matches || {}).length).toBe(0)
  })
})
