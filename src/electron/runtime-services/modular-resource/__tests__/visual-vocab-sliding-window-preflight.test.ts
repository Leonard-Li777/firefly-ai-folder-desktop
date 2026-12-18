import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUILTIN_PLUGIN_CATALOG_META, readReadyMarker } from '@firefly/shared'
import { ModularResourceService } from '../../system/modular-resource-service'
import { ModularResourceServiceBase } from '../../system/modular-resource-service-base'
import { mrPreflightCheckL1TargetDirPreflight } from '../modular-resource-preflight'
import type { CatalogResourceSpec } from '../modular-resource-types'

void ModularResourceService

function sha256Of(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

class TestModularResourceHost extends ModularResourceServiceBase {
  public verifyMock: ReturnType<typeof vi.fn>
  public isolateCorruptDirectory = vi.fn(async (_dir: string) => {})
  public bomFiles: Array<{ name: string; size: number; sha256: string }> = []

  constructor(verifyMock: ReturnType<typeof vi.fn>) {
    super()
    this.verifyMock = verifyMock
  }

  protected override resolveDefaultVerifyVisualVocabFn() {
    return this.verifyMock as any
  }

  public loadBomFilesForResource(_resourceId: string) {
    return this.bomFiles
  }

  public async callWriteReadyMarkerGuardedForVisual(
    targetDir: string,
    resourceId: string,
    sharedSubDir: string,
    opts?: {
      skipDigest?: boolean
      onFailure?: (reason: 'missing' | 'stale' | 'corrupt' | 'cli_unavailable') => void
    }
  ): Promise<boolean> {
    return this.writeReadyMarkerGuardedForVisual(targetDir, resourceId, sharedSubDir, opts)
  }
}

describe('视觉词表滑窗兼容与 L1 预检 stale/corrupt 分流', () => {
  const resourceId = 'embeddinggemma-2-onnx' as const
  const catalogEntry = BUILTIN_PLUGIN_CATALOG_META[resourceId]
  const vMeta = catalogEntry.visualVocabMeta!
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-vv-window-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedModelDir(opts: {
    bakeRevision: number
    schemaVersion?: number
    matrixContent?: string
    declaredMatrixShaOverride?: string
    corruptMetaJson?: boolean
  }) {
    const modelFile = 'tokenizer.json'
    const modelBytes = Buffer.from('{"model":"ok"}', 'utf-8')
    fs.writeFileSync(path.join(tmpDir, modelFile), modelBytes)

    const matrixBytes = Buffer.from(opts.matrixContent ?? 'fake-vocab-matrix-bytes', 'utf-8')
    const matrixSha = sha256Of(matrixBytes)
    fs.writeFileSync(path.join(tmpDir, vMeta.matrixFileName), matrixBytes)

    const metaPath = path.join(tmpDir, vMeta.metaFileName)
    if (opts.corruptMetaJson) {
      fs.writeFileSync(metaPath, '{invalid-json', 'utf-8')
    } else {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          version: '2.0.0',
          schema_version: opts.schemaVersion ?? 2,
          domain_order_version: 2,
          bake_revision: opts.bakeRevision,
          encoder_id: catalogEntry.encoderId,
          encoder_digest: vMeta.encoderDigestPrefix,
          matrix_sha256: opts.declaredMatrixShaOverride ?? matrixSha
        }),
        'utf-8'
      )
    }

    const spec = {
      resource_id: resourceId,
      asset_name: 'embeddinggemma-2-onnx.ffp',
      expected_bytes: modelBytes.length,
      expected_sha256: sha256Of(modelBytes)
    } as CatalogResourceSpec

    const bom = [{ name: modelFile, size: modelBytes.length, sha256: sha256Of(modelBytes) }]
    return { spec, bom, matrixSha }
  }

  it('旧版 bake_revision 位于 [minBakeRevision, bakeRevision) 滑窗内且矩阵自洽时，放行写 .ready.json 且不隔离目录', async () => {
    const olderRev = vMeta.minBakeRevision
    expect(olderRev).toBeLessThan(vMeta.bakeRevision)

    const { spec, bom } = seedModelDir({ bakeRevision: olderRev })
    const verifyMock = vi.fn(async () => ({
      ok: true,
      dir: tmpDir,
      encoderId: catalogEntry.encoderId,
      bakeRevision: olderRev
    }))
    const host = new TestModularResourceHost(verifyMock)
    host.bomFiles = bom

    const res = await mrPreflightCheckL1TargetDirPreflight(host, tmpDir, spec)

    expect(res).toBe('slow_healed')
    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(host.isolateCorruptDirectory).not.toHaveBeenCalled()

    const marker = await readReadyMarker(tmpDir)
    expect(marker?.resourceId).toBe(resourceId)
    expect(marker?.visualVocab?.bakeRevision).toBe(olderRev)
  })

  it('bake_revision 低于 minBakeRevision（stale）时，返回 stale 且绝不调用 isolateCorruptDirectory 误隔离目录', async () => {
    const { spec, bom } = seedModelDir({ bakeRevision: vMeta.minBakeRevision - 1 })
    const verifyMock = vi.fn(async () => ({ ok: true, dir: tmpDir }))
    const host = new TestModularResourceHost(verifyMock)
    host.bomFiles = bom

    let capturedReason: string | undefined
    const directOk = await host.callWriteReadyMarkerGuardedForVisual(
      tmpDir,
      resourceId,
      catalogEntry.sharedSubDir,
      {
        onFailure: r => {
          capturedReason = r
        }
      }
    )
    expect(directOk).toBe(false)
    expect(capturedReason).toBe('stale')

    const l1Res = await mrPreflightCheckL1TargetDirPreflight(host, tmpDir, spec)
    expect(l1Res).toBe('stale')
    expect(host.isolateCorruptDirectory).not.toHaveBeenCalled()
    expect(fs.existsSync(tmpDir)).toBe(true)
  })

  it('同修订（bake_revision === catalog.bakeRevision）但 SHA-256 失配，或矩阵自检失配时，判定 corrupt 并触发隔离', async () => {
    const { spec, bom } = seedModelDir({ bakeRevision: vMeta.bakeRevision })
    const verifyMock = vi.fn(async () => ({ ok: true, dir: tmpDir }))
    const host = new TestModularResourceHost(verifyMock)
    host.bomFiles = bom

    let capturedReason: string | undefined
    const directOk = await host.callWriteReadyMarkerGuardedForVisual(
      tmpDir,
      resourceId,
      catalogEntry.sharedSubDir,
      {
        onFailure: r => {
          capturedReason = r
        }
      }
    )
    expect(directOk).toBe(false)
    expect(capturedReason).toBe('corrupt')

    const l1Res = await mrPreflightCheckL1TargetDirPreflight(host, tmpDir, spec)
    expect(l1Res).toBe('corrupted')
    expect(host.isolateCorruptDirectory).toHaveBeenCalledTimes(1)
  })

  it('CLI 同源校验返回 VISUAL_VOCAB_STALE 时，保留目录不隔离并返回 stale', async () => {
    const { spec, bom } = seedModelDir({ bakeRevision: vMeta.minBakeRevision })
    const verifyMock = vi.fn(async () => ({
      ok: false,
      dir: tmpDir,
      status: 'incompatible',
      code: 'VISUAL_VOCAB_STALE',
      error: 'visual_vocab_stale'
    }))
    const host = new TestModularResourceHost(verifyMock)
    host.bomFiles = bom

    const l1Res = await mrPreflightCheckL1TargetDirPreflight(host, tmpDir, spec)
    expect(l1Res).toBe('stale')
    expect(host.isolateCorruptDirectory).not.toHaveBeenCalled()
  })
})
