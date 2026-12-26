import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  TRANSLATION_HYMT3_FILES,
  TRANSLATION_HYMT3_TOTAL_BYTES,
  TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
  TranslationModelSetupService,
  buildTranslationCandidateUrls,
  isTranslationModelInstalledSync,
  resolveInstalledTranslationModelPaths,
  resolveModelsDirFromStoredInstallPath,
  type TranslationModelFileSpec
} from '../translation-model-setup-service'
import { validateModelDownloadUrl } from '../av-enhance-setup-lock'

function sha256Of(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

describe('TranslationModelSetupService (ModelScope + HuggingFace 双源下载)', () => {
  let tmpRoot: string
  let modelsDir: string

  beforeEach(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ff-translation-setup-'))
    modelsDir = path.join(tmpRoot, 'models')
    await fs.promises.mkdir(modelsDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true })
  })

  it('为所有 HY-MT3-1.8B 资产生成合法的 ModelScope 与 HuggingFace 双源 URL', () => {
    expect(TRANSLATION_HYMT3_FILES).toHaveLength(4)
    expect(TRANSLATION_HYMT3_TOTAL_BYTES).toBe(1_358_125_916)

    for (const file of TRANSLATION_HYMT3_FILES) {
      const cnUrls = buildTranslationCandidateUrls(file, 'cn')
      expect(cnUrls).toHaveLength(3)
      expect(cnUrls[0]).toContain('https://modelscope.cn/models/Tencent-Hunyuan/')
      expect(cnUrls[1]).toContain('https://hf-mirror.com/tencent/')
      expect(cnUrls[2]).toContain('https://huggingface.co/tencent/')

      const globalUrls = buildTranslationCandidateUrls(file, 'global')
      expect(globalUrls[0]).toContain('https://huggingface.co/tencent/')
      expect(globalUrls[1]).toContain('https://modelscope.cn/models/Tencent-Hunyuan/')
      expect(globalUrls[2]).toContain('https://hf-mirror.com/tencent/')

      for (const u of [...cnUrls, ...globalUrls]) {
        expect(validateModelDownloadUrl(u)).toBe(true)
      }
    }
  })

  it('首选源失败或校验不匹配时自动回退备用源并原子落盘至 _translation/hy-mt3-1.8b', async () => {
    const payloads: Record<string, Buffer> = {
      'Hy-MT3-1.8B-Q4_K_M.gguf': Buffer.from('mock-gguf-weights-payload'),
      'chat_template.jinja': Buffer.from('{% for m in messages %}{{ m.content }}{% endfor %}'),
      'tokenizer.json': Buffer.from('{"version":"1.0"}'),
      'tokenizer_config.json': Buffer.from('{"bos_token":"<s>"}')
    }

    const testFiles: TranslationModelFileSpec[] = Object.entries(payloads).map(([name, buf]) => ({
      name,
      size: buf.length,
      sha256: sha256Of(buf),
      hfRepo: name.endsWith('.gguf') ? 'tencent/Hy-MT3-1.8B-GGUF' : 'tencent/Hy-MT3-1.8B',
      hfRevision: 'main',
      modelscopeRepo: name.endsWith('.gguf')
        ? 'Tencent-Hunyuan/Hy-MT3-1.8B-GGUF'
        : 'Tencent-Hunyuan/Hy-MT3-1.8B',
      modelscopeRevision: 'master'
    }))

    const requestedUrls: string[] = []
    const progressEvents: number[] = []

    const svc = new TranslationModelSetupService({
      resolveModelsDir: async () => modelsDir,
      resolveAppRegion: () => 'cn',
      files: testFiles,
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 * 1024 * 1024,
        requiredBytes: 1024
      }),
      downloadChunked: async opts => {
        const url = opts.urls[0]
        requestedUrls.push(url)
        const fileName = path.basename(opts.destPath)

        // 模拟主权重文件在 ModelScope 超时，自动切换至 hf-mirror；
        // 模拟 chat_template.jinja 在 ModelScope 返回损坏文件，触发 SHA-256 失败后切到 hf-mirror 成功
        if (fileName === 'Hy-MT3-1.8B-Q4_K_M.gguf' && url.includes('modelscope.cn')) {
          return {
            success: false,
            errorCode: 'NETWORK_TIMEOUT',
            errorMessage: 'simulated modelscope timeout'
          }
        }
        if (fileName === 'chat_template.jinja' && url.includes('modelscope.cn')) {
          await fs.promises.writeFile(opts.destPath, Buffer.from('corrupted-template'))
          return { success: true, downloadedBytes: 18 }
        }

        const data = payloads[fileName]
        await fs.promises.writeFile(opts.destPath, data)
        opts.onProgress?.({ receivedBytes: data.length, totalBytes: data.length, speed: 1024 })
        return { success: true, downloadedBytes: data.length }
      }
    })

    const installed = await svc.install({
      onProgress: p => progressEvents.push(p.percentage)
    })

    expect(installed.relativeModelId).toBe(TRANSLATION_HYMT3_RELATIVE_MODEL_ID)
    expect(installed.modelPath).toBe(
      path.join(modelsDir, '_translation', 'hy-mt3-1.8b', 'Hy-MT3-1.8B-Q4_K_M.gguf')
    )
    expect(isTranslationModelInstalledSync(modelsDir, testFiles)).toBe(true)
    expect(resolveInstalledTranslationModelPaths(modelsDir, testFiles)?.chatTemplatePath).toBe(
      path.join(modelsDir, '_translation', 'hy-mt3-1.8b', 'chat_template.jinja')
    )
    expect(progressEvents[progressEvents.length - 1]).toBe(100)

    // 验证确实经历了 ModelScope -> hf-mirror 回退
    expect(
      requestedUrls.some(u => u.includes('modelscope.cn') && u.endsWith('Hy-MT3-1.8B-Q4_K_M.gguf'))
    ).toBe(true)
    expect(
      requestedUrls.some(u => u.includes('hf-mirror.com') && u.endsWith('Hy-MT3-1.8B-Q4_K_M.gguf'))
    ).toBe(true)
    expect(
      requestedUrls.some(u => u.includes('hf-mirror.com') && u.endsWith('chat_template.jinja'))
    ).toBe(true)

    // 卸载清理后应彻底移除目录
    await svc.uninstall(modelsDir)
    expect(isTranslationModelInstalledSync(modelsDir, testFiles)).toBe(false)
    expect(fs.existsSync(installed.modelDir)).toBe(false)
  })

  it('resolveModelsDirFromStoredInstallPath 可在引擎离线时从已落库 install_path 反推并通过磁盘校验', () => {
    const payloads: Record<string, Buffer> = {
      'Hy-MT3-1.8B-Q4_K_M.gguf': Buffer.from('mock-gguf'),
      'chat_template.jinja': Buffer.from('mock-jinja'),
      'tokenizer.json': Buffer.from('{"a":1}'),
      'tokenizer_config.json': Buffer.from('{"b":2}')
    }
    const testFiles: TranslationModelFileSpec[] = Object.entries(payloads).map(([name, buf]) => ({
      name,
      size: buf.length,
      sha256: sha256Of(buf),
      hfRepo: 'tencent/Hy-MT3-1.8B',
      hfRevision: 'main',
      modelscopeRepo: 'Tencent-Hunyuan/Hy-MT3-1.8B',
      modelscopeRevision: 'master'
    }))

    const modelDir = path.join(modelsDir, '_translation', 'hy-mt3-1.8b')
    fs.mkdirSync(modelDir, { recursive: true })
    for (const [name, buf] of Object.entries(payloads)) {
      fs.writeFileSync(path.join(modelDir, name), buf)
    }

    expect(resolveModelsDirFromStoredInstallPath(modelDir, testFiles)).toBe(modelsDir)
    // 尾部斜杠应被规范化后正常识别
    expect(resolveModelsDirFromStoredInstallPath(`${modelDir}${path.sep}`, testFiles)).toBe(
      modelsDir
    )
    expect(resolveModelsDirFromStoredInstallPath(null, testFiles)).toBeNull()
    expect(resolveModelsDirFromStoredInstallPath('relative/path', testFiles)).toBeNull()
    // 拒绝文件系统根目录 / 驱动器根以及非 _translation/hy-mt3-1.8b 层级路径
    const fsRoot = path.parse(modelsDir).root
    expect(resolveModelsDirFromStoredInstallPath(fsRoot, testFiles)).toBeNull()
    expect(
      resolveModelsDirFromStoredInstallPath(
        path.join(fsRoot, '_translation', 'hy-mt3-1.8b'),
        testFiles
      )
    ).toBeNull()
    expect(
      resolveModelsDirFromStoredInstallPath(path.join(modelsDir, 'other', 'wrong-dir'), testFiles)
    ).toBeNull()

    // 若磁盘文件缺失则不采信过时的 install_path
    fs.unlinkSync(path.join(modelDir, 'chat_template.jinja'))
    expect(resolveModelsDirFromStoredInstallPath(modelDir, testFiles)).toBeNull()
  })

  it('resolveModelsDirDetailed 在注入自定义解析器时返回 authoritative=true 且 getModelsDir 与其保持一致', async () => {
    const svc = new TranslationModelSetupService({
      resolveModelsDir: async () => modelsDir
    })
    const detailed = await svc.resolveModelsDirDetailed()
    expect(detailed).toEqual({
      modelsDir,
      source: 'engine_profile',
      authoritative: true
    })
    expect(await svc.getModelsDir()).toBe(modelsDir)
  })
})
