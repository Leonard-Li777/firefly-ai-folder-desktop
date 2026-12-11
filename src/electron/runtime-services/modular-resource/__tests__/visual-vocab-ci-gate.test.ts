import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { BUILTIN_PLUGIN_CATALOG_META } from '@firefly/shared'
import {
  buildAntiGcWindowManifest,
  parseRustBuiltinHardFloorResourceIds,
  resolveOmniPluginDirRsPath,
  verifyAntiGcRetention,
  verifyTsRustCatalogConsistency,
  verifyVisualVocabMonotonicity
} from '../../../../../scripts/ci/verify-visual-vocab-compat-gate.mjs'

describe('Ticket 07: CI 视觉词表单调性、滑窗防 GC 基线与 TS/Rust 目录一致性门禁', () => {
  it('AC-1: 同 bakeRevision 下篡改 matrixSha256 或 metaSha256 时 CI 门禁 100% 阻断', () => {
    const baseline = {
      'chinese-clip': {
        bakeRevision: 2,
        minBakeRevision: 1,
        matrixSha256: 'aaaa1111',
        metaSha256: 'bbbb2222',
        moduleVersion: '1.2.0'
      }
    }

    // 同 bakeRevision 篡改 matrixSha256 -> 阻断
    const tamperedMatrix = verifyVisualVocabMonotonicity(baseline, {
      'chinese-clip': {
        bakeRevision: 2,
        minBakeRevision: 1,
        matrixSha256: 'deadbeef',
        metaSha256: 'bbbb2222',
        moduleVersion: '1.2.0'
      }
    })
    expect(tamperedMatrix.ok).toBe(false)
    expect(tamperedMatrix.errors.some(e => e.includes('bakeRevision 未递增'))).toBe(true)

    // 同 bakeRevision 篡改 metaSha256 -> 阻断
    const tamperedMeta = verifyVisualVocabMonotonicity(baseline, {
      'chinese-clip': {
        bakeRevision: 2,
        minBakeRevision: 1,
        matrixSha256: 'aaaa1111',
        metaSha256: 'cafebabe',
        moduleVersion: '1.2.0'
      }
    })
    expect(tamperedMeta.ok).toBe(false)

    // 递增 bakeRevision 但未递增 moduleVersion -> 阻断
    const missingVersionBump = verifyVisualVocabMonotonicity(baseline, {
      'chinese-clip': {
        bakeRevision: 3,
        minBakeRevision: 1,
        matrixSha256: 'deadbeef',
        metaSha256: 'bbbb2222',
        moduleVersion: '1.2.0'
      }
    })
    expect(missingVersionBump.ok).toBe(false)
    expect(missingVersionBump.errors.some(e => e.includes('version 未递增'))).toBe(true)

    // 同步递增 bakeRevision 与 moduleVersion -> 通过
    const validUpgrade = verifyVisualVocabMonotonicity(baseline, {
      'chinese-clip': {
        bakeRevision: 3,
        minBakeRevision: 1,
        matrixSha256: 'deadbeef',
        metaSha256: 'bbbb2222',
        moduleVersion: '1.3.0'
      }
    })
    expect(validUpgrade.ok).toBe(true)
    expect(validUpgrade.errors).toEqual([])
  })

  it('AC-2: 滑窗 [minBakeRevision, bakeRevision] 历史词表防 GC 基线清单校验缺漏即阻断', () => {
    const manifest = buildAntiGcWindowManifest({
      'chinese-clip': {
        visualVocab: { encoderId: 'chinese-clip', minBakeRevision: 1, bakeRevision: 3 }
      },
      'mobile-clip': {
        visualVocab: { encoderId: 'mobile-clip', minBakeRevision: 2, bakeRevision: 3 }
      }
    })

    expect(manifest.protectedArtifacts.map(a => a.artifactKey)).toEqual([
      'chinese-clip@rev-1',
      'chinese-clip@rev-2',
      'chinese-clip@rev-3',
      'mobile-clip@rev-2',
      'mobile-clip@rev-3'
    ])

    // 完整保留 -> PASS
    const fullCheck = verifyAntiGcRetention(manifest, [
      'chinese-clip@rev-1',
      'chinese-clip@rev-2',
      'chinese-clip@rev-3',
      'mobile-clip@rev-2',
      'mobile-clip@rev-3'
    ])
    expect(fullCheck.ok).toBe(true)
    expect(fullCheck.missingKeys).toEqual([])

    // 缺漏滑窗内任一历史版本 -> 阻断
    const missingCheck = verifyAntiGcRetention(manifest, [
      'chinese-clip@rev-1',
      'chinese-clip@rev-3',
      'mobile-clip@rev-2',
      'mobile-clip@rev-3'
    ])
    expect(missingCheck.ok).toBe(false)
    expect(missingCheck.missingKeys).toEqual(['chinese-clip@rev-2'])
  })

  it('AC-3: TS BUILTIN_PLUGIN_CATALOG_META 与 Rust plugin_dir.rs builtin_hard_floor_bytes 及视觉 requiredFileGroups 一致性校验', () => {
    const rustPath = resolveOmniPluginDirRsPath(
      path.resolve(__dirname, '../../../../../scripts/ci')
    )
    expect(rustPath).not.toBeNull()
    const rustSource = fs.readFileSync(rustPath!, 'utf8')
    const rustIds = parseRustBuiltinHardFloorResourceIds(rustSource)
    expect(rustIds.length).toBeGreaterThanOrEqual(10)

    const consistency = verifyTsRustCatalogConsistency(
      BUILTIN_PLUGIN_CATALOG_META as Record<string, any>,
      rustIds
    )
    expect(consistency.errors).toEqual([])
    expect(consistency.ok).toBe(true)

    // 验证真实目录生成防 GC 清单覆盖所有内置视觉词表资源
    const realManifest = buildAntiGcWindowManifest(
      BUILTIN_PLUGIN_CATALOG_META as Record<string, any>
    )
    expect(Object.keys(realManifest.windows).sort()).toEqual([
      'chinese-clip',
      'embeddinggemma-2-onnx',
      'mobile-clip'
    ])
  })
})
