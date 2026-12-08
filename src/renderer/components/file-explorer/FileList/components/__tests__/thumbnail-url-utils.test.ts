import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  NATIVE_IMAGE_EXTENSIONS,
  toSafeFileUrl,
  toThumbProtocolUrl,
  isParentPath,
  resolveThumbnailUrl
} from '../thumbnail-url-utils'

// 隔离全局 store：跨工作区串扰防护的兜底分支会读取当前工作区
const mockGetState = vi.fn()
vi.mock('../../../../stores/virtual-directory-store', () => ({
  useVirtualDirectoryStore: {
    getState: () => mockGetState()
  }
}))

describe('toSafeFileUrl', () => {
  it('将 Windows 绝对路径编码为安全的 ff-media:// URL', () => {
    expect(toSafeFileUrl('G:\\person\\h\\av\\10.jpg')).toBe(
      `ff-media://local?path=${encodeURIComponent('G:\\person\\h\\av\\10.jpg')}`
    )
  })

  it('编码中文、空格、方括号等特殊字符，防止截断或解析错乱', () => {
    const raw = 'G:\\person\\h\\av\\[图片]ai 26.8mb tool & analysis.png'
    expect(toSafeFileUrl(raw)).toBe(`ff-media://local?path=${encodeURIComponent(raw)}`)
  })

  it('已是 file:// 或 ff-media:// 开头的 URL 原样返回', () => {
    const url = 'file:///G:/a/b.png'
    expect(toSafeFileUrl(url)).toBe(url)
    const mediaUrl = 'ff-media://local?path=G%3A%2Fa%2Fb.png'
    expect(toSafeFileUrl(mediaUrl)).toBe(mediaUrl)
  })

  it('空值返回空字符串', () => {
    expect(toSafeFileUrl('')).toBe('')
  })
})

describe('isParentPath', () => {
  beforeEach(() => {
    mockGetState.mockReturnValue({ currentWorkspaceDirectory: null })
  })

  it('统一斜杠并忽略大小写判断父子关系', () => {
    expect(isParentPath('G:\\person\\h', 'G:/Person/H/AV/10.jpg')).toBe(true)
    expect(isParentPath('G:\\person\\h', 'G:\\person\\other\\10.jpg')).toBe(false)
    expect(isParentPath('G:\\person\\h', 'G:\\person\\h')).toBe(true)
  })
})

describe('resolveThumbnailUrl', () => {
  beforeEach(() => {
    mockGetState.mockReturnValue({ currentWorkspaceDirectory: null })
  })

  it('原生图片且 thumb 为空时，经 ff-thumb:// 协议降采样返回', () => {
    const result = resolveThumbnailUrl('', 'G:\\person\\h\\av\\10.jpg', 'G:\\person\\h\\av')
    expect(result).toBe(toThumbProtocolUrl('G:\\person\\h\\av\\10.jpg'))
  })

  it('thumb 只是图片自身文件名时，采信 filePath 原文经 ff-thumb:// 返回而非错误拼接', () => {
    const result = resolveThumbnailUrl('10.jpg', 'G:\\person\\h\\av\\10.jpg', 'G:\\person\\h\\av')
    expect(result).toBe(toThumbProtocolUrl('G:\\person\\h\\av\\10.jpg'))
  })

  it('绝对缩略图路径经 ff-thumb:// 协议编码返回', () => {
    const result = resolveThumbnailUrl(
      'G:\\person\\h\\av\\.thumbnail\\frame.webp',
      'G:\\person\\h\\av\\video.mp4',
      'G:\\person\\h\\av'
    )
    expect(result).toBe(toThumbProtocolUrl('G:\\person\\h\\av\\.thumbnail\\frame.webp'))
  })

  it('相对缩略图路径基于合法工作区拼接后经 ff-thumb:// 返回', () => {
    const result = resolveThumbnailUrl(
      '.VirtualDirectory/.thumbnail/frame.webp',
      'G:\\person\\h\\av\\video.mp4',
      'G:\\person\\h\\av'
    )
    expect(result).toBe(
      toThumbProtocolUrl('G:\\person\\h\\av\\.VirtualDirectory/.thumbnail/frame.webp')
    )
  })

  it('跨工作区串扰：workspaceDirectoryPath 与文件不归属时，绝不使用错误工作区拼接', () => {
    mockGetState.mockReturnValue({ currentWorkspaceDirectory: null })
    const result = resolveThumbnailUrl(
      '.VirtualDirectory/.thumbnail/frame.webp',
      'G:\\person\\h\\av\\video.mp4',
      'D:\\wrong\\workspace'
    )
    // 错误工作区被拒绝；从 filePath 自身推导工作区 G:\person\h\av
    expect(result).toBe(
      toThumbProtocolUrl('G:\\person\\h\\av\\.VirtualDirectory/.thumbnail/frame.webp')
    )
    expect(result).not.toContain('wrong')
  })

  it('无法推导工作区但文件为图片时，平滑降级经 ff-thumb:// 使用原图', () => {
    // 纯文件名无任何目录分隔符，推导不出工作区，此时降级为原图走协议
    const result = resolveThumbnailUrl('.thumbnail/frame.webp', '10.jpg', null)
    expect(result).toBe(toThumbProtocolUrl('10.jpg'))
  })

  it('非图片且无任何可用缩略图信息时返回空', () => {
    expect(resolveThumbnailUrl(null, 'G:\\av\\doc.pdf', null)).toBe('')
  })

  it('NATIVE_IMAGE_EXTENSIONS 覆盖常见网页原生图片格式', () => {
    expect(NATIVE_IMAGE_EXTENSIONS.has('jpg')).toBe(true)
    expect(NATIVE_IMAGE_EXTENSIONS.has('png')).toBe(true)
    expect(NATIVE_IMAGE_EXTENSIONS.has('webp')).toBe(true)
    expect(NATIVE_IMAGE_EXTENSIONS.has('pdf')).toBe(false)
  })
})
