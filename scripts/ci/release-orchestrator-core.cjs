/**
 * Release Orchestrator Core (v2.5 Frozen Spec — Slice V2-1 PR 1)
 *
 * 零外部运行时依赖纯函数模块：供公开桌面仓 release-orchestrator.yml 与 Vitest 单测共同消费。
 * 严格遵循 v2.5 规格：
 * - 优先级 1：文档白名单前置（docs/**、*.md），根仓与子仓均直接跳过；
 * - 优先级 2：8 仓 Gitlink 穷尽归属 + 未知 Gitlink Fail-Closed；
 * - 锁同步豁免：apps/desktop 仅变更 preset-resources.lock.json 且 sha256 === latest.json.lockSha256 时 d_desktop=false；
 * - 未知子仓路径归属自身子仓维度；仅根仓非 Gitlink 未知路径归 d_desktop=true；
 * - 对称版本单调性预检（omni / engine + desktop）与候选作废标识；
 * - 通用联动与依赖谓词（need_desktop = d_desktop || d_omni || d_engine）；
 * - 下游门控真值表与五维基线推进纯函数。
 */
'use strict'

const VALID_FORCE_STAGES = new Set(['stage0.5', 'stage1', 'stage2', 'stage3b', 'stage3a'])

const KNOWN_ROOT_GITLINKS = Object.freeze({
  'apps/omni': 'omni',
  'apps/omni/omni-pro': 'omni',
  'apps/firefly-ai-engine': 'engine',
  'apps/firefly-resources': 'resources',
  'apps/desktop': 'desktop',
  'apps/desktop/pro': 'desktop',
  'apps/ai-folder-organize': 'external'
})

const LOCK_FILE_REL_PATHS = new Set([
  'preset-resources.lock.json',
  'extraResources/configs/preset-resources.lock.json',
  'pro/extraResources/configs/preset-resources.lock.json'
])

function normalizeRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

function isDocOnlyPath(relPath) {
  const norm = normalizeRelPath(relPath)
  if (!norm) return false
  if (norm === 'docs' || norm.startsWith('docs/')) return true
  if (norm.toLowerCase().endsWith('.md')) return true
  return false
}

function parseSemverCore(ver) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(ver || '').trim())
  if (!m) return null
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)]
}

function compareSemverCore(a, b) {
  const pa = parseSemverCore(a)
  const pb = parseSemverCore(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

/**
 * 解析 force_stages 逗号分隔枚举，遇到非法阶段名立即抛错（Fail-Closed）。
 */
function parseForceStages(raw, options = {}) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return new Set()
  if (options.isPrepareReleaseAutoDispatch) {
    throw new Error('prepare-release 自动派发严禁携带 force_stages')
  }
  const set = new Set()
  for (const token of trimmed.split(',')) {
    const s = token.trim()
    if (!s) continue
    if (!VALID_FORCE_STAGES.has(s)) {
      throw new Error(`非法的 force_stages 枚举值: "${s}"`)
    }
    set.add(s)
  }
  return set
}

/**
 * 两级 Diff 与 8 仓 Gitlink 穷尽映射（纯函数）
 */
function detectChangedDimensions(input) {
  const {
    changedRootPaths = [],
    changedRootGitlinks = [],
    subrepoChangedPaths = {},
    desktopLockInfo = {}
  } = input || {}

  const dims = {
    d_omni: false,
    d_engine: false,
    d_resource: false,
    d_plugin: false,
    d_desktop: false
  }

  let skippedDocPathsCount = 0
  let totalChangedFilesCount = 0
  let lockSyncExempted = false
  const ignoredExternalRepos = []

  // 1. 先检查根仓变更 gitlink（穷尽映射，未知 Gitlink 立即 Fail-Closed）
  for (const rawGitlink of changedRootGitlinks) {
    const gitlink = normalizeRelPath(rawGitlink)
    const target = KNOWN_ROOT_GITLINKS[gitlink]
    if (!target) {
      throw new Error(`发现未登记的未知根仓 Gitlink（Fail-Closed 阻断）: ${gitlink}`)
    }
    if (target === 'external') {
      ignoredExternalRepos.push(gitlink)
      continue
    }
    if (target === 'omni') {
      const paths = subrepoChangedPaths[gitlink]
      if (Array.isArray(paths) && paths.length > 0) {
        let nonDoc = 0
        for (const sp of paths) {
          totalChangedFilesCount++
          if (isDocOnlyPath(sp)) {
            skippedDocPathsCount++
          } else {
            nonDoc++
          }
        }
        if (nonDoc > 0) dims.d_omni = true
      } else {
        dims.d_omni = true
      }
    } else if (target === 'engine') {
      const paths = subrepoChangedPaths[gitlink]
      if (Array.isArray(paths) && paths.length > 0) {
        let nonDoc = 0
        for (const sp of paths) {
          totalChangedFilesCount++
          if (isDocOnlyPath(sp)) {
            skippedDocPathsCount++
          } else {
            nonDoc++
          }
        }
        if (nonDoc > 0) dims.d_engine = true
      } else {
        dims.d_engine = true
      }
    } else if (target === 'resources') {
      const paths = subrepoChangedPaths[gitlink]
      if (Array.isArray(paths) && paths.length > 0) {
        for (const sp of paths) {
          const normSp = normalizeRelPath(sp)
          totalChangedFilesCount++
          if (isDocOnlyPath(normSp)) {
            skippedDocPathsCount++
            continue
          }
          if (normSp.startsWith('plugins/') || normSp.startsWith('packages/plugins/')) {
            dims.d_plugin = true
          } else {
            dims.d_resource = true
          }
        }
      } else {
        dims.d_resource = true
      }
    } else if (target === 'desktop') {
      const paths = subrepoChangedPaths[gitlink]
      if (Array.isArray(paths) && paths.length > 0) {
        const nonDocPaths = []
        for (const sp of paths) {
          const normSp = normalizeRelPath(sp)
          totalChangedFilesCount++
          if (isDocOnlyPath(normSp)) {
            skippedDocPathsCount++
            continue
          }
          nonDocPaths.push(normSp)
        }
        if (nonDocPaths.length > 0) {
          const onlyLockChanged = nonDocPaths.every(p => LOCK_FILE_REL_PATHS.has(p))
          const { currentLockSha256, latestOfficialLockSha256 } = desktopLockInfo
          if (
            onlyLockChanged &&
            currentLockSha256 &&
            latestOfficialLockSha256 &&
            currentLockSha256 === latestOfficialLockSha256
          ) {
            lockSyncExempted = true
          } else {
            dims.d_desktop = true
          }
        }
      } else {
        dims.d_desktop = true
      }
    }
  }

  // 2. 再检查根仓非 Gitlink 路径（文档白名单前置，其余未知路径 Fail-Closed 归 d_desktop）
  const gitlinkSet = new Set(changedRootGitlinks.map(normalizeRelPath))
  for (const rawPath of changedRootPaths) {
    const norm = normalizeRelPath(rawPath)
    if (!norm) continue
    if (gitlinkSet.has(norm) || KNOWN_ROOT_GITLINKS[norm]) {
      continue
    }
    totalChangedFilesCount++
    if (isDocOnlyPath(norm)) {
      skippedDocPathsCount++
      continue
    }
    dims.d_desktop = true
  }

  return {
    ...dims,
    skippedDocPathsCount,
    totalChangedFilesCount,
    lockSyncExempted,
    ignoredExternalRepos
  }
}

/**
 * 通用联动与完整 DAG 依赖公式（v2.5 §2.5）
 */
function computeDagPlan(dims) {
  const { d_omni, d_engine, d_resource, d_plugin, d_desktop } = dims
  const need_desktop = Boolean(d_desktop || d_omni || d_engine)
  const need_stage0_5 = Boolean(d_omni || d_engine || d_resource || d_plugin || d_desktop)
  const need_stage1 = Boolean(d_omni || d_engine)
  const need_lock_refresh = need_stage1
  const need_res_plugin = Boolean(d_resource || d_plugin)
  const need_stage2 = Boolean(need_res_plugin || need_lock_refresh)
  const need_offline_bundle = Boolean(need_desktop || need_res_plugin)

  return {
    need_desktop,
    need_stage0_5,
    need_stage1,
    need_lock_refresh,
    need_res_plugin,
    need_stage2,
    need_offline_bundle,
    stage2_requires_stage1: need_stage1,
    stage3b_requires_stage2: need_stage2,
    stage3a_requires_stage1: need_stage1,
    stage3a_requires_stage2: need_stage2,
    stage3a_requires_stage3b: need_offline_bundle,
    publish_mode: need_desktop ? 'candidate' : 'official'
  }
}

/**
 * 下游 Job 门控纯函数：覆盖 failure/cancelled/skipped × need_desktop 全真值表。
 */
function evaluateDownstreamGate({
  stage,
  dagPlan,
  upstreamResults = {},
  forceStages = new Set(),
  isCancelled = false
}) {
  if (isCancelled) {
    return { shouldRun: false, reason: 'workflow_cancelled' }
  }

  const needMap = {
    'stage0.5': dagPlan.need_stage0_5,
    stage1: dagPlan.need_stage1,
    stage2: dagPlan.need_stage2,
    stage3b: dagPlan.need_offline_bundle,
    stage3a: dagPlan.need_desktop
  }

  const requiredDepsMap = {
    'stage0.5': [],
    stage1: dagPlan.need_stage0_5 ? ['stage0.5'] : [],
    stage2: dagPlan.stage2_requires_stage1 ? ['stage1'] : [],
    stage3b: dagPlan.stage3b_requires_stage2 ? ['stage2'] : [],
    stage3a: [
      ...(dagPlan.stage3a_requires_stage1 ? ['stage1'] : []),
      ...(dagPlan.stage3a_requires_stage2 ? ['stage2'] : []),
      ...(dagPlan.stage3a_requires_stage3b ? ['stage3b'] : [])
    ]
  }

  const shouldNeed = Boolean(needMap[stage]) || forceStages.has(stage)
  if (!shouldNeed) {
    return { shouldRun: false, reason: 'not_needed' }
  }

  const requiredDeps = requiredDepsMap[stage] || []
  for (const dep of requiredDeps) {
    const res = upstreamResults[dep]
    if (res !== 'success') {
      return {
        shouldRun: false,
        reason: `upstream_${dep}_${res || 'missing'}`
      }
    }
  }

  for (const [dep, res] of Object.entries(upstreamResults)) {
    if (res === 'failure' || res === 'cancelled') {
      return {
        shouldRun: false,
        reason: `upstream_${dep}_${res}`
      }
    }
  }

  return {
    shouldRun: true,
    reason: forceStages.has(stage) && !needMap[stage] ? 'forced_rerun' : 'needed_and_ready'
  }
}

/**
 * 对称版本单调性预检（omni / engine + desktop 双侧校验，不可被 force_stages 绕过）
 */
function checkVersionMonotonicity({
  dims,
  omniVersion,
  lockedOmniVersion,
  engineVersion,
  lockedEngineVersion,
  desktopVersion,
  latestOfficialDesktopVersion,
  stagingCandidateVersion
}) {
  const errors = []
  let supersededRequired = false

  if (dims.d_omni) {
    const cmp = compareSemverCore(omniVersion, lockedOmniVersion)
    if (cmp === null || cmp <= 0) {
      errors.push(`omni 版本 (${omniVersion}) 必须严格高于锁基线 (${lockedOmniVersion})`)
    }
  }

  if (dims.d_engine) {
    const cmp = compareSemverCore(engineVersion, lockedEngineVersion)
    if (cmp === null || cmp <= 0) {
      errors.push(`engine 版本 (${engineVersion}) 必须严格高于锁基线 (${lockedEngineVersion})`)
    }
  }

  if (dims.d_desktop) {
    const cmpOfficial = compareSemverCore(desktopVersion, latestOfficialDesktopVersion)
    if (cmpOfficial === null || cmpOfficial <= 0) {
      errors.push(
        `desktop 版本 (${desktopVersion}) 必须严格高于线上最新正式版 (${latestOfficialDesktopVersion})`
      )
    }
    if (
      stagingCandidateVersion &&
      compareSemverCore(desktopVersion, stagingCandidateVersion) === 0
    ) {
      supersededRequired = true
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    supersededRequired
  }
}

/**
 * 五维独立成功基线推进纯函数（绝不推进未变更维度）
 */
function computeDimensionsToAdvance({
  dims,
  need_desktop,
  promoted = false,
  stage2Result = 'skipped',
  stage3bResult = 'skipped'
}) {
  const candidates = ['omni', 'engine', 'resource', 'plugin', 'desktop']
  const dimFlagMap = {
    omni: Boolean(dims.d_omni),
    engine: Boolean(dims.d_engine),
    resource: Boolean(dims.d_resource),
    plugin: Boolean(dims.d_plugin),
    desktop: Boolean(dims.d_desktop)
  }

  if (need_desktop) {
    if (!promoted) return []
    return candidates.filter(k => dimFlagMap[k])
  }

  if (stage2Result === 'success' && stage3bResult === 'success') {
    return ['resource', 'plugin'].filter(k => dimFlagMap[k])
  }
  return []
}

/**
 * 脱敏 Stage 0 Summary 格式化（严禁输出私有路径或 commit 标题）
 */
function formatSanitizedStage0Summary({
  rootReleaseSha,
  prevReleaseSha,
  detection,
  dagPlan,
  dryRun = true
}) {
  const lines = [
    `### Stage 0 变更检测与 DAG 计划 (${dryRun ? 'Shadow Dry-Run' : 'Active'})`,
    `- **Root Release SHA**: \`${rootReleaseSha || 'N/A'}\``,
    `- **Guard Prev SHA (Merge-Base)**: \`${prevReleaseSha || 'N/A'}\``,
    `- **变更计数**: total=${detection.totalChangedFilesCount}, skipped_docs=${detection.skippedDocPathsCount}, lock_sync_exempted=${detection.lockSyncExempted}`,
    `- **五维矩阵**: \`d_omni=${detection.d_omni}\`, \`d_engine=${detection.d_engine}\`, \`d_resource=${detection.d_resource}\`, \`d_plugin=${detection.d_plugin}\`, \`d_desktop=${detection.d_desktop}\``,
    `- **DAG 计划**: \`need_stage0_5=${dagPlan.need_stage0_5}\`, \`need_stage1=${dagPlan.need_stage1}\`, \`need_stage2=${dagPlan.need_stage2}\`, \`need_offline_bundle=${dagPlan.need_offline_bundle}\`, \`need_desktop=${dagPlan.need_desktop}\`, \`publish_mode=${dagPlan.publish_mode}\``
  ]
  return lines.join('\n')
}

module.exports = {
  VALID_FORCE_STAGES,
  KNOWN_ROOT_GITLINKS,
  isDocOnlyPath,
  parseSemverCore,
  compareSemverCore,
  parseForceStages,
  detectChangedDimensions,
  computeDagPlan,
  evaluateDownstreamGate,
  checkVersionMonotonicity,
  computeDimensionsToAdvance,
  formatSanitizedStage0Summary
}
