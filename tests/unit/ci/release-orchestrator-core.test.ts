import { describe, it, expect } from 'vitest'
// @ts-ignore CommonJS 纯函数模块
import core from '../../../scripts/ci/release-orchestrator-core.cjs'

const {
  isDocOnlyPath,
  parseForceStages,
  detectChangedDimensions,
  computeDagPlan,
  evaluateDownstreamGate,
  checkVersionMonotonicity,
  computeDimensionsToAdvance,
  formatSanitizedStage0Summary
} = core

describe('release-orchestrator-core (v2.5 Slice V2-1 PR 1)', () => {
  describe('文档白名单前置 & 8 仓 Gitlink 穷尽映射', () => {
    it('仅 docs/** 或 *.md 变更时全部维度为 false 且记录 skippedDocPathsCount', () => {
      const res = detectChangedDimensions({
        changedRootPaths: ['docs/specs/foo.md', 'README.md'],
        changedRootGitlinks: ['apps/desktop'],
        subrepoChangedPaths: {
          'apps/desktop': ['docs/guide.md', 'CHANGELOG.md']
        }
      })
      expect(res).toMatchObject({
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: false,
        d_desktop: false,
        skippedDocPathsCount: 4,
        totalChangedFilesCount: 4
      })
      const plan = computeDagPlan(res)
      expect(plan.need_stage0_5).toBe(false)
      expect(plan.need_desktop).toBe(false)
      expect(plan.need_offline_bundle).toBe(false)
    })

    it('未登记的未知根仓 Gitlink 必须 Fail-Closed 抛错', () => {
      expect(() =>
        detectChangedDimensions({
          changedRootGitlinks: ['apps/unknown-module']
        })
      ).toThrow(/未登记的未知根仓 Gitlink/)
    })

    it('独立外部仓 apps/ai-folder-organize 不触发桌面发版编排', () => {
      const res = detectChangedDimensions({
        changedRootGitlinks: ['apps/ai-folder-organize']
      })
      expect(res.ignoredExternalRepos).toEqual(['apps/ai-folder-organize'])
      expect(computeDagPlan(res).need_stage0_5).toBe(false)
    })

    it('子仓未知路径归属自身子仓维度（omni/engine/resources 不误归 desktop 或漏编）', () => {
      const omniRes = detectChangedDimensions({
        changedRootGitlinks: ['apps/omni/omni-pro'],
        subrepoChangedPaths: { 'apps/omni/omni-pro': ['Cargo.lock'] }
      })
      expect(omniRes.d_omni).toBe(true)
      expect(omniRes.d_desktop).toBe(false)
      expect(computeDagPlan(omniRes).need_desktop).toBe(true)

      const engineRes = detectChangedDimensions({
        changedRootGitlinks: ['apps/firefly-ai-engine'],
        subrepoChangedPaths: { 'apps/firefly-ai-engine': ['CMakeLists.txt'] }
      })
      expect(engineRes.d_engine).toBe(true)
      expect(computeDagPlan(engineRes).need_desktop).toBe(true)

      const resRepo = detectChangedDimensions({
        changedRootGitlinks: ['apps/firefly-resources'],
        subrepoChangedPaths: { 'apps/firefly-resources': ['scripts/unknown.js'] }
      })
      expect(resRepo.d_resource).toBe(true)
      expect(resRepo.d_desktop).toBe(false)
      expect(computeDagPlan(resRepo).need_desktop).toBe(false)
    })

    it('根仓非 Gitlink 未知路径（如 packages/**、pnpm-lock.yaml）归 d_desktop=true', () => {
      const res = detectChangedDimensions({
        changedRootPaths: ['pnpm-lock.yaml']
      })
      expect(res.d_desktop).toBe(true)
      expect(computeDagPlan(res).need_desktop).toBe(true)
    })

    it('锁 PR 已合并后仅变更 preset-resources.lock.json 且 sha256 匹配 latest.json.lockSha256 时豁免 d_desktop', () => {
      const res = detectChangedDimensions({
        changedRootGitlinks: ['apps/desktop', 'apps/firefly-resources'],
        subrepoChangedPaths: {
          'apps/desktop': ['pro/extraResources/configs/preset-resources.lock.json'],
          'apps/firefly-resources': ['plugins/ocr/v2.ffp']
        },
        desktopLockInfo: {
          currentLockSha256: 'abc123',
          latestOfficialLockSha256: 'abc123'
        }
      })
      expect(res.lockSyncExempted).toBe(true)
      expect(res.d_desktop).toBe(false)
      expect(res.d_plugin).toBe(true)
      const plan = computeDagPlan(res)
      expect(plan.need_desktop).toBe(false)
      expect(plan.publish_mode).toBe('official')
    })

    it('锁文件 sha256 不匹配 latestOfficialLockSha256 时不豁免，d_desktop=true', () => {
      const res = detectChangedDimensions({
        changedRootGitlinks: ['apps/desktop'],
        subrepoChangedPaths: {
          'apps/desktop': ['pro/extraResources/configs/preset-resources.lock.json']
        },
        desktopLockInfo: {
          currentLockSha256: 'new-hash',
          latestOfficialLockSha256: 'old-hash'
        }
      })
      expect(res.lockSyncExempted).toBe(false)
      expect(res.d_desktop).toBe(true)
    })
  })

  describe('DAG 联动公式与 Stage 门控真值表', () => {
    it('5 类核心变更场景完全符合 v2.5 表', () => {
      // 1) 仅插件
      const p1 = computeDagPlan({
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: true,
        d_desktop: false
      })
      expect([
        p1.need_stage0_5,
        p1.need_stage1,
        p1.need_stage2,
        p1.need_offline_bundle,
        p1.need_desktop
      ]).toEqual([true, false, true, true, false])

      // 2) 仅 desktop
      const p2 = computeDagPlan({
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: false,
        d_desktop: true
      })
      expect([
        p2.need_stage0_5,
        p2.need_stage1,
        p2.need_stage2,
        p2.need_offline_bundle,
        p2.need_desktop
      ]).toEqual([true, false, false, true, true])
      expect(p2.stage3a_requires_stage3b).toBe(true)

      // 3) omni 变更（无插件）
      const p3 = computeDagPlan({
        d_omni: true,
        d_engine: false,
        d_resource: false,
        d_plugin: false,
        d_desktop: false
      })
      expect([
        p3.need_stage0_5,
        p3.need_stage1,
        p3.need_stage2,
        p3.need_offline_bundle,
        p3.need_desktop
      ]).toEqual([true, true, true, true, true])
      expect(p3.stage3a_requires_stage1).toBe(true)
      expect(p3.stage3a_requires_stage2).toBe(true)
      expect(p3.stage3a_requires_stage3b).toBe(true)

      // 4) desktop + plugin 联合：stage3a 必须等待 stage2 与 stage3b
      const p4 = computeDagPlan({
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: true,
        d_desktop: true
      })
      expect(p4.stage3a_requires_stage2).toBe(true)
      expect(p4.stage3a_requires_stage3b).toBe(true)
    })

    it('下游门控覆盖 upstream failure / cancelled / skipped × need_desktop 真值表', () => {
      const desktopOnly = computeDagPlan({
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: false,
        d_desktop: true
      })
      // desktop-only 时 stage1/stage2 合法 skipped，stage3b success ➔ stage3a 必须放行
      expect(
        evaluateDownstreamGate({
          stage: 'stage3a',
          dagPlan: desktopOnly,
          upstreamResults: {
            'stage0.5': 'success',
            stage1: 'skipped',
            stage2: 'skipped',
            stage3b: 'success'
          }
        })
      ).toEqual({ shouldRun: true, reason: 'needed_and_ready' })

      // stage3b 失败时 stage3a 必须阻断
      expect(
        evaluateDownstreamGate({
          stage: 'stage3a',
          dagPlan: desktopOnly,
          upstreamResults: {
            'stage0.5': 'success',
            stage1: 'skipped',
            stage2: 'skipped',
            stage3b: 'failure'
          }
        }).shouldRun
      ).toBe(false)

      // forceStages 严禁绕过失败的必须依赖
      expect(
        evaluateDownstreamGate({
          stage: 'stage3a',
          dagPlan: desktopOnly,
          upstreamResults: {
            'stage0.5': 'success',
            stage1: 'skipped',
            stage2: 'skipped',
            stage3b: 'failure'
          },
          forceStages: new Set(['stage3a'])
        }).shouldRun
      ).toBe(false)

      // 工作流 cancelled 时全部阻断
      expect(
        evaluateDownstreamGate({
          stage: 'stage3a',
          dagPlan: desktopOnly,
          upstreamResults: {
            'stage0.5': 'success',
            stage1: 'skipped',
            stage2: 'skipped',
            stage3b: 'success'
          },
          isCancelled: true
        }).shouldRun
      ).toBe(false)
    })
  })

  describe('对称版本单调性、force_stages、基线推进与脱敏 Summary', () => {
    it('版本单调性校验拒绝降级或同版本覆盖，重打候选要求 supersededRequired=true', () => {
      const bad = checkVersionMonotonicity({
        dims: { d_omni: true, d_desktop: true },
        omniVersion: '0.1.9',
        lockedOmniVersion: '0.1.9',
        desktopVersion: '4.0.2',
        latestOfficialDesktopVersion: '4.0.2'
      })
      expect(bad.ok).toBe(false)
      expect(bad.errors.length).toBe(2)

      const rerunCand = checkVersionMonotonicity({
        dims: { d_desktop: true },
        desktopVersion: '4.0.3',
        latestOfficialDesktopVersion: '4.0.2',
        stagingCandidateVersion: '4.0.3'
      })
      expect(rerunCand.ok).toBe(true)
      expect(rerunCand.supersededRequired).toBe(true)
    })

    it('parseForceStages 拦截 prepare-release 自动携带及非法枚举', () => {
      expect(() => parseForceStages('stage1', { isPrepareReleaseAutoDispatch: true })).toThrow()
      expect(() => parseForceStages('stage99')).toThrow()
      expect(Array.from(parseForceStages('stage1, stage3a'))).toEqual(['stage1', 'stage3a'])
    })

    it('computeDimensionsToAdvance 仅推进本次变更且已闭环的维度（含 desktop）', () => {
      const dims = {
        d_omni: true,
        d_engine: false,
        d_resource: false,
        d_plugin: true,
        d_desktop: false
      }
      // 联合发版：未转正不推进
      expect(computeDimensionsToAdvance({ dims, need_desktop: true, promoted: false })).toEqual([])
      // 联合发版：转正后仅推进变更维度
      expect(computeDimensionsToAdvance({ dims, need_desktop: true, promoted: true })).toEqual([
        'omni',
        'plugin'
      ])

      // 纯 desktop 变更转正后必须推进 desktop
      expect(
        computeDimensionsToAdvance({
          dims: {
            d_omni: false,
            d_engine: false,
            d_resource: false,
            d_plugin: false,
            d_desktop: true
          },
          need_desktop: true,
          promoted: true
        })
      ).toEqual(['desktop'])

      // 纯插件热发：Stage 3b 失败时不推进任何维度
      const pluginDims = {
        d_omni: false,
        d_engine: false,
        d_resource: false,
        d_plugin: true,
        d_desktop: false
      }
      expect(
        computeDimensionsToAdvance({
          dims: pluginDims,
          need_desktop: false,
          stage2Result: 'success',
          stage3bResult: 'failure'
        })
      ).toEqual([])
      expect(
        computeDimensionsToAdvance({
          dims: pluginDims,
          need_desktop: false,
          stage2Result: 'success',
          stage3bResult: 'success'
        })
      ).toEqual(['plugin'])
    })

    it('formatSanitizedStage0Summary 不泄露任何具体文件路径', () => {
      const det = detectChangedDimensions({
        changedRootGitlinks: ['apps/desktop/pro'],
        subrepoChangedPaths: { 'apps/desktop/pro': ['secret/private/file.ts'] }
      })
      const plan = computeDagPlan(det)
      const md = formatSanitizedStage0Summary({
        rootReleaseSha: '1111111',
        prevReleaseSha: '0000000',
        detection: det,
        dagPlan: plan,
        dryRun: true
      })
      expect(md).not.toContain('secret/private/file.ts')
      expect(md).toContain('d_desktop=true')
      expect(md).toContain('Shadow Dry-Run')
    })

    it('isDocOnlyPath 正确识别中英文文档路径', () => {
      expect(isDocOnlyPath('docs/specs/a.md')).toBe(true)
      expect(isDocOnlyPath('apps/desktop/README.md')).toBe(true)
      expect(isDocOnlyPath('apps/desktop/src/index.ts')).toBe(false)
    })
  })
})
