import '@test/mocks/electron-mock'
import { describe, expect, it } from 'vitest'
import {
  PathCosineService,
  isInstallerFile,
  matchesDomainKeywords,
  segmentMatchesDomainKeyword,
  type FileMetaItem
} from '@firefly/core-engine'
import {
  MEDIA_DOMAIN_EXCLUDED_CONTAINER_CODES,
  MEDIA_KEYWORD_CORE_WHITELIST,
  MEDIA_KEYWORD_GLOBAL_BLACKLIST,
  classifyMediaKeywordScriptBucket,
  normalizeSemanticMatchText
} from '@firefly/i18n-content/media-keyword-filters'
import { filterMediaDomainKeywordEntries } from '../organize-vector-match-orchestrator'

const DOMAIN_KEYWORDS = {
  document: ['文档', '报表', '总结', 'document', 'report', 'doc', 'pdf'],
  image: ['截图', '图片', '参考图片', 'image', 'screenshot', 'picture'],
  video: ['视频', '影音', 'video', 'media'],
  audio: ['音频', '音乐', 'audio', 'music'],
  archive: ['压缩包', '压缩文件', 'archive', 'zip'],
  code: ['代码', '开发', 'code', 'dev', 'c++', '.net', 'c#']
}

function makeFileMeta(rawName: string, extension: string, fileGroup?: string): FileMetaItem {
  return {
    rawName,
    extension,
    fileGroup,
    tags: [],
    ancestorTagNames: [],
    tagCodes: [],
    codePaths: []
  }
}

describe('波次 1 / W1.1 (T01): 跨介质泛词过滤与按脚本隔离 Unicode 词元边界', () => {
  it('双侧归一：先 toLowerCase() 再 NFC 归一', () => {
    expect(normalizeSemanticMatchText('  Cafe\u0301  ')).toBe('café')
    expect(normalizeSemanticMatchText('WECHAT')).toBe('wechat')
    expect(normalizeSemanticMatchText('\u212A')).toBe('k')
  })

  it('显式剔除泛容器根受控概念码 omw.06470073.n / omw.00154433.n / omw.06508816.n', () => {
    expect(MEDIA_DOMAIN_EXCLUDED_CONTAINER_CODES.has('omw.06470073.n')).toBe(true)
    expect(MEDIA_DOMAIN_EXCLUDED_CONTAINER_CODES.has('omw.00154433.n')).toBe(true)
    expect(MEDIA_DOMAIN_EXCLUDED_CONTAINER_CODES.has('omw.06508816.n')).toBe(true)

    const filtered = filterMediaDomainKeywordEntries([
      { media: 'document', tagCode: 'omw.06470073.n', lemma: '容器甲', language: 'zh-CN' },
      { media: 'archive', tagCode: 'omw.00154433.n', lemma: '容器乙', language: 'zh-CN' },
      { media: 'image', tagCode: 'omw.06508816.n', lemma: 'container_c', language: 'en-US' },
      { media: 'document', tagCode: 'omw.99999999.n', lemma: '合同', language: 'zh-CN' }
    ])
    expect(filtered.document).not.toContain('容器甲')
    expect(filtered.archive).not.toContain('容器乙')
    expect(filtered.image).not.toContain('container_c')
    expect(filtered.document).toContain('合同')
  })

  it('黑名单过滤 "文件" / "file" 且核心介质词白名单防误删', () => {
    expect(MEDIA_KEYWORD_GLOBAL_BLACKLIST.has('文件')).toBe(true)
    expect(MEDIA_KEYWORD_GLOBAL_BLACKLIST.has('file')).toBe(true)
    expect(MEDIA_KEYWORD_CORE_WHITELIST.has('文档')).toBe(true)
    expect(MEDIA_KEYWORD_CORE_WHITELIST.has('music')).toBe(true)

    const filtered = filterMediaDomainKeywordEntries([
      { media: 'document', tagCode: 'omw.10000001.n', lemma: '文件', language: 'zh-CN' },
      { media: 'archive', tagCode: 'omw.10000002.n', lemma: 'File', language: 'en-US' },
      // 白名单核心介质词即使跨 >= 2 个介质域共现也保留
      { media: 'document', tagCode: 'omw.10000003.n', lemma: '文档', language: 'zh-CN' },
      { media: 'archive', tagCode: 'omw.10000004.n', lemma: '文档', language: 'zh-CN' }
    ])
    expect(filtered.document).not.toContain('文件')
    expect(filtered.archive).not.toContain('file')
    expect(filtered.document).toContain('文档')
  })

  it('分桶阶梯：language 优先 -> 缺失按 Unicode 脚本系回退 -> 不可用退化全局桶阈值 >= 3', () => {
    // 1. 同语种桶命中 >= 2 介质域剔除；不同语种桶互不误杀
    const langBucketed = filterMediaDomainKeywordEntries([
      { media: 'image', tagCode: 'omw.1', lemma: 'genericx', language: 'en-US' },
      { media: 'video', tagCode: 'omw.2', lemma: 'genericx', language: 'en-US' },
      { media: 'audio', tagCode: 'omw.3', lemma: 'isolatedy', language: 'en-US' },
      { media: 'code', tagCode: 'omw.4', lemma: 'isolatedy', language: 'fr-FR' }
    ])
    expect(langBucketed.image).not.toContain('genericx')
    expect(langBucketed.video).not.toContain('genericx')
    expect(langBucketed.audio).toContain('isolatedy')
    expect(langBucketed.code).toContain('isolatedy')

    // 2. 无 language 时回退 Unicode 脚本桶，同脚本桶 >= 2 介质域剔除
    expect(classifyMediaKeywordScriptBucket('通用词')).toBe('Han')
    expect(classifyMediaKeywordScriptBucket('музыка')).toBe('Cyrillic')
    expect(classifyMediaKeywordScriptBucket('12345')).toBe('Unknown')

    const scriptBucketed = filterMediaDomainKeywordEntries([
      { media: 'image', tagCode: 'omw.5', lemma: '通用词', language: null },
      { media: 'document', tagCode: 'omw.6', lemma: '通用词', language: null }
    ])
    expect(scriptBucketed.image).not.toContain('通用词')
    expect(scriptBucketed.document).not.toContain('通用词')

    // 3. 无 language 且脚本不可判定 -> 全局桶阈值 >= 3（2 域保留，3 域剔除）
    const globalTwo = filterMediaDomainKeywordEntries([
      { media: 'image', tagCode: 'omw.7', lemma: '##12', language: null },
      { media: 'video', tagCode: 'omw.8', lemma: '##12', language: null }
    ])
    expect(globalTwo.image).toContain('##12')
    expect(globalTwo.video).toContain('##12')

    const globalThree = filterMediaDomainKeywordEntries([
      { media: 'image', tagCode: 'omw.7', lemma: '##12', language: null },
      { media: 'video', tagCode: 'omw.8', lemma: '##12', language: null },
      { media: 'audio', tagCode: 'omw.9', lemma: '##12', language: null }
    ])
    expect(globalThree.image).not.toContain('##12')
    expect(globalThree.video).not.toContain('##12')
    expect(globalThree.audio).not.toContain('##12')
  })

  it('拉丁脚本词元边界："音乐music" / "微信WeChat" / "c++" / ".net" / "c#" 命中，"doc" 不误中 "docker"', () => {
    expect(segmentMatchesDomainKeyword('音乐music', 'music')).toBe(true)
    expect(segmentMatchesDomainKeyword('微信WeChat', 'wechat')).toBe(true)
    expect(segmentMatchesDomainKeyword('learning c++', 'c++')).toBe(true)
    expect(segmentMatchesDomainKeyword('asp .net core', '.net')).toBe(true)
    expect(segmentMatchesDomainKeyword('c# tutorial', 'c#')).toBe(true)

    expect(segmentMatchesDomainKeyword('docker', 'doc')).toBe(false)
    expect(segmentMatchesDomainKeyword('docker-compose', 'doc')).toBe(false)
    expect(segmentMatchesDomainKeyword('project doc', 'doc')).toBe(true)
  })

  it('严禁反向子串 kw.includes(seg)："办公" 不反向击穿 "办公文件"', () => {
    expect(segmentMatchesDomainKeyword('办公', '办公文件')).toBe(false)
    expect(matchesDomainKeywords(['办公'], ['办公文件'])).toBe(false)
    expect(segmentMatchesDomainKeyword('办公文件', '办公')).toBe(true)
  })

  it('西里尔 / 阿拉伯脚本带组合附加符 \\p{M} 边界隔离正确', () => {
    expect(segmentMatchesDomainKeyword('моя музыка', 'музыка')).toBe(true)
    expect(segmentMatchesDomainKeyword('музыкальный', 'музыка')).toBe(false)
    // 西里尔带组合重音符 U+0301 不应被误切断为词边界
    expect(segmentMatchesDomainKeyword('музыка\u0301', 'музыка')).toBe(false)
    expect(segmentMatchesDomainKeyword('ملفات صوت', 'صوت')).toBe(true)
    expect(segmentMatchesDomainKeyword('صوتيات', 'صوت')).toBe(false)
    // 阿拉伯带元音附加符 U+064E (fatha, \p{M}) 不应被误切断为词边界
    expect(segmentMatchesDomainKeyword('صوت\u064E', 'صوت')).toBe(false)
  })

  it('CJK / 泰文无空格脚本：>= 2 码点子串命中；单字默认不命中且受控白名单可命中', () => {
    expect(segmentMatchesDomainKeyword('我的工作文档', '文档')).toBe(true)
    expect(segmentMatchesDomainKeyword('ไฟล์เอกสารงาน', 'เอกสาร')).toBe(true)
    // 默认单字（如 "档" / "文"）不命中
    expect(segmentMatchesDomainKeyword('我的工作文档', '档')).toBe(false)
    expect(segmentMatchesDomainKeyword('中文资料', '文')).toBe(false)
    // 受控单字白名单（如 "图" / "音"）允许命中
    expect(segmentMatchesDomainKeyword('产品截图', '图')).toBe(true)
    expect(segmentMatchesDomainKeyword('录音备份', '音')).toBe(true)
  })
})

describe('波次 1 / W1.2 (T02): 压缩包叶子排他门禁前移与安装包/未知域放行', () => {
  const cosineService = PathCosineService.getInstance()

  it('AC-1 核心：4 份 PDF/DOCX/DOC/TXT/PPTX 命中 04-安装包与压缩包/压缩文件 严格返回 score=0, isExcluded=true', () => {
    const targetPath = '04-安装包与压缩包/压缩文件'
    const docFiles = [
      makeFileMeta('annual-report.pdf', '.pdf', 'document'),
      makeFileMeta('project-plan.docx', '.docx', 'document'),
      makeFileMeta('legacy-spec.doc', '.doc', 'document'),
      makeFileMeta('notes.txt', '.txt', 'text'),
      makeFileMeta('deck.pptx', '.pptx', 'document')
    ]
    for (const file of docFiles) {
      const res = cosineService.computeTypeScore(targetPath, file, DOMAIN_KEYWORDS)
      expect(res.isExcluded, `${file.rawName} 应被压缩文件叶子硬排他`).toBe(true)
      expect(res.score).toBe(0)
    }
  })

  it('同域压缩包 (.zip / .rar / .7z) 命中 压缩文件 叶子正常放行并返回 score=1.0', () => {
    const targetPath = '04-安装包与压缩包/压缩文件'
    const archiveFiles = [
      makeFileMeta('backup.zip', '.zip', 'archive'),
      makeFileMeta('assets.rar', '.rar', 'archive'),
      makeFileMeta('source.7z', '.7z', 'archive')
    ]
    for (const file of archiveFiles) {
      const res = cosineService.computeTypeScore(targetPath, file, DOMAIN_KEYWORDS)
      expect(res.isExcluded, `${file.rawName} 应正常放行`).toBe(false)
      expect(res.score).toBe(1.0)
    }
  })

  it('明确放行安装包扩展名 (.exe / .msi / .dmg / .pkg / .appimage / .deb / .rpm)', () => {
    const installerFiles = [
      makeFileMeta('setup.exe', '.exe', 'executable'),
      makeFileMeta('installer.msi', '.msi', 'executable'),
      makeFileMeta('app.dmg', '.dmg', 'archive'),
      makeFileMeta('bundle.pkg', '.pkg', 'executable'),
      makeFileMeta('tool.AppImage', '.appimage', 'executable'),
      makeFileMeta('pkg.deb', '.deb', 'executable'),
      makeFileMeta('pkg.rpm', '.rpm', 'executable')
    ]
    for (const file of installerFiles) {
      expect(isInstallerFile(file), `${file.rawName} 应被识别为安装包`).toBe(true)
      const installerLeaf = cosineService.computeTypeScore(
        '04-安装包与压缩包/软件安装包',
        file,
        DOMAIN_KEYWORDS
      )
      expect(installerLeaf.isExcluded, `${file.rawName} 进入软件安装包不应被硬排他`).toBe(false)

      const archiveLeaf = cosineService.computeTypeScore(
        '04-安装包与压缩包/压缩文件',
        file,
        DOMAIN_KEYWORDS
      )
      expect(archiveLeaf.isExcluded, `${file.rawName} 命中安装包白名单不应触发硬排他`).toBe(false)
    }
  })

  it('未知 fileDomain 不触发压缩包叶子硬排他', () => {
    const unknownFile = makeFileMeta('mystery.xyz', '.xyz', 'unknown')
    const res = cosineService.computeTypeScore(
      '04-安装包与压缩包/压缩文件',
      unknownFile,
      DOMAIN_KEYWORDS
    )
    expect(res.isExcluded).toBe(false)
  })

  it('复合介质叶子 (>= 2 个非泛词介质域，如 "文档与压缩包") 豁免排他并正常参与亲和打分', () => {
    const pdfFile = makeFileMeta('manual.pdf', '.pdf', 'document')
    const res = cosineService.computeTypeScore(
      '04-安装包与压缩包/文档与压缩包',
      pdfFile,
      DOMAIN_KEYWORDS
    )
    expect(res.isExcluded).toBe(false)
    expect(res.score).toBe(1.0)
  })
})
