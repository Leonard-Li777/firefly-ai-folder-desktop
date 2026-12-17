import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DRACO_GLTF_ASSET_FILES,
  GLTF_DRACO_PATCH_MARKER,
  copyDracoGltfAssetsToDir,
  createEsbuildGltfDracoPlugin,
  patchGltfDracoPlugin,
  patchRenderer3dGltfDracoSource,
  resolveDracoGltfAssetDir
} from '../../scripts/vite-plugin-patch-gltf-draco.mjs'

const require = createRequire(import.meta.url)

function resolveRealRenderer3dModelPath(): string {
  const pkgJsonPath = require.resolve('@file-viewer/renderer-3d/package.json')
  const modelJsPath = path.join(path.dirname(pkgJsonPath), 'dist', 'model.js')
  expect(fs.existsSync(modelJsPath)).toBe(true)
  return modelJsPath
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('vite-plugin-patch-gltf-draco', () => {
  it('能为真实 @file-viewer/renderer-3d/dist/model.js 注入 DRACOLoader 与 finally 释放逻辑，且具备幂等性', () => {
    const modelJsPath = resolveRealRenderer3dModelPath()
    const raw = fs.readFileSync(modelJsPath, 'utf8')

    const first = patchRenderer3dGltfDracoSource(raw)
    expect(first.patched).toBe(true)
    expect(first.alreadyPatched).toBe(false)
    expect(first.code).toContain(GLTF_DRACO_PATCH_MARKER)
    expect(first.code).toContain("import('three/addons/loaders/DRACOLoader.js')")
    expect(first.code).toContain('loader.setDRACOLoader(dracoLoader)')
    expect(first.code).toContain('dracoLoader.setWorkerLimit(2)')
    expect(first.code).toContain('context?.options?.model?.dracoDecoderPath')
    expect(first.code).toContain('dracoLoader.dispose()')

    const second = patchRenderer3dGltfDracoSource(first.code)
    expect(second.patched).toBe(false)
    expect(second.alreadyPatched).toBe(true)
    expect(second.code).toBe(first.code)
  })

  it('存在补丁标记但缺失 setDRACOLoader 时 fail-fast 抛错', () => {
    expect(() =>
      patchRenderer3dGltfDracoSource(`${GLTF_DRACO_PATCH_MARKER}\nconst x = 1;`)
    ).toThrow(/setDRACOLoader call is missing/i)
  })

  it('若上游已原生调用 setDRACOLoader 则跳过注入；若签名变更且未接入则 fail-fast 抛错', () => {
    const upstreamFixed = 'const loader = new GLTFLoader(); loader.setDRACOLoader(draco);'
    const noop = patchRenderer3dGltfDracoSource(upstreamFixed)
    expect(noop.patched).toBe(false)
    expect(noop.alreadyPatched).toBe(false)
    expect(noop.code).toBe(upstreamFixed)

    expect(() =>
      patchRenderer3dGltfDracoSource('const parseGlbOrGltf = async () => { return null; };')
    ).toThrow(/parseGlbOrGltf signature not found/i)
  })

  it('能解析并拷贝 Three.js 离线 GLTF Draco 解码器三件套', () => {
    const assetDir = resolveDracoGltfAssetDir()
    expect(assetDir).not.toBeNull()

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-draco-assets-'))
    tempDirs.push(tmpRoot)
    const targetDir = path.join(tmpRoot, 'wasm', 'model', 'draco')

    const { copiedFiles } = copyDracoGltfAssetsToDir(targetDir, assetDir)
    expect(copiedFiles).toHaveLength(DRACO_GLTF_ASSET_FILES.length)
    for (const file of DRACO_GLTF_ASSET_FILES) {
      const dest = path.join(targetDir, file)
      expect(fs.existsSync(dest)).toBe(true)
      expect(fs.statSync(dest).size).toBeGreaterThan(0)
    }
  })

  it('Vite 插件在 config、transform、configureServer 与 closeBundle 阶段均正确工作', () => {
    const modelJsPath = resolveRealRenderer3dModelPath()
    const raw = fs.readFileSync(modelJsPath, 'utf8')

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-draco-plugin-'))
    tempDirs.push(tmpRoot)
    const publicDir = path.join(tmpRoot, 'public')
    const outViewerDir = path.join(tmpRoot, 'out', 'renderer', 'file-viewer')
    fs.mkdirSync(outViewerDir, { recursive: true })

    const plugin = patchGltfDracoPlugin({ publicDir, outViewerDir })
    expect(plugin.enforce).toBe('pre')

    // 1. config() 注入 esbuild 预构建插件并记录 build 模式
    const cfg = plugin.config({}, { command: 'build' })
    expect(cfg.optimizeDeps.esbuildOptions.plugins).toHaveLength(1)
    expect(cfg.optimizeDeps.esbuildOptions.plugins[0].name).toBe('ff-esbuild-patch-gltf-draco')

    // 2. esbuild onLoad 回调可对真实 model.js 完成补丁注入
    let registeredOnLoad:
      | ((args: { path: string }) => { contents: string; loader: string })
      | null = null
    createEsbuildGltfDracoPlugin().setup({
      onLoad: (
        _opts: unknown,
        cb: (args: { path: string }) => { contents: string; loader: string }
      ) => {
        registeredOnLoad = cb
      }
    })
    expect(registeredOnLoad).not.toBeNull()
    const esbuildRes = registeredOnLoad!({ path: modelJsPath })
    expect(esbuildRes.loader).toBe('js')
    expect(esbuildRes.contents).toContain('loader.setDRACOLoader(dracoLoader)')

    // 3. transform() 仅转换 @file-viewer/renderer-3d/dist/model.js（兼容 query 参数）
    expect(plugin.transform('export const x = 1', '/other/file.js')).toBeNull()
    const transformed = plugin.transform(raw, `${modelJsPath}?v=12345`)
    expect(transformed?.code).toContain('loader.setDRACOLoader(dracoLoader)')

    // 4. configureServer() 与 closeBundle() 物化 Draco 解码器三件套
    plugin.configureServer()
    plugin.closeBundle.handler()
    for (const file of DRACO_GLTF_ASSET_FILES) {
      expect(
        fs.existsSync(path.join(publicDir, 'file-viewer', 'wasm', 'model', 'draco', file))
      ).toBe(true)
      expect(fs.existsSync(path.join(outViewerDir, 'wasm', 'model', 'draco', file))).toBe(true)
    }
  })

  it('补丁生成的 parseGlbOrGltf 在解析成功与失败路径下均先完成异步 parse 再调用 dracoLoader.dispose()', async () => {
    const modelJsPath = resolveRealRenderer3dModelPath()
    const raw = fs.readFileSync(modelJsPath, 'utf8')
    const { code } = patchRenderer3dGltfDracoSource(raw)

    // 提取补丁后的 parseGlbOrGltf 函数体并用 mock loader 验证异步时序
    const match = code.match(/const parseGlbOrGltf = async \(\) => \{[\s\S]*?\n    \};/)
    expect(match).not.toBeNull()

    const events: string[] = []
    let shouldFail = false
    const makeParseFn = (dracoDecoderPath: string | undefined) => {
      const rewrittenBody = match![0].replace(
        /const \[\{ GLTFLoader \}, \{ DRACOLoader \}\] = await Promise\.all\(\[[\s\S]*?\]\);/,
        'const { GLTFLoader, DRACOLoader } = __mocks;'
      )
      // eslint-disable-next-line no-new-func
      const factory = new Function(
        '__mocks',
        'context',
        'target',
        'resolveFileViewerRuntimeAssetBaseUrl',
        'getResourcePath',
        'sourceUrl',
        'normalizedType',
        'readText',
        'buffer',
        'THREE',
        `${rewrittenBody}\nreturn parseGlbOrGltf;`
      )
      class MockDRACOLoader {
        setWorkerLimit(n: number) {
          events.push(`workerLimit:${n}`)
        }
        setDecoderPath(p: string) {
          events.push(`decoderPath:${p}`)
        }
        dispose() {
          events.push('dispose')
        }
      }
      class MockGLTFLoader {
        setDRACOLoader(_d: unknown) {
          events.push('setDRACOLoader')
        }
        parse(_input: unknown, _path: string, onLoad: (r: any) => void, onError: (e: any) => void) {
          events.push('parse:start')
          setTimeout(() => {
            if (shouldFail) {
              events.push('parse:reject')
              onError(new Error('decode failed'))
            } else {
              events.push('parse:resolve')
              onLoad({ scene: { ok: true }, animations: [] })
            }
          }, 5)
        }
      }
      return factory(
        { GLTFLoader: MockGLTFLoader, DRACOLoader: MockDRACOLoader },
        { options: { model: dracoDecoderPath !== undefined ? { dracoDecoderPath } : {} } },
        { ownerDocument: {} },
        () => 'app://renderer/file-viewer',
        () => '',
        '',
        'glb',
        () => '',
        new ArrayBuffer(8),
        {}
      ) as () => Promise<any>
    }

    // 成功路径：显式 dracoDecoderPath（缺尾斜杠自动补齐）且 dispose 发生在 parse:resolve 之后
    const scene = await makeParseFn('http://127.0.0.1:38100/file-viewer/wasm/model/draco')()
    expect(scene).toEqual({ ok: true })
    expect(events).toEqual([
      'workerLimit:2',
      'decoderPath:http://127.0.0.1:38100/file-viewer/wasm/model/draco/',
      'setDRACOLoader',
      'parse:start',
      'parse:resolve',
      'dispose'
    ])

    // 失败路径：未传 dracoDecoderPath 时回退至 runtime assetBaseUrl，且 reject 后仍调用 dispose
    events.length = 0
    shouldFail = true
    await expect(makeParseFn(undefined)()).rejects.toThrow('decode failed')
    expect(events).toEqual([
      'workerLimit:2',
      'decoderPath:app://renderer/file-viewer/wasm/model/draco/',
      'setDRACOLoader',
      'parse:start',
      'parse:reject',
      'dispose'
    ])
  })
})
