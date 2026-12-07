/**
 * CI Static Secrets Alignment Verifier (v2.5 Frozen Spec — Slice V2-1 PR 3)
 *
 * 校验三方一致：
 * 1) 编排器调用本地 workflow_call 时严禁使用 secrets: inherit；
 * 2) 严禁将隔离凭据（ROOT_REPO_READ_TOKEN / CROSS_REPO_DISPATCH_TOKEN）透传给下游 workflow_call；
 * 3) 被调用工作流 on.workflow_call.secrets 中所有 required: true 凭据必须在调用方 secrets: 中显式传入；
 * 4) 被调用工作流正文中引用的所有 ${{ secrets.X }} 必须在 on.workflow_call.secrets 中声明（GITHUB_TOKEN 除外）。
 */
'use strict'

const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')

const FORBIDDEN_FORWARDED_SECRETS = new Set(['ROOT_REPO_READ_TOKEN', 'CROSS_REPO_DISPATCH_TOKEN'])

function extractReferencedSecrets(rawYamlText) {
  const refs = new Set()
  const re = /\bsecrets\.([A-Z0-9_]+)\b/g
  let m
  while ((m = re.exec(rawYamlText)) !== null) {
    const name = m[1]
    if (name !== 'GITHUB_TOKEN') {
      refs.add(name)
    }
  }
  return refs
}

function verifyOrchestratorSecretsContract({
  desktopRoot,
  orchestratorRelPath = '.github/workflows/release-orchestrator.yml'
}) {
  const orchPath = path.join(desktopRoot, orchestratorRelPath)
  const orchRaw = fs.readFileSync(orchPath, 'utf8')
  const orchDoc = yaml.load(orchRaw)
  const errors = []
  const checkedCalls = []

  const jobs = orchDoc?.jobs || {}
  for (const [jobId, jobDef] of Object.entries(jobs)) {
    if (
      !jobDef ||
      typeof jobDef.uses !== 'string' ||
      !jobDef.uses.startsWith('./.github/workflows/')
    ) {
      continue
    }
    const calleeRel = jobDef.uses.replace(/^\.\//, '')
    const calleePath = path.join(desktopRoot, calleeRel)
    checkedCalls.push({ jobId, calleeRel })

    if (!fs.existsSync(calleePath)) {
      errors.push(`[${jobId}] 引用的本地工作流不存在: ${calleeRel}`)
      continue
    }

    if (jobDef.secrets === 'inherit') {
      errors.push(`[${jobId}] 严禁使用 secrets: inherit（必须显式映射以隔离 ROOT_REPO_READ_TOKEN）`)
      continue
    }

    const passedSecrets =
      jobDef.secrets && typeof jobDef.secrets === 'object' ? Object.keys(jobDef.secrets) : []
    for (const s of passedSecrets) {
      if (FORBIDDEN_FORWARDED_SECRETS.has(s)) {
        errors.push(`[${jobId}] 严禁将隔离凭据 ${s} 透传给 ${calleeRel}`)
      }
    }

    const calleeRaw = fs.readFileSync(calleePath, 'utf8')
    const calleeDoc = yaml.load(calleeRaw)
    const declaredSecretsObj = calleeDoc?.on?.workflow_call?.secrets || {}
    const declaredNames = new Set(Object.keys(declaredSecretsObj))

    // 校验 callee 正文引用的 secrets.* 是否全部在 on.workflow_call.secrets 声明
    const referencedInCallee = extractReferencedSecrets(calleeRaw)
    for (const refName of referencedInCallee) {
      if (!declaredNames.has(refName)) {
        errors.push(
          `[${calleeRel}] 正文引用了 secrets.${refName} 但未在 on.workflow_call.secrets 中声明`
        )
      }
    }

    // 校验 caller 是否传入了所有 required: true 的 secrets，且无未声明的多余 key
    const passedSet = new Set(passedSecrets)
    for (const [secName, secMeta] of Object.entries(declaredSecretsObj)) {
      if (secMeta && secMeta.required === true && !passedSet.has(secName)) {
        errors.push(`[${jobId} -> ${calleeRel}] 缺失必填 secret 映射: ${secName}`)
      }
    }
    for (const secName of passedSecrets) {
      if (!declaredNames.has(secName)) {
        errors.push(`[${jobId} -> ${calleeRel}] 传入了下游未声明的 secret: ${secName}`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedCalls
  }
}

if (require.main === module) {
  const desktopRoot = path.resolve(__dirname, '../..')
  const res = verifyOrchestratorSecretsContract({ desktopRoot })
  if (!res.ok) {
    console.error(
      '❌ [Secrets Contract Lint] 校验失败:\n' + res.errors.map(e => `  - ${e}`).join('\n')
    )
    process.exit(1)
  }
  console.log(
    `✅ [Secrets Contract Lint] 校验通过 (${res.checkedCalls.length} 条 workflow_call 映射完全对齐): ` +
      res.checkedCalls.map(c => `${c.jobId}->${c.calleeRel}`).join(', ')
  )
}

module.exports = {
  FORBIDDEN_FORWARDED_SECRETS,
  extractReferencedSecrets,
  verifyOrchestratorSecretsContract
}
