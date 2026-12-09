import { describe, it, expect } from 'vitest'
import { classifyInputRejected422Reason } from '../analysis-error-classifier'

describe('classifyInputRejected422Reason：422 视觉解码拒绝区分不支持格式与可能损坏', () => {
  it('rmvb / rm / heic 等已知暂不支持的格式，判为 unsupported_format', () => {
    for (const filePath of [
      'D:\\videos\\sample.rmvb',
      'D:\\videos\\OLD_MOVIE.RMVB',
      '/mnt/media/clip.rm',
      'C:\\photos\\IMG_0001.heic'
    ]) {
      expect(
        classifyInputRejected422Reason({
          filePath,
          error: new Error('视频解码失败，未产生活帧 (FFmpeg status=Some(1))')
        })
      ).toBe('unsupported_format')
    }
  })

  it('filePath 为空时可从 fileName 识别暂不支持的扩展名', () => {
    expect(
      classifyInputRejected422Reason({
        filePath: null,
        fileName: 'legacy-clip.rmvb',
        error: new Error('INPUT_REJECTED')
      })
    ).toBe('unsupported_format')
  })

  it('目录名包含点号但文件本身为 mp4 时不会误判目录扩展名', () => {
    expect(
      classifyInputRejected422Reason({
        filePath: 'D:\\backup.rmvb\\normal.mp4',
        error: new Error('视频所有抽取帧图像解码均损坏')
      })
    ).toBe('unsupported_or_corrupt')
  })

  it('常规容器（如 mp4/mkv）但后端报错明确指出解码器或格式不支持时，判为 unsupported_format', () => {
    expect(
      classifyInputRejected422Reason({
        filePath: 'D:\\videos\\clip.mkv',
        error: new Error('Decoder (codec rv40) not found for input stream #0:0')
      })
    ).toBe('unsupported_format')

    expect(
      classifyInputRejected422Reason({
        filePath: 'D:\\videos\\clip.mp4',
        error: new Error('Unsupported pixel format')
      })
    ).toBe('unsupported_format')
  })

  it('其余无法区分是编码不支持还是损坏的 422 场景，判为 unsupported_or_corrupt', () => {
    expect(
      classifyInputRejected422Reason({
        filePath: 'D:\\videos\\broken.mp4',
        error: new Error('视频流未解析到任何有效图像帧')
      })
    ).toBe('unsupported_or_corrupt')
  })
})
