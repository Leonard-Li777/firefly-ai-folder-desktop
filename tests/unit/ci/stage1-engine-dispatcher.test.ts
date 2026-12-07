import { describe, it, expect } from 'vitest'
// @ts-ignore CommonJS 纯函数模块
import stage1 from '../../../scripts/ci/stage1-engine-dispatcher.cjs'

const {
  buildCorrelationId,
  resolveEnvelopeUrl,
  selectMatchedWorkflowRun,
  evaluateEngineReadiness
} = stage1

describe('stage1-engine-dispatcher (v2.5 Slice V2-1 PR 2)', () => {
  it('buildCorrelationId 生成全局唯一且含 run_attempt 的追踪 ID', () => {
    expect(
      buildCorrelationId({
        orchestrationId: 'orch-20261207',
        runId: '47770300038',
        runAttempt: '2'
      })
    ).toBe('orch-20261207:47770300038:2')
    expect(() => buildCorrelationId({ orchestrationId: '', runId: '1' })).toThrow()
  })

  it('resolveEnvelopeUrl 按 publish_mode 严格隔离 candidate 与 official 路径', () => {
    expect(
      resolveEnvelopeUrl({
        r2BaseUrl: 'https://download.iocn.cn/firefly-ai-folder/',
        engineId: 'firefly-omni',
        publishMode: 'candidate',
        candidateVersion: 'v4.0.3'
      })
    ).toBe(
      'https://download.iocn.cn/firefly-ai-folder/candidates/v4.0.3/hot-engines/firefly-omni.json'
    )

    expect(
      resolveEnvelopeUrl({
        r2BaseUrl: 'https://download.iocn.cn/firefly-ai-folder',
        engineId: 'firefly-omni',
        publishMode: 'official'
      })
    ).toBe('https://download.iocn.cn/firefly-ai-folder/hot-engines/firefly-omni.json')
  })

  describe('selectMatchedWorkflowRun 精确匹配、排除已取消旧 Run 与 head_sha 锚定', () => {
    const t0 = Date.parse('2026-12-07T07:00:00Z')
    const cid = 'orch-1:100:1'

    it('排除已取消旧 Run 与时间窗外 Run，精确锁定唯一目标 Run', () => {
      const runs = [
        {
          id: 1,
          display_title: `omni [${cid}]`,
          conclusion: 'cancelled',
          created_at: '2026-12-07T07:00:05Z',
          head_sha: 'aaa'
        },
        {
          id: 2,
          display_title: `omni [${cid}]`,
          conclusion: null,
          created_at: '2026-12-07T06:50:00Z',
          head_sha: 'aaa'
        },
        {
          id: 3,
          display_title: `omni [${cid}]`,
          conclusion: null,
          created_at: '2026-12-07T07:00:10Z',
          head_sha: 'aaa'
        }
      ]
      const res = selectMatchedWorkflowRun(runs, {
        correlationId: cid,
        dispatchStartedAtMs: t0,
        expectedHeadSha: 'aaa'
      })
      expect(res.status).toBe('matched')
      expect(res.run.id).toBe(3)
    })

    it('命中多条同 correlation_id 活跃 Run 时立即 Fail-Closed 返回 ambiguous', () => {
      const runs = [
        {
          id: 10,
          display_title: `omni [${cid}]`,
          conclusion: null,
          created_at: '2026-12-07T07:00:05Z',
          head_sha: 'aaa'
        },
        {
          id: 11,
          display_title: `omni [${cid}]`,
          conclusion: null,
          created_at: '2026-12-07T07:00:08Z',
          head_sha: 'aaa'
        }
      ]
      const res = selectMatchedWorkflowRun(runs, {
        correlationId: cid,
        dispatchStartedAtMs: t0,
        expectedHeadSha: 'aaa'
      })
      expect(res.status).toBe('ambiguous')
      expect(res.count).toBe(2)
    })

    it('head_sha 与 root_release_sha 子仓 gitlink 不一致时 Fail-Closed', () => {
      const runs = [
        {
          id: 20,
          display_title: `omni [${cid}]`,
          conclusion: null,
          created_at: '2026-12-07T07:00:05Z',
          head_sha: 'wrong-sha'
        }
      ]
      const res = selectMatchedWorkflowRun(runs, {
        correlationId: cid,
        dispatchStartedAtMs: t0,
        expectedHeadSha: 'expected-sha'
      })
      expect(res.status).toBe('head_sha_mismatch')
      expect(res.actualHeadSha).toBe('wrong-sha')
    })
  })

  describe('evaluateEngineReadiness 全平台产物四态就绪判据', () => {
    const envelope = {
      version: '0.1.10',
      platforms: {
        'win32-x64': { url: 'https://r2/win.zip', size: 1000 },
        'darwin-arm64': { url: 'https://r2/mac-arm.zip', size: 2000 }
      }
    }

    it('态 1：信封缺失 -> envelope_missing', () => {
      expect(evaluateEngineReadiness(null, {})).toMatchObject({
        ready: false,
        reason: 'envelope_missing'
      })
    })

    it('态 2：信封在但缺平台二进制 -> platform_missing', () => {
      const res = evaluateEngineReadiness(envelope, {
        'win32-x64': { status: 200, contentLength: 1000 },
        'darwin-arm64': { status: 404, contentLength: 0 }
      })
      expect(res.ready).toBe(false)
      expect(res.reason).toBe('platform_missing')
      expect(res.missingPlatforms).toEqual(['darwin-arm64'])
    })

    it('态 3：字节大小不符（截断半成品） -> size_mismatch', () => {
      const res = evaluateEngineReadiness(envelope, {
        'win32-x64': { status: 200, contentLength: 1000 },
        'darwin-arm64': { status: 200, contentLength: 1999 }
      })
      expect(res.ready).toBe(false)
      expect(res.reason).toBe('size_mismatch')
      expect(res.mismatchedPlatforms).toEqual([
        { platform: 'darwin-arm64', expectedSize: 2000, actualSize: 1999 }
      ])
    })

    it('态 4：全平台 HEAD 200 且 size 一致 -> all_platforms_ready', () => {
      const res = evaluateEngineReadiness(envelope, {
        'win32-x64': { status: 200, contentLength: 1000 },
        'darwin-arm64': { status: 200, contentLength: 2000 }
      })
      expect(res).toMatchObject({ ready: true, reason: 'all_platforms_ready' })
    })
  })
})
