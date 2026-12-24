/**
 * 萤核千寻（search_free）内置 `engine_gemma_unified` 模型冷启锚定与校验
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export interface BundledModelManifest {
  moduleId: 'engine_gemma_unified'
  version: string
  dim: number
  files: Array<{
    relativePath: string
    sha256: string
    sizeBytes?: number
  }>
}

export interface BundledModelBootstrapResult {
  ok: boolean
  moduleId: 'engine_gemma_unified'
  version?: string
  dim?: number
  targetDir?: string
  epoch: number
  copiedFiles: string[]
  error?: string
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex').toLowerCase()
}

export function bootstrapAlightBundledModel(options: {
  bundledDir: string
  targetModelsDir: string
  onRegisterEpoch?: (epoch: {
    epoch: number
    moduleId: string
    version: string
    dim: number
  }) => void
}): BundledModelBootstrapResult {
  const manifestPath = path.join(options.bundledDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      moduleId: 'engine_gemma_unified',
      epoch: 1,
      copiedFiles: [],
      error: `Bundled model manifest not found: ${manifestPath}`
    }
  }

  let manifest: BundledModelManifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BundledModelManifest
  } catch (err) {
    return {
      ok: false,
      moduleId: 'engine_gemma_unified',
      epoch: 1,
      copiedFiles: [],
      error: `Invalid bundled model manifest: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (manifest.moduleId !== 'engine_gemma_unified' || !manifest.version || !manifest.dim) {
    return {
      ok: false,
      moduleId: 'engine_gemma_unified',
      epoch: 1,
      copiedFiles: [],
      error: 'Bundled model manifest missing required triple binding (moduleId/version/dim)'
    }
  }

  const destDir = path.join(options.targetModelsDir, manifest.moduleId, manifest.version)
  fs.mkdirSync(destDir, { recursive: true })
  const copiedFiles: string[] = []

  for (const entry of manifest.files || []) {
    const srcFile = path.join(options.bundledDir, entry.relativePath)
    const dstFile = path.join(destDir, entry.relativePath)
    if (!fs.existsSync(srcFile)) {
      return {
        ok: false,
        moduleId: 'engine_gemma_unified',
        epoch: 1,
        copiedFiles,
        error: `Missing bundled model asset: ${entry.relativePath}`
      }
    }

    const srcSha = sha256File(srcFile)
    if (srcSha !== entry.sha256.toLowerCase()) {
      return {
        ok: false,
        moduleId: 'engine_gemma_unified',
        epoch: 1,
        copiedFiles,
        error: `SHA-256 mismatch for ${entry.relativePath}`
      }
    }

    fs.mkdirSync(path.dirname(dstFile), { recursive: true })
    if (!fs.existsSync(dstFile) || sha256File(dstFile) !== srcSha) {
      const tmp = `${dstFile}.tmp.${process.pid}`
      fs.copyFileSync(srcFile, tmp)
      fs.renameSync(tmp, dstFile)
    }
    copiedFiles.push(entry.relativePath)
  }

  options.onRegisterEpoch?.({
    epoch: 1,
    moduleId: manifest.moduleId,
    version: manifest.version,
    dim: manifest.dim
  })

  return {
    ok: true,
    moduleId: manifest.moduleId,
    version: manifest.version,
    dim: manifest.dim,
    targetDir: destDir,
    epoch: 1,
    copiedFiles
  }
}
