import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'

export const GLTF_DRACO_PATCH_MARKER = '/* ff-gltf-draco-patched:v1 */'

export const DRACO_GLTF_ASSET_FILES = [
  'draco_decoder.wasm',
  'draco_wasm_wrapper.js',
  'draco_decoder.js'
]

const RENDERER_3D_MODEL_RE = /@file-viewer[\\/]renderer-3d[\\/]dist[\\/]model\.js$/

const PARSE_GLB_OR_GLTF_ORIGINAL = [
  '    const parseGlbOrGltf = async () => {',
  "        const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');",
  '        const loader = new GLTFLoader();',
  '        const resourcePath = getResourcePath(sourceUrl);',
  "        const input = normalizedType === 'gltf' ? readText() : buffer;",
  '        return await new Promise((resolve, reject) => {',
  '            loader.parse(input, resourcePath, gltf => {',
  '                if (gltf.animations?.length) {',
  '                    mixer = new THREE.AnimationMixer(gltf.scene);',
  '                    gltf.animations.forEach(clip => mixer?.clipAction(clip).play());',
  '                }',
  '                resolve(gltf.scene);',
  '            }, reject);',
  '        });',
  '    };'
].join('\n')

const PARSE_GLB_OR_GLTF_PATCHED = [
  '    const parseGlbOrGltf = async () => {',
  '        const [{ GLTFLoader }, { DRACOLoader }] = await Promise.all([',
  "            import('three/addons/loaders/GLTFLoader.js'),",
  "            import('three/addons/loaders/DRACOLoader.js'),",
  '        ]);',
  '        const loader = new GLTFLoader();',
  '        const dracoLoader = new DRACOLoader();',
  '        dracoLoader.setWorkerLimit(2);',
  "        const rawDracoPath = typeof context?.options?.model?.dracoDecoderPath === 'string'",
  '            ? context.options.model.dracoDecoderPath.trim()',
  "            : '';",
  '        if (rawDracoPath) {',
  "            dracoLoader.setDecoderPath(rawDracoPath.endsWith('/') ? rawDracoPath : `${rawDracoPath}/`);",
  '        } else {',
  '            const baseUrl = resolveFileViewerRuntimeAssetBaseUrl(target.ownerDocument);',
  '            if (baseUrl) {',
  "                const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;",
  '                dracoLoader.setDecoderPath(`${normalizedBase}wasm/model/draco/`);',
  '            }',
  '        }',
  '        loader.setDRACOLoader(dracoLoader);',
  '        const resourcePath = getResourcePath(sourceUrl);',
  "        const input = normalizedType === 'gltf' ? readText() : buffer;",
  '        try {',
  '            return await new Promise((resolve, reject) => {',
  '                loader.parse(input, resourcePath, gltf => {',
  '                    if (gltf.animations?.length) {',
  '                        mixer = new THREE.AnimationMixer(gltf.scene);',
  '                        gltf.animations.forEach(clip => mixer?.clipAction(clip).play());',
  '                    }',
  '                    resolve(gltf.scene);',
  '                }, reject);',
  '            });',
  '        } finally {',
  '            dracoLoader.dispose();',
  '        }',
  '    };'
].join('\n')

/**
 * 为 `@file-viewer/renderer-3d/dist/model.js` 的 `parseGlbOrGltf` 注入 Three.js `DRACOLoader`，
 * 解决包含 `KHR_draco_mesh_compression` 扩展的 GLB/GLTF 3D 模型预览报
 * `THREE.GLTFLoader: No DRACOLoader instance provided.` 的上游缺陷，并在解析结束后释放 Worker。
 *
 * @param {string} source
 * @returns {{ code: string, patched: boolean, alreadyPatched: boolean }}
 */
export function patchRenderer3dGltfDracoSource(source) {
  if (typeof source !== 'string') {
    throw new TypeError('[patch-gltf-draco] source must be a string')
  }

  if (source.includes(GLTF_DRACO_PATCH_MARKER)) {
    if (!source.includes('setDRACOLoader(')) {
      throw new Error(
        '[patch-gltf-draco] Patched marker present but setDRACOLoader call is missing'
      )
    }
    return { code: source, patched: false, alreadyPatched: true }
  }

  // 若上游新版已原生接入 setDRACOLoader，保持原样避免重复注入
  if (source.includes('setDRACOLoader(')) {
    return { code: source, patched: false, alreadyPatched: false }
  }

  const normalized = source.replace(/\r\n/g, '\n')
  if (!normalized.includes(PARSE_GLB_OR_GLTF_ORIGINAL)) {
    throw new Error(
      '[patch-gltf-draco] Upstream @file-viewer/renderer-3d/dist/model.js format changed: parseGlbOrGltf signature not found'
    )
  }

  const next = normalized.replace(PARSE_GLB_OR_GLTF_ORIGINAL, () => PARSE_GLB_OR_GLTF_PATCHED)
  if (!next.includes('setDRACOLoader(dracoLoader)')) {
    throw new Error('[patch-gltf-draco] Failed to inject DRACOLoader into parseGlbOrGltf')
  }

  return {
    code: `${GLTF_DRACO_PATCH_MARKER}\n${next}`,
    patched: true,
    alreadyPatched: false
  }
}

/**
 * 在 pnpm 严格隔离布局下定位 `three/examples/jsm/libs/draco/gltf` 离线解码器目录。
 *
 * @returns {string | null}
 */
export function resolveDracoGltfAssetDir() {
  const req = createRequire(import.meta.url)
  const candidates = []

  // 优先从 @file-viewer/renderer-3d 自身依赖树解析 three，确保离线解码器与运行时 DRACOLoader 版本严格同源
  try {
    const renderer3dPkgPath = req.resolve('@file-viewer/renderer-3d/package.json')
    const nestedReq = createRequire(renderer3dPkgPath)
    const threeEntry = nestedReq.resolve('three')
    const threePkgDir = path.resolve(path.dirname(threeEntry), '..')
    candidates.push(path.join(threePkgDir, 'examples', 'jsm', 'libs', 'draco', 'gltf'))
  } catch {
    // 忽略子依赖解析未命中
  }

  try {
    const threeEntry = req.resolve('three')
    // three 入口通常位于 <pkg>/build/three.cjs 或 <pkg>/build/three.module.js
    const threePkgDir = path.resolve(path.dirname(threeEntry), '..')
    candidates.push(path.join(threePkgDir, 'examples', 'jsm', 'libs', 'draco', 'gltf'))
  } catch {
    // 忽略顶层直接解析未命中
  }

  for (const dir of candidates) {
    if (DRACO_GLTF_ASSET_FILES.every(file => fs.existsSync(path.join(dir, file)))) {
      return dir
    }
  }
  return null
}

/**
 * 将 Three.js 自带的 GLTF Draco 离线解码器拷贝到目标目录，并校验完整性。
 *
 * @param {string} targetDir
 * @param {string | null} [sourceDir]
 * @returns {{ targetDir: string, copiedFiles: string[] }}
 */
export function copyDracoGltfAssetsToDir(targetDir, sourceDir = resolveDracoGltfAssetDir()) {
  if (!sourceDir) {
    throw new Error(
      '[patch-gltf-draco] Unable to locate three/examples/jsm/libs/draco/gltf decoder assets'
    )
  }

  fs.mkdirSync(targetDir, { recursive: true })
  const copiedFiles = []
  for (const file of DRACO_GLTF_ASSET_FILES) {
    const src = path.join(sourceDir, file)
    const dest = path.join(targetDir, file)
    if (!fs.existsSync(src)) {
      throw new Error(`[patch-gltf-draco] Missing Draco decoder asset: ${src}`)
    }
    fs.copyFileSync(src, dest)
    copiedFiles.push(dest)
  }
  return { targetDir, copiedFiles }
}

/**
 * 生成用于 Vite `optimizeDeps.esbuildOptions.plugins` 的 esbuild 插件，
 * 确保开发态预构建 `@file-viewer/renderer-3d` 时同样完成 `DRACOLoader` 注入。
 */
export function createEsbuildGltfDracoPlugin() {
  return {
    name: 'ff-esbuild-patch-gltf-draco',
    setup(build) {
      build.onLoad({ filter: RENDERER_3D_MODEL_RE }, args => {
        const raw = fs.readFileSync(args.path, 'utf8')
        const { code } = patchRenderer3dGltfDracoSource(raw)
        return { contents: code, loader: 'js' }
      })
    }
  }
}

/**
 * Vite 插件：
 * 1. 开发态预构建（esbuild）与生产构建（Rollup transform）同步为 `@file-viewer/renderer-3d` 注入 `DRACOLoader`；
 * 2. 开发态启动与生产态 `closeBundle` 同步将 Three.js 离线 Draco 解码器物化到 `file-viewer/wasm/model/draco/`。
 *
 * @param {{ publicDir: string, outViewerDir: string }} options
 */
export function patchGltfDracoPlugin({ publicDir, outViewerDir }) {
  const publicDracoDir = path.join(publicDir, 'file-viewer', 'wasm', 'model', 'draco')
  const outDracoDir = path.join(outViewerDir, 'wasm', 'model', 'draco')
  let isBuildCommand = false

  return {
    name: 'ff-patch-gltf-draco',
    enforce: 'pre',
    config(_config, env) {
      isBuildCommand = env?.command === 'build'
      return {
        optimizeDeps: {
          esbuildOptions: {
            // 显式注入确定性 define，使 Vite configHash 感知补丁版本并自动失效旧的 .vite/deps 缓存
            define: {
              __FF_GLTF_DRACO_PATCH__: '"v1"'
            },
            plugins: [createEsbuildGltfDracoPlugin()]
          }
        }
      }
    },
    transform(code, id) {
      const cleanId = id.split('?')[0]
      if (!RENDERER_3D_MODEL_RE.test(cleanId)) {
        return null
      }
      const result = patchRenderer3dGltfDracoSource(code)
      return result.patched ? { code: result.code, map: null } : null
    },
    configureServer() {
      // 开发态启动时覆盖同步最新 three 解码器三件套，防止升级 three 后复用陈旧缓存
      copyDracoGltfAssetsToDir(publicDracoDir)
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        if (!isBuildCommand && !fs.existsSync(outViewerDir)) return
        copyDracoGltfAssetsToDir(outDracoDir)
        for (const file of DRACO_GLTF_ASSET_FILES) {
          const target = path.join(outDracoDir, file)
          if (!fs.existsSync(target)) {
            throw new Error(
              `[patch-gltf-draco] Expected Draco decoder artifact not found at ${target}`
            )
          }
        }
      }
    }
  }
}
