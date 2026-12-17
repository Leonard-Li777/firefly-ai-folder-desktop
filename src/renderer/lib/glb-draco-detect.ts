/**
 * GLB / glTF Draco 压缩扩展检测器
 *
 * `@file-viewer/renderer-3d` 默认 GLTFLoader 未挂载 DRACOLoader，遇到包含
 * `KHR_draco_mesh_compression` 扩展的模型会直接报错。
 * 本工具在毫秒级读取 GLB JSON chunk 或 glTF 文本，提前识别 Draco 压缩模型以便走
 * 内置 Three.js + DRACOLoader 离线渲染视口。
 */

export interface GlbDracoInspectResult {
  usesDraco: boolean
  extensionsUsed: string[]
  extensionsRequired: string[]
}

export function inspectGlbDraco(buffer: ArrayBuffer, ext: string): GlbDracoInspectResult {
  const empty: GlbDracoInspectResult = {
    usesDraco: false,
    extensionsUsed: [],
    extensionsRequired: []
  }

  try {
    const normalized = ext.toLowerCase().replace(/^\./, '')
    let jsonText = ''

    if (normalized === 'glb') {
      if (buffer.byteLength < 20) return empty
      const view = new DataView(buffer)
      // Magic "glTF" = 0x46546C67
      if (view.getUint32(0, true) !== 0x46546c67) return empty
      const chunk0Length = view.getUint32(12, true)
      const chunk0Type = view.getUint32(16, true)
      // JSON chunk type = 0x4E4F534A ("JSON")
      if (chunk0Type !== 0x4e4f534a || 20 + chunk0Length > buffer.byteLength) return empty
      jsonText = new TextDecoder('utf-8').decode(new Uint8Array(buffer, 20, chunk0Length))
    } else if (normalized === 'gltf') {
      const sliceLen = Math.min(buffer.byteLength, 2 * 1024 * 1024)
      jsonText = new TextDecoder('utf-8').decode(new Uint8Array(buffer, 0, sliceLen))
      if (!jsonText.includes('KHR_draco_mesh_compression')) return empty
    } else {
      return empty
    }

    const parsed = JSON.parse(jsonText) as {
      extensionsUsed?: unknown
      extensionsRequired?: unknown
    }
    const extensionsUsed = Array.isArray(parsed.extensionsUsed)
      ? parsed.extensionsUsed.filter((x): x is string => typeof x === 'string')
      : []
    const extensionsRequired = Array.isArray(parsed.extensionsRequired)
      ? parsed.extensionsRequired.filter((x): x is string => typeof x === 'string')
      : []

    const usesDraco =
      extensionsUsed.includes('KHR_draco_mesh_compression') ||
      extensionsRequired.includes('KHR_draco_mesh_compression')

    return { usesDraco, extensionsUsed, extensionsRequired }
  } catch {
    return empty
  }
}
