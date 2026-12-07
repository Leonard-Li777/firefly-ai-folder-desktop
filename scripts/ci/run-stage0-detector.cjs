/**
 * Stage 0 Change Detector CLI (v2.5 Slice V2-1 PR 1 — 影子模式与活跃模式通用)
 *
 * 在公开仓 apps/desktop Runner 内运行：
 * - 仅打印 d_* 布尔矩阵、SHA 与文件计数，严禁向 stdout 打印私有路径或 commit 标题；
 * - 校验 github.sha === root_release_sha 的 apps/desktop gitlink；
 * - 读取 R2 只读 latest.json（获取 lockSha256 / latestOfficialDesktopVersion）与 state.json 五维基线；
 * - 产出脱敏 GITHUB_OUTPUT 与 GITHUB_STEP_SUMMARY。
 */
'use strict'

const { execFileSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const core = require('./release-orchestrator-core.cjs')

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

async function fetchJsonSafe(url) {
  try {
    const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } })
    if (!res.ok) return { ok: false, status: res.status, data: null }
    return { ok: true, status: res.status, data: await res.json() }
  } catch (err) {
    return { ok: false, status: 0, error: String(err), data: null }
  }
}

function appendOutput(outputs) {
  const outFile = process.env.GITHUB_OUTPUT
  if (!outFile) return
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${String(v)}`)
  fs.appendFileSync(outFile, lines.join('\n') + '\n', 'utf8')
}

function appendSummary(markdown) {
  const sumFile = process.env.GITHUB_STEP_SUMMARY
  if (sumFile) {
    fs.appendFileSync(sumFile, markdown + '\n', 'utf8')
  }
  console.log(markdown)
}

async function main() {
  const rootCheckoutDir = process.env.ROOT_CHECKOUT_DIR || ''
  const rootReleaseSha = (process.env.INPUT_ROOT_RELEASE_SHA || '').trim()
  const githubSha = (process.env.GITHUB_SHA || '').trim()
  const dryRun = (process.env.INPUT_DRY_RUN || 'true').trim() !== 'false'
  const forceStagesRaw = (process.env.INPUT_FORCE_STAGES || '').trim()
  const r2BaseUrl = (
    process.env.R2_PUBLIC_BASE_URL || 'https://download.iocn.cn/firefly-ai-folder'
  ).replace(/\/+$/, '')

  // 1. 合法化 force_stages 枚举
  const forceStages = core.parseForceStages(forceStagesRaw, {
    isPrepareReleaseAutoDispatch: false
  })

  // 2. 若未检出私有根仓（例如未配 ROOT_REPO_READ_TOKEN 的影子预演），显式声明跳过真实 diff 仅做契约检查
  if (!rootCheckoutDir || !fs.existsSync(path.join(rootCheckoutDir, '.git'))) {
    const emptyDet = core.detectChangedDimensions({})
    const emptyPlan = core.computeDagPlan(emptyDet)
    const msg =
      core.formatSanitizedStage0Summary({
        rootReleaseSha: rootReleaseSha || 'N/A',
        prevReleaseSha: 'N/A (no root checkout)',
        detection: emptyDet,
        dagPlan: emptyPlan,
        dryRun
      }) +
      '\n> ℹ️ 未提供私有根仓检出（ROOT_REPO_READ_TOKEN 未配置或 dry-run 预演），已跳过跨仓 git diff。'
    appendSummary(msg)
    appendOutput({
      d_omni: false,
      d_engine: false,
      d_resource: false,
      d_plugin: false,
      d_desktop: false,
      need_stage0_5: false,
      need_stage1: false,
      need_stage2: false,
      need_offline_bundle: false,
      need_desktop: false,
      publish_mode: 'official',
      dry_run: dryRun
    })
    return
  }

  const targetSha = rootReleaseSha || runGit(['rev-parse', 'HEAD'], rootCheckoutDir)

  // 3. 锚定断言：github.sha === targetSha 中 apps/desktop 的 gitlink（并提取 omni / engine gitlink 供 Stage 1 锚定）
  const readGitlinkSha = subPath => {
    try {
      return runGit(['ls-tree', targetSha, subPath], rootCheckoutDir).split(/\s+/)[2] || ''
    } catch {
      return ''
    }
  }
  const desktopGitlinkSha = readGitlinkSha('apps/desktop')
  const omniGitlinkSha = readGitlinkSha('apps/omni')
  const engineGitlinkSha = readGitlinkSha('apps/firefly-ai-engine')
  if (rootReleaseSha && githubSha && desktopGitlinkSha && githubSha !== desktopGitlinkSha) {
    const msg = `❌ Stage 0 锚定失败: github.sha (${githubSha}) !== root_release_sha 的 apps/desktop gitlink (${desktopGitlinkSha})`
    if (!dryRun) {
      throw new Error(msg)
    }
    console.warn(`[Shadow Warning] ${msg}`)
  }

  // 4. 读取 R2 只读 latest.json 与 state.json 五维基线
  const latestResp = await fetchJsonSafe(`${r2BaseUrl}/latest.json`)
  const stateResp = await fetchJsonSafe(`${r2BaseUrl}/release-orchestrator/state.json`)
  const latestOfficialLockSha256 = latestResp.data?.lockSha256 || ''

  // 确定基线 SHA（影子模式下若 state.json 尚未 bootstrap，降级取 targetSha~1 仅用于影子观测）
  const stateMap = stateResp.data?.last_succeeded_sha || null
  let prevReleaseSha = ''
  if (stateMap && typeof stateMap === 'object') {
    const shas = Object.values(stateMap).filter(Boolean)
    if (shas.length > 0) {
      try {
        prevReleaseSha = runGit(['merge-base', '--octopus', ...shas], rootCheckoutDir)
      } catch {
        prevReleaseSha = shas[0]
      }
    }
  } else if (dryRun) {
    try {
      prevReleaseSha = runGit(['rev-parse', `${targetSha}~1`], rootCheckoutDir)
    } catch {
      prevReleaseSha = ''
    }
  } else {
    throw new Error(
      '❌ R2 release-orchestrator/state.json 不存在，请先执行 node scripts/release-sync.js init-orchestrator-state --from=<root_release_sha>'
    )
  }

  // 5. 计算根仓 diff（仅保留路径与模式，绝不打印具体私有路径）
  let changedRootPaths = []
  let changedRootGitlinks = []
  if (prevReleaseSha && prevReleaseSha !== targetSha) {
    const rawTree = runGit(
      ['diff-tree', '--no-commit-id', '-r', '--raw', prevReleaseSha, targetSha],
      rootCheckoutDir
    )
    for (const line of rawTree.split(/\r?\n/)) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      if (parts.length < 2) continue
      const meta = parts[0].trim().split(/\s+/)
      const relPath = parts[1].trim()
      const modeOld = meta[0]?.replace(/^:/, '')
      const modeNew = meta[1]
      if (modeOld === '160000' || modeNew === '160000') {
        changedRootGitlinks.push(relPath)
      } else {
        changedRootPaths.push(relPath)
      }
    }
  }

  // 读取当前 desktop 锁哈希用于锁 PR 豁免判断
  let currentLockSha256 = ''
  const lockCandidates = [
    path.join(process.cwd(), 'pro/extraResources/configs/preset-resources.lock.json'),
    path.join(process.cwd(), 'extraResources/configs/preset-resources.lock.json')
  ]
  for (const lp of lockCandidates) {
    if (fs.existsSync(lp)) {
      currentLockSha256 = crypto.createHash('sha256').update(fs.readFileSync(lp)).digest('hex')
      break
    }
  }

  const detection = core.detectChangedDimensions({
    changedRootPaths,
    changedRootGitlinks,
    subrepoChangedPaths: {},
    desktopLockInfo: {
      currentLockSha256,
      latestOfficialLockSha256
    }
  })
  const dagPlan = core.computeDagPlan(detection)

  const summary = core.formatSanitizedStage0Summary({
    rootReleaseSha: targetSha,
    prevReleaseSha,
    detection,
    dagPlan,
    dryRun
  })
  appendSummary(summary)

  appendOutput({
    target_sha: targetSha,
    prev_release_sha: prevReleaseSha,
    omni_gitlink_sha: omniGitlinkSha,
    engine_gitlink_sha: engineGitlinkSha,
    d_omni: detection.d_omni,
    d_engine: detection.d_engine,
    d_resource: detection.d_resource,
    d_plugin: detection.d_plugin,
    d_desktop: detection.d_desktop,
    need_stage0_5: dagPlan.need_stage0_5,
    need_stage1: dagPlan.need_stage1,
    need_stage2: dagPlan.need_stage2,
    need_offline_bundle: dagPlan.need_offline_bundle,
    need_desktop: dagPlan.need_desktop,
    publish_mode: dagPlan.publish_mode,
    force_stages_count: forceStages.size,
    dry_run: dryRun
  })
}

main().catch(err => {
  console.error('❌ [Stage 0] 执行失败:', err?.message || err)
  process.exit(1)
})
