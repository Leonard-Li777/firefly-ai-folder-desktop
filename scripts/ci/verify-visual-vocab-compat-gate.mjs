#!/usr/bin/env node
/**
 * CI 视觉词表发布单调性、滑窗防 GC 基线清单与 TS/Rust 目录一致性门禁脚本 (Ticket 07, v1.9 Spec §3.2)
 *
 * 用法：
 *   node apps/desktop/scripts/ci/verify-visual-vocab-compat-gate.mjs [--check-ts-rust] [--emit-antigc=<path>]
 *
 * 导出纯函数供 Vitest 单元测试直接验证：
 *   - verifyVisualVocabMonotonicity
 *   - buildAntiGcWindowManifest
 *   - verifyAntiGcRetention
 *   - parseRustBuiltinHardFloorResourceIds
 *   - verifyTsRustCatalogConsistency
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/**
 * 轻量 Semver 比较（a > b 返回 1，a < b 返回 -1，相等返回 0）
 */
export function compareSemverSimple(a, b) {
  const pa = String(a || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map(n => Number.parseInt(n, 10) || 0)
  const pb = String(b || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map(n => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va > vb) return 1
    if (va < vb) return -1
  }
  return 0
}

/**
 * 1. 发布单调性不变量门禁：
 *    - 同 bakeRevision 下 matrixSha256 / metaSha256 / vocabHash 不得漂移（同 bake_revision => 同哈希）
 *    - 任一内容哈希变化时，bakeRevision 必须严格递增，且若声明了 moduleVersion 也必须同步递增
 *    - minBakeRevision 必须满足 1 <= minBakeRevision <= bakeRevision
 *
 * @param {Record<string, { bakeRevision: number, minBakeRevision?: number, matrixSha256?: string, metaSha256?: string, vocabHash?: string, moduleVersion?: string }>} baseline
 * @param {Record<string, { bakeRevision: number, minBakeRevision?: number, matrixSha256?: string, metaSha256?: string, vocabHash?: string, moduleVersion?: string }>} current
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function verifyVisualVocabMonotonicity(baseline, current) {
  const errors = []
  for (const [resourceId, curr] of Object.entries(current)) {
    if (!Number.isInteger(curr.bakeRevision) || curr.bakeRevision < 1) {
      errors.push(`[${resourceId}] bakeRevision 必须为 >= 1 的整数，当前值: ${curr.bakeRevision}`)
    }
    const minRev = curr.minBakeRevision ?? 1
    if (!Number.isInteger(minRev) || minRev < 1 || minRev > curr.bakeRevision) {
      errors.push(
        `[${resourceId}] minBakeRevision (${minRev}) 必须满足 1 <= minBakeRevision <= bakeRevision (${curr.bakeRevision})`
      )
    }

    const prev = baseline?.[resourceId]
    if (!prev) continue

    if (curr.bakeRevision < prev.bakeRevision) {
      errors.push(
        `[${resourceId}] bakeRevision 禁止回退: baseline=${prev.bakeRevision}, current=${curr.bakeRevision}`
      )
    }

    const matrixChanged =
      prev.matrixSha256 !== undefined &&
      curr.matrixSha256 !== undefined &&
      prev.matrixSha256.toLowerCase() !== curr.matrixSha256.toLowerCase()
    const metaChanged =
      prev.metaSha256 !== undefined &&
      curr.metaSha256 !== undefined &&
      prev.metaSha256.toLowerCase() !== curr.metaSha256.toLowerCase()
    const hashChanged =
      prev.vocabHash !== undefined &&
      curr.vocabHash !== undefined &&
      prev.vocabHash.toLowerCase() !== curr.vocabHash.toLowerCase()

    const anyContentChanged = matrixChanged || metaChanged || hashChanged
    if (anyContentChanged && curr.bakeRevision <= prev.bakeRevision) {
      errors.push(
        `[${resourceId}] 违反单调性不变量：词表内容哈希已变更但 bakeRevision 未递增 (${prev.bakeRevision} -> ${curr.bakeRevision})`
      )
    }
    if (
      anyContentChanged &&
      prev.moduleVersion &&
      curr.moduleVersion &&
      compareSemverSimple(curr.moduleVersion, prev.moduleVersion) <= 0
    ) {
      errors.push(
        `[${resourceId}] 违反发布门禁：词表内容哈希已变更但对应模块 version 未递增 (${prev.moduleVersion} -> ${curr.moduleVersion})`
      )
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 2. 根据 BUILTIN_PLUGIN_CATALOG_META 生成 [minBakeRevision, bakeRevision] 滑窗防 GC 基线清单
 *
 * @param {Record<string, { visualVocab?: { encoderId: string, bakeRevision: number, minBakeRevision?: number, vocabHash?: string } }>} catalogMeta
 */
export function buildAntiGcWindowManifest(catalogMeta) {
  const protectedArtifacts = []
  const windows = {}

  for (const [resourceId, meta] of Object.entries(catalogMeta)) {
    const vv = meta?.visualVocabMeta ?? meta?.visualVocab
    if (!vv) continue
    const minRev = vv.minBakeRevision ?? 1
    const maxRev = vv.bakeRevision
    const encId = vv.encoderId ?? String(meta?.encoderId ?? resourceId)
    windows[resourceId] = {
      encoderId: encId,
      minBakeRevision: minRev,
      bakeRevision: maxRev,
      currentVocabHash: vv.vocabHash ?? vv.matrixSha256 ?? ''
    }
    for (let rev = minRev; rev <= maxRev; rev++) {
      protectedArtifacts.push({
        artifactKey: `${resourceId}@rev-${rev}`,
        resourceId,
        encoderId: encId,
        bakeRevision: rev
      })
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    windows,
    protectedArtifacts
  }
}

/**
 * 校验当前制品库保留集合是否完整覆盖滑窗防 GC 基线清单（缺漏即阻断）
 *
 * @param {ReturnType<typeof buildAntiGcWindowManifest>} manifest
 * @param {Iterable<string>} presentArtifactKeys
 * @returns {{ ok: boolean, missingKeys: string[] }}
 */
export function verifyAntiGcRetention(manifest, presentArtifactKeys) {
  const presentSet = new Set(presentArtifactKeys)
  const missingKeys = []
  for (const item of manifest.protectedArtifacts) {
    if (!presentSet.has(item.artifactKey)) {
      missingKeys.push(item.artifactKey)
    }
  }
  return { ok: missingKeys.length === 0, missingKeys }
}

/**
 * 3. 只读解析 Rust `apps/omni/crates/omni-core/src/plugin_dir.rs` 中的 `builtin_hard_floor_bytes` 受管资源集合
 *
 * @param {string} rustSource
 * @returns {string[]}
 */
export function parseRustBuiltinHardFloorResourceIds(rustSource) {
  const fnMatch = rustSource.match(
    /pub\s+fn\s+builtin_hard_floor_bytes\s*\([^)]*\)\s*->\s*u64\s*\{([\s\S]*?)\n\}/
  )
  if (!fnMatch) {
    throw new Error('未在 plugin_dir.rs 中解析到 pub fn builtin_hard_floor_bytes')
  }
  const body = fnMatch[1]
  const ids = new Set()
  const armRegex = /"([a-z0-9_-]+)"/g
  let m
  while ((m = armRegex.exec(body)) !== null) {
    ids.add(m[1])
  }
  return Array.from(ids).sort()
}

/**
 * 校验 TS `BUILTIN_PLUGIN_CATALOG_META` 与 Rust `builtin_hard_floor_bytes` 及视觉资源 `requiredFileGroups` 一致性
 *
 * @param {Record<string, { requiredFileGroups?: readonly (readonly string[])[], visualVocab?: { bakeRevision: number, minBakeRevision?: number } }>} catalogMeta
 * @param {string[]} rustHardFloorIds
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function verifyTsRustCatalogConsistency(catalogMeta, rustHardFloorIds) {
  const errors = []
  const tsIds = Object.keys(catalogMeta).sort()
  const tsSet = new Set(tsIds)
  const rustSet = new Set(rustHardFloorIds)

  for (const rid of rustHardFloorIds) {
    if (!tsSet.has(rid)) {
      errors.push(
        `Rust builtin_hard_floor_bytes 声明了资源 "${rid}"，但 TS BUILTIN_PLUGIN_CATALOG_META 缺失`
      )
    }
  }
  for (const tid of tsIds) {
    if (!rustSet.has(tid)) {
      errors.push(
        `TS BUILTIN_PLUGIN_CATALOG_META 声明了资源 "${tid}"，但 Rust builtin_hard_floor_bytes 缺失`
      )
    }
  }

  for (const [resId, meta] of Object.entries(catalogMeta)) {
    const vv = meta?.visualVocabMeta ?? meta?.visualVocab
    if (!vv) continue
    const groups = meta.requiredFileGroups ?? []
    if (groups.length === 0) {
      errors.push(`受管视觉资源 "${resId}" 的 requiredFileGroups 为空`)
    }
    if (vv.matrixFileName && vv.matrixFileName !== 'vocab_v.f16') {
      errors.push(
        `受管视觉资源 "${resId}" 的 visualVocabMeta.matrixFileName 非法: ${vv.matrixFileName}`
      )
    }
    if (vv.metaFileName && vv.metaFileName !== 'vocab_v.meta.json') {
      errors.push(
        `受管视觉资源 "${resId}" 的 visualVocabMeta.metaFileName 非法: ${vv.metaFileName}`
      )
    }
    const minRev = vv.minBakeRevision
    if (typeof minRev !== 'number' || minRev < 1 || minRev > vv.bakeRevision) {
      errors.push(
        `受管视觉资源 "${resId}" 的 minBakeRevision (${minRev}) 非法或大于 bakeRevision (${vv.bakeRevision})`
      )
    }
  }

  return { ok: errors.length === 0, errors }
}

/**
 * 解析仓库中的 plugin_dir.rs 路径（兼容完整仓与 lite worktree）
 */
export function resolveOmniPluginDirRsPath(startDir = __dirname) {
  const candidates = [
    path.resolve(startDir, '../../../omni/crates/omni-core/src/plugin_dir.rs'),
    path.resolve(startDir, '../../../../apps/omni/crates/omni-core/src/plugin_dir.rs'),
    path.resolve(startDir, '../../../../../../apps/omni/crates/omni-core/src/plugin_dir.rs'),
    path.resolve(
      startDir,
      '../../../../../../..',
      'firefly-ai-folder/apps/omni/crates/omni-core/src/plugin_dir.rs'
    )
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/**
 * 从 builtin-plugin-catalog.ts 源码无编译提取各视觉资源的单调性基线字段
 */
export function parseCatalogVisualEntries(catalogSrc) {
  const metaBlockMatch = String(catalogSrc || '').match(
    /export const BUILTIN_PLUGIN_CATALOG_META[\s\S]*?=\s*\{([\s\S]*?)\n\}(?:\s*as const)?\r?\n\r?\nexport const ALL_BUILTIN_SHARED_RESOURCE_IDS/
  )
  const parsed = {}
  if (!metaBlockMatch) return parsed
  const block = metaBlockMatch[1]
  const headerRegex = /^\s{2}'([a-z0-9_-]+)'\s*:\s*\{/gm
  const starts = []
  let hm
  while ((hm = headerRegex.exec(block)) !== null) {
    starts.push({ id: hm[1], index: hm.index })
  }
  for (let i = 0; i < starts.length; i++) {
    const resId = starts[i].id
    const slice = block.slice(
      starts[i].index,
      i + 1 < starts.length ? starts[i + 1].index : block.length
    )
    const vMatch = slice.match(/visualVocabMeta\s*:\s*\{([\s\S]*?)\}/)
    if (!vMatch) continue
    const encMatch = slice.match(/encoderId\s*:\s*(\d+)/)
    const body = vMatch[1]
    const bakeMatch = body.match(/bakeRevision\s*:\s*(\d+)/)
    const minBakeMatch = body.match(/minBakeRevision\s*:\s*(\d+)/)
    const encDigestMatch = body.match(/encoderDigestPrefix\s*:\s*'([^']*)'/)
    const matrixMatch = body.match(/matrixSha256\s*:\s*'([a-f0-9]{64})'/i)
    const metaMatch = body.match(/metaSha256\s*:\s*'([a-f0-9]{64})'/i)
    if (bakeMatch) {
      parsed[resId] = {
        encoderId: encMatch ? Number(encMatch[1]) : undefined,
        bakeRevision: Number(bakeMatch[1]),
        minBakeRevision: minBakeMatch ? Number(minBakeMatch[1]) : 1,
        encoderDigestPrefix: encDigestMatch ? encDigestMatch[1].toLowerCase() : '',
        matrixSha256: matrixMatch ? matrixMatch[1].toLowerCase() : '',
        metaSha256: metaMatch ? metaMatch[1].toLowerCase() : ''
      }
    }
  }
  return parsed
}

/**
 * 基于基线与当前视觉目录自动判定兼容性分级与发版影响面
 */
export function classifyVisualCatalogReleaseImpact(baseline, current) {
  const changedResources = []
  const breakingResources = []
  for (const [resId, curr] of Object.entries(current || {})) {
    const prev = baseline?.[resId]
    if (!prev) {
      changedResources.push(resId)
      continue
    }
    const encChanged =
      Boolean(prev.encoderDigestPrefix) &&
      Boolean(curr.encoderDigestPrefix) &&
      prev.encoderDigestPrefix.toLowerCase() !== curr.encoderDigestPrefix.toLowerCase()
    const minRaised = (curr.minBakeRevision ?? 1) > (prev.minBakeRevision ?? 1)
    const contentChanged =
      prev.matrixSha256 !== curr.matrixSha256 ||
      prev.metaSha256 !== curr.metaSha256 ||
      prev.bakeRevision !== curr.bakeRevision
    if (encChanged || minRaised) {
      changedResources.push(resId)
      breakingResources.push(resId)
    } else if (contentChanged) {
      changedResources.push(resId)
    }
  }
  const compatibility =
    breakingResources.length > 0
      ? 'breaking'
      : changedResources.length > 0
        ? 'compatible_evolution'
        : 'unchanged'
  return {
    compatibility,
    changedResources,
    breakingResources,
    desktopReleaseRequired: changedResources.length > 0,
    offlineBundleRebuildRequired: changedResources.length > 0
  }
}

// ─── CLI 独立执行入口 ───
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2)
  const checkMonotonicityArg = args.find(a => a.startsWith('--check-monotonicity-git-base='))
  const monotonicityBaseRef = checkMonotonicityArg
    ? checkMonotonicityArg.slice('--check-monotonicity-git-base='.length)
    : null
  const checkTsRust = args.length === 0 || args.includes('--check-ts-rust')
  const emitAntigcArg = args.find(a => a.startsWith('--emit-antigc='))
  const emitAntigcPath = emitAntigcArg ? emitAntigcArg.slice('--emit-antigc='.length) : null

  const proDir = path.resolve(__dirname, '../../pro')
  const catalogTsPath = path.resolve(proDir, 'packages/shared/src/utils/builtin-plugin-catalog.ts')
  const catalogSrc = fs.readFileSync(catalogTsPath, 'utf8')

  if (monotonicityBaseRef) {
    const gitRes = spawnSync(
      'git',
      [
        '-C',
        proDir,
        'show',
        `${monotonicityBaseRef}:packages/shared/src/utils/builtin-plugin-catalog.ts`
      ],
      { encoding: 'utf8', shell: false }
    )
    if (gitRes.status !== 0) {
      console.error(
        `[verify-visual-vocab-compat-gate] 无法读取基线 ${monotonicityBaseRef}: ${(gitRes.stderr || '').trim()}`
      )
      process.exit(1)
    }
    const baseline = parseCatalogVisualEntries(gitRes.stdout)
    const current = parseCatalogVisualEntries(catalogSrc)
    const check = verifyVisualVocabMonotonicity(baseline, current)
    const impact = classifyVisualCatalogReleaseImpact(baseline, current)
    console.log(`[verify-visual-vocab-compat-gate] [release-impact] ${JSON.stringify(impact)}`)
    if (!check.ok) {
      console.error('[verify-visual-vocab-compat-gate] FAIL 单调性门禁阻断:', check.errors)
      process.exit(1)
    }
    console.log(
      `[verify-visual-vocab-compat-gate] PASS: 视觉词表发布单调性校验通过 (base=${monotonicityBaseRef}, compatibility=${impact.compatibility})`
    )
  }

  if (checkTsRust) {
    const rustPath = resolveOmniPluginDirRsPath(__dirname)
    if (!rustPath) {
      console.error(
        '[verify-visual-vocab-compat-gate] 未找到 apps/omni/crates/omni-core/src/plugin_dir.rs'
      )
      process.exit(1)
    }
    const rustSource = fs.readFileSync(rustPath, 'utf8')
    const rustIds = parseRustBuiltinHardFloorResourceIds(rustSource)

    // 提取 BUILTIN_PLUGIN_CATALOG_META 顶层资源键用于无编译 CLI 快速校验
    const metaBlockMatch = catalogSrc.match(
      /export const BUILTIN_PLUGIN_CATALOG_META[\s\S]*?=\s*\{([\s\S]*?)\n\}(?:\s*as const)?\r?\n\r?\nexport const ALL_BUILTIN_SHARED_RESOURCE_IDS/
    )
    if (!metaBlockMatch) {
      console.error('[verify-visual-vocab-compat-gate] 无法解析 BUILTIN_PLUGIN_CATALOG_META')
      process.exit(1)
    }
    const tsKeys = new Set()
    const keyRegex = /^\s*'([a-z0-9_-]+)'\s*:\s*\{/gm
    let km
    while ((km = keyRegex.exec(metaBlockMatch[1])) !== null) {
      tsKeys.add(km[1])
    }

    const missingInTs = rustIds.filter(id => !tsKeys.has(id))
    const missingInRust = Array.from(tsKeys).filter(id => !rustIds.includes(id))
    if (missingInTs.length > 0 || missingInRust.length > 0) {
      console.error('[verify-visual-vocab-compat-gate] TS/Rust 目录漂移检测失败:', {
        missingInTs,
        missingInRust
      })
      process.exit(1)
    }

    console.log(
      `[verify-visual-vocab-compat-gate] PASS: TS/Rust 受管资源集合一致 (${rustIds.length} 项): ${rustIds.join(', ')}`
    )
  }

  if (emitAntigcPath) {
    // 按顶层资源键切分 BUILTIN_PLUGIN_CATALOG_META，逐项提取含 visualVocabMeta 的视觉资源
    const metaBlockMatch = catalogSrc.match(
      /export const BUILTIN_PLUGIN_CATALOG_META[\s\S]*?=\s*\{([\s\S]*?)\n\}(?:\s*as const)?\r?\n\r?\nexport const ALL_BUILTIN_SHARED_RESOURCE_IDS/
    )
    const parsedCatalog = {}
    if (metaBlockMatch) {
      const block = metaBlockMatch[1]
      const headerRegex = /^\s{2}'([a-z0-9_-]+)'\s*:\s*\{/gm
      const starts = []
      let hm
      while ((hm = headerRegex.exec(block)) !== null) {
        starts.push({ id: hm[1], index: hm.index })
      }
      for (let i = 0; i < starts.length; i++) {
        const resId = starts[i].id
        const slice = block.slice(
          starts[i].index,
          i + 1 < starts.length ? starts[i + 1].index : block.length
        )
        const vMatch = slice.match(/visualVocabMeta\s*:\s*\{([\s\S]*?)\}/)
        if (!vMatch) continue
        const encMatch = slice.match(/encoderId\s*:\s*(\d+)/)
        const body = vMatch[1]
        const bakeMatch = body.match(/bakeRevision\s*:\s*(\d+)/)
        const minBakeMatch = body.match(/minBakeRevision\s*:\s*(\d+)/)
        const shaMatch = body.match(/matrixSha256\s*:\s*'([a-f0-9]{64})'/)
        if (bakeMatch) {
          parsedCatalog[resId] = {
            encoderId: encMatch ? Number(encMatch[1]) : undefined,
            visualVocabMeta: {
              bakeRevision: Number(bakeMatch[1]),
              minBakeRevision: minBakeMatch ? Number(minBakeMatch[1]) : 1,
              matrixSha256: shaMatch ? shaMatch[1] : ''
            }
          }
        }
      }
    }
    const manifest = buildAntiGcWindowManifest(parsedCatalog)
    const outAbs = path.resolve(emitAntigcPath)
    fs.mkdirSync(path.dirname(outAbs), { recursive: true })
    fs.writeFileSync(outAbs, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    console.log(
      `[verify-visual-vocab-compat-gate] PASS: 已输出 anti-GC 清单到 ${outAbs} (${manifest.protectedArtifacts.length} 项受保护制品)`
    )
  }
}
