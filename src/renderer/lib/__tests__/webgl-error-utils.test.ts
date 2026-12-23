import { describe, expect, it, vi } from 'vitest'

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

import { classifyWebGLError, formatWebGLRenderErrorReason } from '../webgl-error-utils'

describe('webgl-error-utils', () => {
  it('classifies Chromium domain-blocked WebGL context loss', () => {
    const msg =
      'THREE.WebGLRenderer: A WebGL context could not be created. Reason: Web page caused context loss and was blocked'
    expect(classifyWebGLError(msg)).toBe('context_blocked')
    const info = formatWebGLRenderErrorReason(msg)
    expect(info.isWebGL).toBe(true)
    expect(info.kind).toBe('context_blocked')
    expect(info.title).toContain('3D')
    expect(info.reason).toContain('GPU')
    expect(info.detail).toBe(msg)
  })

  it('classifies runtime webglcontextlost events', () => {
    expect(classifyWebGLError('webglcontextlost')).toBe('context_lost')
    const info = formatWebGLRenderErrorReason(new Error('WebGL context lost'))
    expect(info.isWebGL).toBe(true)
    expect(info.kind).toBe('context_lost')
    expect(info.reason).toContain('显存')
  })

  it('classifies THREE.WebGLRenderer context creation errors', () => {
    const err = new Error('Error creating WebGL context.')
    expect(classifyWebGLError(err)).toBe('context_unavailable')
    const info = formatWebGLRenderErrorReason(err)
    expect(info.isWebGL).toBe(true)
    expect(info.kind).toBe('context_unavailable')
    expect(info.reason).toContain('WebGL')
  })

  it('classifies shader compilation and program link failures as WebGL errors', () => {
    const info = formatWebGLRenderErrorReason('WebGL shader compilation failed')
    expect(info.isWebGL).toBe(true)
    expect(info.kind).toBe('context_unavailable')
    expect(info.detail).toBe('WebGL shader compilation failed')
  })

  it('keeps non-WebGL errors as generic without misclassifying', () => {
    const info = formatWebGLRenderErrorReason('Invalid Draco bitstream')
    expect(info.isWebGL).toBe(false)
    expect(info.kind).toBe('generic')
    expect(info.reason).toBe('Invalid Draco bitstream')
  })

  it('handles empty or nullish inputs gracefully', () => {
    const info = formatWebGLRenderErrorReason(undefined)
    expect(info.isWebGL).toBe(false)
    expect(info.kind).toBe('generic')
    expect(info.reason.length).toBeGreaterThan(0)
  })
})
