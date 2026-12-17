import fs from 'fs'
import os from 'os'
import path from 'path'
import vm from 'vm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OCCT_CSP_PATCH_MARKER,
  patchOcctCspPlugin,
  patchOcctFileOnDisk,
  patchOcctImportJsSource,
  resolveOcctAssetPaths
} from '../../scripts/vite-plugin-patch-occt-csp.mjs'

function resolveTestOcctAssets(): { jsPath: string; wasmPath: string } {
  const publicDir = path.resolve(__dirname, '../../public')
  // Prefer node_modules copy first so we can verify unpatched EvalError before patching
  const resolved = resolveOcctAssetPaths() || resolveOcctAssetPaths(publicDir)
  expect(resolved).not.toBeNull()
  expect(fs.existsSync(resolved!.jsPath)).toBe(true)
  expect(fs.existsSync(resolved!.wasmPath)).toBe(true)
  return resolved!
}

async function initOcctInStrictCspVm(jsCode: string, wasmBinary: Uint8Array): Promise<any> {
  const sandbox: Record<string, any> = {
    console,
    TextDecoder,
    TextEncoder,
    URL,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    ArrayBuffer,
    DataView,
    WebAssembly,
    Promise,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    performance,
    module: { exports: {} }
  }
  sandbox.exports = sandbox.module.exports
  sandbox.self = sandbox
  sandbox.globalThis = sandbox

  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: true }
  })
  const factory = vm.runInContext(`${jsCode}\n;module.exports;`, ctx)
  return factory({ wasmBinary })
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('vite-plugin-patch-occt-csp', () => {
  it('patches occt-import-js.js cleanly, removes dynamic Function execution, and is idempotent', () => {
    const assets = resolveTestOcctAssets()
    const raw = fs.readFileSync(assets.jsPath, 'utf8')

    const first = patchOcctImportJsSource(raw)
    expect(first.code).toContain(OCCT_CSP_PATCH_MARKER)
    expect(first.code).not.toContain('newFunc(Function,')
    expect(first.code).not.toContain('Function}()("return this")')
    expect(first.code).toContain('Reflect.construct(func,callArgs)')

    const second = patchOcctImportJsSource(first.code)
    expect(second.patched).toBe(false)
    expect(second.alreadyPatched).toBe(true)
    expect(second.code).toBe(first.code)
  })

  it('fails fast when upstream format changes for embind invokers or emval_get_global', () => {
    expect(() =>
      patchOcctImportJsSource('function unknown() { return newFunc(Function, ["a"]); }')
    ).toThrow(/format changed/i)
    expect(() => patchOcctImportJsSource('var g = () => Function}()("return this");')).toThrow(
      /emval_get_global signature not found/i
    )
  })

  it('fails without patch and succeeds with patch under strict V8 CSP (strings: false, wasm: true)', async () => {
    const assets = resolveTestOcctAssets()
    const raw = fs.readFileSync(assets.jsPath, 'utf8')
    const wasmBinary = new Uint8Array(fs.readFileSync(assets.wasmPath))

    // Unpatched source must fail under strict CSP
    if (!raw.includes(OCCT_CSP_PATCH_MARKER)) {
      await expect(initOcctInStrictCspVm(raw, wasmBinary)).rejects.toThrow(
        /Code generation from strings disallowed/i
      )
    }

    const { code: patched } = patchOcctImportJsSource(raw)
    const occt = await initOcctInStrictCspVm(patched, wasmBinary)
    expect(typeof occt.ReadIgesFile).toBe('function')
    expect(typeof occt.ReadStepFile).toBe('function')

    // Verify ReadIgesFile executes end-to-end through patched embind invokers
    const privateIges = path.resolve(
      __dirname,
      '../../pro/tests/fixtures/PRIVATE/design/3d-cad/curve_geom_plate.igs'
    )
    if (fs.existsSync(privateIges)) {
      const igesBytes = new Uint8Array(fs.readFileSync(privateIges))
      const result = occt.ReadIgesFile(igesBytes, null)
      expect(result.success).toBe(true)
      expect(Array.isArray(result.meshes)).toBe(true)
      expect(result.root).toBeDefined()
    } else {
      // Minimal probe so CI without PRIVATE fixtures still exercises ReadIgesFile binding
      const res = occt.ReadIgesFile(new Uint8Array([0]), null)
      expect(typeof res.success).toBe('boolean')
    }
  }, 30000)

  it('serves patched JS for GET/HEAD, ignores POST, and fails fast in closeBundle if artifact is missing', () => {
    const assets = resolveTestOcctAssets()
    const raw = fs.readFileSync(assets.jsPath, 'utf8')

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-occt-csp-'))
    tempDirs.push(tmpRoot)
    const publicDir = path.join(tmpRoot, 'public')
    const outViewerDir = path.join(tmpRoot, 'out', 'renderer', 'file-viewer')
    const pubFile = path.join(publicDir, 'file-viewer', 'wasm', 'model', 'occt-import-js.js')
    const outFile = path.join(outViewerDir, 'wasm', 'model', 'occt-import-js.js')

    fs.mkdirSync(path.dirname(pubFile), { recursive: true })
    fs.mkdirSync(outViewerDir, { recursive: true })
    fs.writeFileSync(pubFile, raw, 'utf8')

    const plugin = patchOcctCspPlugin({ publicDir, outViewerDir })
    expect(plugin.enforce).toBe('pre')

    // closeBundle must fail fast when outViewerDir exists but occt-import-js.js is missing
    expect(() => plugin.closeBundle.handler()).toThrow(/Expected build artifact not found/i)

    // Write build artifact and verify closeBundle patches it without mutating publicDir
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, raw, 'utf8')
    plugin.closeBundle.handler()
    expect(fs.readFileSync(outFile, 'utf8')).toContain(OCCT_CSP_PATCH_MARKER)
    expect(fs.readFileSync(pubFile, 'utf8')).toBe(raw)

    // Dev server middleware: GET returns patched code, HEAD returns empty body, POST calls next()
    const middlewares: Array<(req: any, res: any, next: any) => void> = []
    plugin.configureServer({
      middlewares: {
        use: (fn: (req: any, res: any, next: any) => void) => middlewares.push(fn)
      }
    })
    expect(middlewares).toHaveLength(1)

    const headers: Record<string, string> = {}
    let body = ''
    let statusCode = 0
    middlewares[0](
      { url: '/file-viewer/wasm/model/occt-import-js.js?t=123', method: 'GET' },
      {
        set statusCode(code: number) {
          statusCode = code
        },
        setHeader(k: string, v: string) {
          headers[k.toLowerCase()] = v
        },
        end(chunk?: string) {
          body = chunk || ''
        }
      },
      () => {
        throw new Error('next() should not be called for GET occt-import-js.js')
      }
    )
    expect(statusCode).toBe(200)
    expect(headers['content-type']).toContain('application/javascript')
    expect(body).toContain(OCCT_CSP_PATCH_MARKER)
    expect(body).not.toContain('newFunc(Function,')

    let headBody = 'sentinel'
    middlewares[0](
      { url: '/file-viewer/wasm/model/occt-import-js.js', method: 'HEAD' },
      {
        set statusCode(_code: number) {},
        setHeader() {},
        end(chunk?: string) {
          headBody = chunk ?? ''
        }
      },
      () => {
        throw new Error('next() should not be called for HEAD occt-import-js.js')
      }
    )
    expect(headBody).toBe('')

    let postPassedThrough = false
    middlewares[0](
      { url: '/file-viewer/wasm/model/occt-import-js.js', method: 'POST' },
      { set statusCode(_c: number) {}, setHeader() {}, end() {} },
      () => {
        postPassedThrough = true
      }
    )
    expect(postPassedThrough).toBe(true)
    expect(patchOcctFileOnDisk(path.join(tmpRoot, 'nonexistent.js')).exists).toBe(false)
  })
})
