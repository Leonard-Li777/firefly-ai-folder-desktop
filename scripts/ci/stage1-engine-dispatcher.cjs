/**
 * Stage 1 Cross-Repo Engine Dispatcher & Readiness Probe (v2.5 Frozen Spec — Slice V2-1 PR 2)
 *
 * 严格遵循 v2.5 规格：
 * - 独立细粒度 CROSS_REPO_DISPATCH_TOKEN（缺失即 Fail-Closed，严禁回退 GITHUB_TOKEN）；
 * - 唯一 correlation_id = <orchestration_id>:<run_id>:<run_attempt>；
 * - 强制以 ref=release 派发，并按 display_title + 非 cancelled + created_at >= dispatch - 60s 精确锁定唯一 Run；
 * - 命中 >1 条立即 Fail-Closed；命中后强断言 run.head_sha === expectedHeadSha；
 * - 引擎上传顺序「先五平台二进制 -> 最后写信封」，就绪探针与幂等预检共用全平台 HEAD 200 + Content-Length 校验纯函数；
 * - 主轮询 15s / 45m 硬超时，二次就绪轮询独立 15s / 10m（超时诊断码 resources_ready_timeout）；
 * - 单仓 failure/cancelled/timed_out 或超时时联带取消同 correlation_id 仍在运行的其他并行子仓 Run。
 */
'use strict'

const POLL_INTERVAL_MS = 15_000
const MAIN_TIMEOUT_MS = 45 * 60_000
const READY_TIMEOUT_MS = 10 * 60_000
const DISPATCH_WINDOW_SKEW_MS = 60_000
const API_RETRY_DELAYS_MS = [1_000, 2_000, 4_000]

function buildCorrelationId({ orchestrationId, runId, runAttempt }) {
  const o = String(orchestrationId || '').trim()
  const r = String(runId || '').trim()
  const a = String(runAttempt || '1').trim()
  if (!o || !r) {
    throw new Error('buildCorrelationId 缺少必填字段 orchestrationId 或 runId')
  }
  return `${o}:${r}:${a}`
}

function resolveEnvelopeUrl({ r2BaseUrl, engineId, publishMode, candidateVersion }) {
  const base = String(r2BaseUrl || 'https://download.iocn.cn/firefly-ai-folder').replace(/\/+$/, '')
  const id = String(engineId || '').trim()
  if (!id) throw new Error('resolveEnvelopeUrl 缺少 engineId')
  if (publishMode === 'candidate') {
    const ver = String(candidateVersion || '')
      .trim()
      .replace(/^v/, '')
    if (!ver) throw new Error('candidate 模式必须提供 candidateVersion')
    return `${base}/candidates/v${ver}/hot-engines/${id}.json`
  }
  return `${base}/hot-engines/${id}.json`
}

/**
 * 精确匹配跨仓派发的 Workflow Run（纯函数）
 */
function selectMatchedWorkflowRun(runs, { correlationId, dispatchStartedAtMs, expectedHeadSha }) {
  if (!Array.isArray(runs)) {
    return { status: 'pending' }
  }
  const minCreatedAt = Number(dispatchStartedAtMs || 0) - DISPATCH_WINDOW_SKEW_MS
  const matches = runs.filter(run => {
    if (!run) return false
    const title = String(run.display_title || run.name || '')
    if (!title.includes(correlationId)) return false
    // 排除已取消旧 Run
    if (run.conclusion === 'cancelled') return false
    const createdMs = Date.parse(run.created_at || '')
    if (!Number.isFinite(createdMs) || createdMs < minCreatedAt) return false
    return true
  })

  if (matches.length === 0) {
    return { status: 'pending' }
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      count: matches.length,
      runIds: matches.map(r => r.id)
    }
  }

  const matched = matches[0]
  if (expectedHeadSha && matched.head_sha !== expectedHeadSha) {
    return {
      status: 'head_sha_mismatch',
      runId: matched.id,
      expectedHeadSha,
      actualHeadSha: matched.head_sha || ''
    }
  }

  return { status: 'matched', run: matched }
}

/**
 * 全平台产物就绪判据纯函数（覆盖 4 态：信封缺失 / 信封在缺平台 / size 不符 / 全齐）
 *
 * @param {object|null} envelope 远端热更信封 JSON（需包含 platforms: { [plat]: { url, size } }）
 * @param {Record<string, { status: number, contentLength: number }>} platformChecks 逐平台 HEAD 实测结果
 */
function evaluateEngineReadiness(envelope, platformChecks = {}) {
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !envelope.platforms ||
    typeof envelope.platforms !== 'object'
  ) {
    return {
      ready: false,
      reason: 'envelope_missing',
      missingPlatforms: [],
      mismatchedPlatforms: []
    }
  }

  const platformKeys = Object.keys(envelope.platforms)
  if (platformKeys.length === 0) {
    return {
      ready: false,
      reason: 'envelope_missing',
      missingPlatforms: [],
      mismatchedPlatforms: []
    }
  }

  const missingPlatforms = []
  const mismatchedPlatforms = []

  for (const plat of platformKeys) {
    const spec = envelope.platforms[plat]
    const expectedSize = Number(spec?.size)
    const check = platformChecks[plat]
    if (!check || check.status !== 200) {
      missingPlatforms.push(plat)
      continue
    }
    if (
      Number.isFinite(expectedSize) &&
      expectedSize > 0 &&
      Number(check.contentLength) !== expectedSize
    ) {
      mismatchedPlatforms.push({
        platform: plat,
        expectedSize,
        actualSize: Number(check.contentLength)
      })
    }
  }

  if (missingPlatforms.length > 0) {
    return { ready: false, reason: 'platform_missing', missingPlatforms, mismatchedPlatforms }
  }
  if (mismatchedPlatforms.length > 0) {
    return { ready: false, reason: 'size_mismatch', missingPlatforms, mismatchedPlatforms }
  }
  return {
    ready: true,
    reason: 'all_platforms_ready',
    missingPlatforms: [],
    mismatchedPlatforms: []
  }
}

async function fetchWithRetry(url, init = {}) {
  let lastErr = null
  for (let attempt = 0; attempt <= API_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetch(url, init)
      if (
        res.status === 401 ||
        res.status === 404 ||
        (res.status === 403 && !res.headers.get('retry-after'))
      ) {
        return res
      }
      if (res.status >= 500 || res.status === 429 || res.status === 403) {
        if (attempt < API_RETRY_DELAYS_MS.length) {
          await new Promise(r => setTimeout(r, API_RETRY_DELAYS_MS[attempt]))
          continue
        }
      }
      return res
    } catch (err) {
      lastErr = err
      if (attempt < API_RETRY_DELAYS_MS.length) {
        await new Promise(r => setTimeout(r, API_RETRY_DELAYS_MS[attempt]))
        continue
      }
    }
  }
  throw lastErr || new Error(`请求失败: ${url}`)
}

async function probeEngineReadinessLive(envelopeUrl) {
  const envRes = await fetchWithRetry(envelopeUrl, { headers: { 'Cache-Control': 'no-cache' } })
  if (!envRes.ok) {
    return evaluateEngineReadiness(null, {})
  }
  let envelope
  try {
    envelope = await envRes.json()
  } catch {
    return evaluateEngineReadiness(null, {})
  }
  const checks = {}
  const platforms = envelope?.platforms || {}
  for (const [plat, spec] of Object.entries(platforms)) {
    const assetUrl = spec?.url
    if (!assetUrl) {
      checks[plat] = { status: 0, contentLength: 0 }
      continue
    }
    const headRes = await fetchWithRetry(assetUrl, { method: 'HEAD' })
    checks[plat] = {
      status: headRes.status,
      contentLength: Number(headRes.headers.get('content-length') || 0)
    }
  }
  return evaluateEngineReadiness(envelope, checks)
}

async function cancelRunsByCorrelationId({ token, repos, correlationId }) {
  for (const repo of repos) {
    try {
      const listRes = await fetchWithRetry(
        `https://api.github.com/repos/${repo}/actions/runs?per_page=30`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json'
          }
        }
      )
      if (!listRes.ok) continue
      const data = await listRes.json()
      const activeRuns = (data.workflow_runs || []).filter(
        r =>
          String(r.display_title || r.name || '').includes(correlationId) &&
          r.status !== 'completed'
      )
      for (const r of activeRuns) {
        const cancelRes = await fetchWithRetry(
          `https://api.github.com/repos/${repo}/actions/runs/${r.id}/cancel`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json'
            }
          }
        )
        console.log(`[Stage 1 Cancel] ${repo}#${r.id} -> HTTP ${cancelRes.status}`)
      }
    } catch (err) {
      console.warn(
        `[Stage 1 Cancel] 取消 ${repo} 子 Run 失败（由 45m 超时兜底）:`,
        err?.message || err
      )
    }
  }
}

async function runCli() {
  const mode = process.argv[2] || 'dispatch'
  const token = (process.env.CROSS_REPO_DISPATCH_TOKEN || '').trim()
  if (!token) {
    throw new Error('❌ 缺失 CROSS_REPO_DISPATCH_TOKEN（Fail-Closed 阻断，严禁回退 GITHUB_TOKEN）')
  }

  const correlationId = buildCorrelationId({
    orchestrationId: process.env.ORCHESTRATION_ID,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || '1'
  })

  if (mode === 'cancel') {
    const siblingRepos = (
      process.env.SIBLING_REPOS || 'Leonard-Li777/firefly-omni,Leonard-Li777/firefly-ai-engine'
    )
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    await cancelRunsByCorrelationId({ token, repos: siblingRepos, correlationId })
    return
  }

  const repo = (process.env.TARGET_REPO || '').trim()
  const workflowFile = (process.env.TARGET_WORKFLOW || '').trim()
  const engineId = (process.env.ENGINE_ID || '').trim()
  const expectedHeadSha = (process.env.EXPECTED_HEAD_SHA || '').trim()
  const publishMode = (process.env.PUBLISH_MODE || 'candidate').trim()
  const candidateVersion = (process.env.CANDIDATE_VERSION || '').trim()
  const r2BaseUrl = (
    process.env.R2_PUBLIC_BASE_URL || 'https://download.iocn.cn/firefly-ai-folder'
  ).trim()
  const siblingRepos = (process.env.SIBLING_REPOS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  if (!repo || !workflowFile || !engineId) {
    throw new Error('❌ Stage 1 缺少必填环境变量 TARGET_REPO / TARGET_WORKFLOW / ENGINE_ID')
  }

  const envelopeUrl = resolveEnvelopeUrl({ r2BaseUrl, engineId, publishMode, candidateVersion })

  // 1. 幂等短路预检：若目标全平台产物已齐备，直接跳过重编
  const precheck = await probeEngineReadinessLive(envelopeUrl)
  if (precheck.ready) {
    console.log(`✅ [Stage 1] 幂等短路命中: ${engineId} 全平台产物已就绪 (${envelopeUrl})`)
    return
  }
  console.log(
    `ℹ️ [Stage 1] 幂等预检未命中 (${precheck.reason})，开始派发 ${repo}/${workflowFile} (ref=release)`
  )

  // 2. 派发子仓 workflow_dispatch（强制 ref=release）
  const dispatchStartedAtMs = Date.now()
  const dispatchRes = await fetchWithRetry(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ref: 'release',
        inputs: {
          publish_mode: publishMode,
          candidate_version: candidateVersion,
          correlation_id: correlationId
        }
      })
    }
  )
  if (!dispatchRes.ok) {
    throw new Error(`❌ 派发 ${repo}/${workflowFile} 失败: HTTP ${dispatchRes.status}`)
  }

  // 3. 主轮询（15s 间隔，45m 硬超时）
  const mainDeadline = Date.now() + MAIN_TIMEOUT_MS
  let lockedRunId = null
  while (Date.now() < mainDeadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
    const listRes = await fetchWithRetry(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/runs?branch=release&per_page=30`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json'
        }
      }
    )
    if (!listRes.ok) {
      throw new Error(`❌ 查询 ${repo} workflow runs 失败: HTTP ${listRes.status}`)
    }
    const data = await listRes.json()
    const match = selectMatchedWorkflowRun(data.workflow_runs || [], {
      correlationId,
      dispatchStartedAtMs,
      expectedHeadSha
    })
    if (match.status === 'pending') continue
    if (match.status === 'ambiguous') {
      await cancelRunsByCorrelationId({ token, repos: [repo, ...siblingRepos], correlationId })
      throw new Error(
        `❌ correlation_id 命中多个 Run (Fail-Closed): ${JSON.stringify(match.runIds)}`
      )
    }
    if (match.status === 'head_sha_mismatch') {
      await cancelRunsByCorrelationId({ token, repos: [repo, ...siblingRepos], correlationId })
      throw new Error(
        `❌ 子仓 head_sha 锚定失败 (Fail-Closed): actual=${match.actualHeadSha} !== expected=${match.expectedHeadSha}`
      )
    }

    const run = match.run
    lockedRunId = run.id
    if (run.status === 'completed') {
      if (run.conclusion === 'success') {
        console.log(`✅ [Stage 1] ${repo}#${run.id} 构建绿灯，进入二次全平台就绪轮询...`)
        break
      }
      await cancelRunsByCorrelationId({ token, repos: siblingRepos, correlationId })
      throw new Error(`❌ [Stage 1] ${repo}#${run.id} 失败: conclusion=${run.conclusion}`)
    }
  }

  if (!lockedRunId) {
    await cancelRunsByCorrelationId({ token, repos: [repo, ...siblingRepos], correlationId })
    throw new Error(`❌ [Stage 1] ${repo} 主轮询 45m 超时`)
  }

  // 4. 独立二次就绪轮询（15s 间隔，10m 独立超时）
  const readyDeadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < readyDeadline) {
    const readiness = await probeEngineReadinessLive(envelopeUrl)
    if (readiness.ready) {
      console.log(`✅ [Stage 1] ${engineId} 全平台产物二次就绪校验通过`)
      return
    }
    console.log(`⏳ [Stage 1] 等待 ${engineId} 全平台就绪: reason=${readiness.reason}`)
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
  }

  await cancelRunsByCorrelationId({ token, repos: siblingRepos, correlationId })
  throw new Error(
    `❌ [Stage 1] resources_ready_timeout: ${engineId} 二次就绪轮询超过 10m (${envelopeUrl})，请检查 https://github.com/Leonard-Li777/firefly-resources/actions`
  )
}

if (require.main === module) {
  runCli().catch(err => {
    console.error(err?.message || err)
    process.exit(1)
  })
}

module.exports = {
  POLL_INTERVAL_MS,
  MAIN_TIMEOUT_MS,
  READY_TIMEOUT_MS,
  buildCorrelationId,
  resolveEnvelopeUrl,
  selectMatchedWorkflowRun,
  evaluateEngineReadiness
}
