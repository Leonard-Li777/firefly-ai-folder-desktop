/**
 * 零外部依赖原生 WebGL 交互式 3D 视口（专用于 Blender .blend 场景预览）
 *
 * 功能：
 * - 鼠标左键拖拽轨道旋转（Orbit）、右键/Shift+左键平移（Pan）、滚轮缩放（Zoom）、双击重置视角
 * - 三点布光（主光 + 补光 + 环境光）实体着色、实体+线框叠加、纯线框三种渲染模式
 * - Blender 风格参考地面网格与 X/Z 坐标轴指示线
 * - 严格 CSP 兼容（无 eval / 无外部脚本），组件卸载完整释放 GPU 资源
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '@app/languages'
import { MaterialIcon, cn } from '../../../lib/utils'
import type { BlendScene3D } from '../../../lib/blend-parser'
import { captureCanvasThumbnail } from '../../../lib/renderer-thumbnail-capture'
import {
  formatWebGLRenderErrorReason,
  type WebGLRenderErrorInfo
} from '../../../lib/webgl-error-utils'

type ShadingMode = 'solid' | 'solid-wire' | 'wireframe'

interface BlendViewport3DProps {
  scene: BlendScene3D
  filePath?: string
  className?: string
}

const SOLID_VS = `
attribute vec3 aPos;
attribute vec3 aNormal;
uniform mat4 uMvp;
uniform mat4 uModelView;
varying vec3 vNormal;
varying vec3 vViewPos;
void main() {
  vec4 mv = uModelView * vec4(aPos, 1.0);
  vViewPos = -mv.xyz;
  vNormal = mat3(uModelView) * aNormal;
  gl_Position = uMvp * vec4(aPos, 1.0);
}
`

const SOLID_FS = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vViewPos;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 v = normalize(vViewPos);
  vec3 keyDir = normalize(vec3(0.55, 0.85, 0.65));
  vec3 fillDir = normalize(vec3(-0.7, 0.35, -0.5));
  float keyDiff = max(dot(n, keyDir), 0.0);
  float fillDiff = max(dot(n, fillDir), 0.0) * 0.35;
  vec3 halfVec = normalize(keyDir + v);
  float spec = pow(max(dot(n, halfVec), 0.0), 36.0) * 0.25;
  vec3 baseColor = vec3(0.76, 0.80, 0.86);
  vec3 color = baseColor * (0.28 + keyDiff * 0.68 + fillDiff) + vec3(spec);
  gl_FragColor = vec4(color, 1.0);
}
`

const LINE_VS = `
attribute vec3 aPos;
uniform mat4 uMvp;
void main() {
  gl_Position = uMvp * vec4(aPos, 1.0);
}
`

const LINE_FS = `
precision mediump float;
uniform vec4 uColor;
void main() {
  gl_FragColor = uColor;
}
`

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type)
  if (!s) return null
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s)
    return null
  }
  return s
}

function createProgram(
  gl: WebGLRenderingContext,
  vsSrc: string,
  fsSrc: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1.0 / Math.tan(fovRad * 0.5)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number]
): Float32Array {
  let zx = eye[0] - target[0]
  let zy = eye[1] - target[1]
  let zz = eye[2] - target[2]
  let len = Math.hypot(zx, zy, zz) || 1
  zx /= len
  zy /= len
  zz /= len

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  len = Math.hypot(xx, xy, xz) || 1
  xx /= len
  xy /= len
  xz /= len

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  return new Float32Array([
    xx,
    yx,
    zx,
    0,
    xy,
    yy,
    zy,
    0,
    xz,
    yz,
    zz,
    0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1
  ])
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]
    const b1 = b[col * 4 + 1]
    const b2 = b[col * 4 + 2]
    const b3 = b[col * 4 + 3]
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function buildGridBuffers(center: [number, number, number], radius: number, minY: number) {
  const halfExtent = Math.max(2, Math.ceil(radius * 2.4))
  const divisions = 10
  const step = (halfExtent * 2) / divisions
  const y = Number.isFinite(minY) ? minY : 0
  const cx = center[0]
  const cz = center[2]

  const gridLines: number[] = []
  for (let i = 0; i <= divisions; i++) {
    const offset = -halfExtent + i * step
    if (i === divisions / 2) continue // 中心轴单独着色
    gridLines.push(cx - halfExtent, y, cz + offset, cx + halfExtent, y, cz + offset)
    gridLines.push(cx + offset, y, cz - halfExtent, cx + offset, y, cz + halfExtent)
  }

  const xAxis = new Float32Array([cx - halfExtent, y, cz, cx + halfExtent, y, cz])
  const zAxis = new Float32Array([cx, y, cz - halfExtent, cx, y, cz + halfExtent])
  return {
    grid: new Float32Array(gridLines),
    xAxis,
    zAxis
  }
}

export const BlendViewport3D: React.FC<BlendViewport3DProps> = ({ scene, filePath, className }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [shading, setShading] = useState<ShadingMode>('solid-wire')
  const [webglError, setWebglError] = useState<WebGLRenderErrorInfo | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const autoRestoreCountRef = useRef(0)

  const shadingRef = useRef<ShadingMode>(shading)
  shadingRef.current = shading

  const cameraRef = useRef({
    yaw: Math.PI * 0.25,
    pitch: 0.45,
    distance: Math.max(2.5, scene.bounds.radius * 3.0),
    target: [...scene.bounds.center] as [number, number, number]
  })

  const drawRef = useRef<() => void>(() => {})

  const resetCamera = useCallback(() => {
    cameraRef.current = {
      yaw: Math.PI * 0.25,
      pitch: 0.45,
      distance: Math.max(2.5, scene.bounds.radius * 3.0),
      target: [...scene.bounds.center] as [number, number, number]
    }
    drawRef.current()
  }, [scene])

  useEffect(() => {
    resetCamera()
  }, [resetCamera])

  useEffect(() => {
    drawRef.current()
  }, [shading])

  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return

    const gl = canvas.getContext('webgl', {
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true
    })
    if (!gl) {
      setWebglError(formatWebGLRenderErrorReason('Error creating WebGL context.'))
      return
    }
    setWebglError(null)

    const onContextLost = (e: Event) => {
      e.preventDefault()
      setWebglError(formatWebGLRenderErrorReason('webglcontextlost'))
    }
    const onContextRestored = () => {
      // 最多自动恢复 1 次，避免显存持续不足时触发 GPU 重启抖动循环
      if (autoRestoreCountRef.current < 1) {
        autoRestoreCountRef.current += 1
        setRetryNonce(n => n + 1)
      }
    }
    canvas.addEventListener('webglcontextlost', onContextLost, false)
    canvas.addEventListener('webglcontextrestored', onContextRestored, false)

    const solidProg = createProgram(gl, SOLID_VS, SOLID_FS)
    const lineProg = createProgram(gl, LINE_VS, LINE_FS)
    if (!solidProg || !lineProg) {
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      setWebglError(formatWebGLRenderErrorReason('WebGL shader compilation failed'))
      return
    }

    const posBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
    gl.bufferData(gl.ARRAY_BUFFER, scene.positions, gl.STATIC_DRAW)

    const normBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf)
    gl.bufferData(gl.ARRAY_BUFFER, scene.normals, gl.STATIC_DRAW)

    const wireBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
    gl.bufferData(gl.ARRAY_BUFFER, scene.wireEdges, gl.STATIC_DRAW)

    const { grid, xAxis, zAxis } = buildGridBuffers(
      scene.bounds.center,
      scene.bounds.radius,
      scene.bounds.min[1]
    )
    const gridBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf)
    gl.bufferData(gl.ARRAY_BUFFER, grid, gl.STATIC_DRAW)

    const xAxisBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, xAxisBuf)
    gl.bufferData(gl.ARRAY_BUFFER, xAxis, gl.STATIC_DRAW)

    const zAxisBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, zAxisBuf)
    gl.bufferData(gl.ARRAY_BUFFER, zAxis, gl.STATIC_DRAW)

    const solidLoc = {
      aPos: gl.getAttribLocation(solidProg, 'aPos'),
      aNormal: gl.getAttribLocation(solidProg, 'aNormal'),
      uMvp: gl.getUniformLocation(solidProg, 'uMvp'),
      uModelView: gl.getUniformLocation(solidProg, 'uModelView')
    }
    const lineLoc = {
      aPos: gl.getAttribLocation(lineProg, 'aPos'),
      uMvp: gl.getUniformLocation(lineProg, 'uMvp'),
      uColor: gl.getUniformLocation(lineProg, 'uColor')
    }

    const drawLines = (
      buf: WebGLBuffer | null,
      vertCount: number,
      mvp: Float32Array,
      rgba: [number, number, number, number]
    ) => {
      if (!buf || vertCount <= 0) return
      gl.useProgram(lineProg)
      gl.uniformMatrix4fv(lineLoc.uMvp, false, mvp)
      gl.uniform4f(lineLoc.uColor, rgba[0], rgba[1], rgba[2], rgba[3])
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(lineLoc.aPos)
      gl.vertexAttribPointer(lineLoc.aPos, 3, gl.FLOAT, false, 0, 0)
      gl.drawArrays(gl.LINES, 0, vertCount)
    }

    const render = () => {
      const rect = container.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const width = Math.max(1, Math.floor(rect.width * dpr))
      const height = Math.max(1, Math.floor(rect.height * dpr))
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }

      gl.viewport(0, 0, width, height)
      gl.clearColor(0.145, 0.155, 0.175, 1.0)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.enable(gl.DEPTH_TEST)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

      const cam = cameraRef.current
      const cosPitch = Math.cos(cam.pitch)
      const eye: [number, number, number] = [
        cam.target[0] + cam.distance * cosPitch * Math.sin(cam.yaw),
        cam.target[1] + cam.distance * Math.sin(cam.pitch),
        cam.target[2] + cam.distance * cosPitch * Math.cos(cam.yaw)
      ]

      const aspect = width / height
      const near = Math.max(0.01, scene.bounds.radius * 0.01)
      const far = Math.max(100, scene.bounds.radius * 80)
      const proj = mat4Perspective((45 * Math.PI) / 180, aspect, near, far)
      const view = mat4LookAt(eye, cam.target, [0, 1, 0])
      const mvp = mat4Multiply(proj, view)

      // 1. 地面参考网格与坐标轴
      drawLines(gridBuf, grid.length / 3, mvp, [0.35, 0.38, 0.44, 0.45])
      drawLines(xAxisBuf, 2, mvp, [0.85, 0.32, 0.35, 0.8])
      drawLines(zAxisBuf, 2, mvp, [0.32, 0.58, 0.92, 0.8])

      const mode = shadingRef.current
      const triVertCount = scene.positions.length / 3

      // 2. 实体着色
      if (mode === 'solid' || mode === 'solid-wire') {
        gl.useProgram(solidProg)
        gl.uniformMatrix4fv(solidLoc.uMvp, false, mvp)
        gl.uniformMatrix4fv(solidLoc.uModelView, false, view)
        gl.enable(gl.POLYGON_OFFSET_FILL)
        gl.polygonOffset(1.0, 1.0)

        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
        gl.enableVertexAttribArray(solidLoc.aPos)
        gl.vertexAttribPointer(solidLoc.aPos, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, normBuf)
        gl.enableVertexAttribArray(solidLoc.aNormal)
        gl.vertexAttribPointer(solidLoc.aNormal, 3, gl.FLOAT, false, 0, 0)

        gl.drawArrays(gl.TRIANGLES, 0, triVertCount)
        gl.disable(gl.POLYGON_OFFSET_FILL)
        gl.disableVertexAttribArray(solidLoc.aNormal)
      }

      // 3. 线框叠加或纯线框
      if (mode === 'solid-wire' || mode === 'wireframe') {
        const edgeColor: [number, number, number, number] =
          mode === 'wireframe' ? [0.62, 0.82, 1.0, 0.9] : [0.12, 0.14, 0.18, 0.38]
        drawLines(wireBuf, scene.wireEdges.length / 3, mvp, edgeColor)
      }
    }

    drawRef.current = render
    render()
    void captureCanvasThumbnail(filePath, canvas)

    // 交互控制：左键旋转，右键 / Shift+左键平移，滚轮缩放
    let dragging = false
    let panMode = false
    let lastX = 0
    let lastY = 0

    const onPointerDown = (e: PointerEvent) => {
      dragging = true
      panMode = e.button === 2 || e.shiftKey
      lastX = e.clientX
      lastY = e.clientY
      canvas.setPointerCapture(e.pointerId)
    }

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return
      const dx = e.clientX - lastX
      const dy = e.clientY - lastY
      lastX = e.clientX
      lastY = e.clientY

      const cam = cameraRef.current
      if (panMode) {
        const panScale = cam.distance * 0.0022
        const rightX = Math.cos(cam.yaw)
        const rightZ = -Math.sin(cam.yaw)
        cam.target[0] -= dx * rightX * panScale
        cam.target[2] -= dx * rightZ * panScale
        cam.target[1] += dy * panScale
      } else {
        cam.yaw -= dx * 0.008
        cam.pitch = Math.max(-Math.PI * 0.48, Math.min(Math.PI * 0.48, cam.pitch + dy * 0.008))
      }
      render()
    }

    const onPointerUp = (e: PointerEvent) => {
      dragging = false
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId)
      }
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = e.deltaY > 0 ? 1.12 : 0.89
      const minDist = Math.max(0.2, scene.bounds.radius * 0.4)
      const maxDist = Math.max(50, scene.bounds.radius * 25)
      cameraRef.current.distance = Math.max(
        minDist,
        Math.min(maxDist, cameraRef.current.distance * factor)
      )
      render()
    }

    const onContextMenu = (e: MouseEvent) => e.preventDefault()

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('contextmenu', onContextMenu)

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => render()) : null
    ro?.observe(container)

    return () => {
      ro?.disconnect()
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('contextmenu', onContextMenu)
      gl.deleteBuffer(posBuf)
      gl.deleteBuffer(normBuf)
      gl.deleteBuffer(wireBuf)
      gl.deleteBuffer(gridBuf)
      gl.deleteBuffer(xAxisBuf)
      gl.deleteBuffer(zAxisBuf)
      gl.deleteProgram(solidProg)
      gl.deleteProgram(lineProg)
    }
  }, [scene, retryNonce])

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative w-full h-[360px] sm:h-[420px] select-none overflow-hidden bg-[#25272d]',
        className
      )}
    >
      <canvas
        ref={canvasRef}
        onDoubleClick={resetCamera}
        className="w-full h-full block cursor-grab active:cursor-grabbing"
      />

      {webglError && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center p-6 text-center bg-background/90 backdrop-blur-sm">
          <MaterialIcon icon="error_outline" className="text-3xl text-destructive/80 mb-2" />
          <p className="text-sm font-medium text-foreground mb-1.5">{webglError.title}</p>
          <p className="text-xs text-muted-foreground max-w-md leading-relaxed">
            {webglError.reason}
          </p>
          {webglError.detail && (
            <p className="mt-2 text-[11px] font-mono text-muted-foreground/75 max-w-md break-all">
              {webglError.detail}
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              autoRestoreCountRef.current = 0
              setWebglError(null)
              setRetryNonce(n => n + 1)
            }}
            className="mt-4 px-3 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
          >
            {t('重试渲染')}
          </button>
        </div>
      )}

      {/* 右上角着色模式与视角控制条 */}
      <div className="absolute top-3 right-3 flex items-center gap-1 p-1 rounded-lg bg-black/55 backdrop-blur-sm border border-white/10 text-[11px] text-white/85">
        <button
          type="button"
          onClick={() => setShading('solid')}
          className={cn(
            'px-2 py-1 rounded transition-colors cursor-pointer',
            shading === 'solid' ? 'bg-primary text-primary-foreground' : 'hover:bg-white/10'
          )}
        >
          {t('实体')}
        </button>
        <button
          type="button"
          onClick={() => setShading('solid-wire')}
          className={cn(
            'px-2 py-1 rounded transition-colors cursor-pointer',
            shading === 'solid-wire' ? 'bg-primary text-primary-foreground' : 'hover:bg-white/10'
          )}
        >
          {t('线框叠加')}
        </button>
        <button
          type="button"
          onClick={() => setShading('wireframe')}
          className={cn(
            'px-2 py-1 rounded transition-colors cursor-pointer',
            shading === 'wireframe' ? 'bg-primary text-primary-foreground' : 'hover:bg-white/10'
          )}
        >
          {t('线框')}
        </button>
        <button
          type="button"
          onClick={resetCamera}
          title={t('重置视角')}
          className="px-1.5 py-1 rounded hover:bg-white/10 transition-colors cursor-pointer flex items-center"
        >
          <MaterialIcon icon="center_focus_strong" className="text-sm" />
        </button>
      </div>

      {/* 左下角模型统计与交互提示 */}
      <div className="absolute bottom-3 left-3 px-2.5 py-1 rounded-md bg-black/50 backdrop-blur-sm border border-white/10 text-[11px] text-white/80 pointer-events-none flex items-center gap-2">
        <span className="font-mono">
          {scene.meshCount} {t('网格')} · {scene.vertexCount.toLocaleString()} {t('顶点')} ·{' '}
          {scene.triangleCount.toLocaleString()} {t('三角面')}
        </span>
        <span className="text-white/45 hidden sm:inline">·</span>
        <span className="text-white/60 hidden sm:inline">{t('拖拽旋转 / 滚轮缩放')}</span>
      </div>
    </div>
  )
}
