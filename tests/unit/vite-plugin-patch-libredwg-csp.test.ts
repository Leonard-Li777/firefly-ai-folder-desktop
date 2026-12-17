import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  LIBREDWG_CSP_PATCH_MARKER,
  patchLibredwgCspPlugin,
  patchLibredwgFileOnDisk,
  patchLibredwgJsSource,
  resolveLibredwgAssetPaths
} from '../../scripts/vite-plugin-patch-libredwg-csp.mjs'

describe('vite-plugin-patch-libredwg-csp', () => {
  it('patches real libredwg-web.js to eliminate all dynamic new Function calls and is idempotent', () => {
    const publicDir = path.resolve(__dirname, '../../public')
    const resolved = resolveLibredwgAssetPaths(publicDir)
    expect(resolved).not.toBeNull()
    expect(fs.existsSync(resolved!.jsPath)).toBe(true)

    const raw = fs.readFileSync(resolved!.jsPath, 'utf8')
    const first = patchLibredwgJsSource(raw)
    expect(first.code).toContain(LIBREDWG_CSP_PATCH_MARKER)
    expect(/\bnew\s+Function\s*\(/.test(first.code)).toBe(false)
    expect(/\beval\s*\(/.test(first.code)).toBe(false)

    // 幂等性校验：对已补丁源码再次执行不得重复包裹或报错
    const second = patchLibredwgJsSource(first.code)
    expect(second.patched).toBe(false)
    expect(second.alreadyPatched).toBe(true)
    expect(second.code).toBe(first.code)
  })

  it('patches on-disk file and closeBundle output cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-libredwg-csp-'))
    try {
      const publicDir = path.join(tmpDir, 'public')
      const outViewerDir = path.join(tmpDir, 'out_viewer')
      const outCadDir = path.join(outViewerDir, 'wasm', 'cad')
      fs.mkdirSync(outCadDir, { recursive: true })

      const realAssets = resolveLibredwgAssetPaths(path.resolve(__dirname, '../../public'))
      expect(realAssets).not.toBeNull()
      const targetJs = path.join(outCadDir, 'libredwg-web.js')
      fs.copyFileSync(realAssets!.jsPath, targetJs)

      const plugin = patchLibredwgCspPlugin({ publicDir, outViewerDir })
      plugin.closeBundle.handler()

      const patchedCode = fs.readFileSync(targetJs, 'utf8')
      expect(patchedCode).toContain(LIBREDWG_CSP_PATCH_MARKER)
      expect(/\bnew\s+Function\s*\(/.test(patchedCode)).toBe(false)

      const diskAgain = patchLibredwgFileOnDisk(targetJs)
      expect(diskAgain.exists).toBe(true)
      expect(diskAgain.patched).toBe(false)
      expect(diskAgain.alreadyPatched).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('throws clear error if marker is present alongside residual new Function', () => {
    expect(() =>
      patchLibredwgJsSource(`${LIBREDWG_CSP_PATCH_MARKER}\nconst x = new Function('return 1');`)
    ).toThrow(/still exists/)
  })
})
