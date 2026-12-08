/**
 * 文件命名 DSL 引擎 — 基类（模板渲染、分隔符折叠与 Token 分类解析）
 */

import * as fs from 'fs'
import * as path from 'path'
import {
  isExtensionTriggerTagName,
  isControlledConcept,
  concept,
  getCanonicalConceptName,
  getFileCategory,
  CONTROLLED_SUBDIMENSION_PARENTS_GENERATED
} from '@firefly/shared'
import { t } from '@app/languages'
import { type FileRenameContext, PRESET_NAMING_TEMPLATES } from './presets-and-cache'

export class NamingDSLEngineBase {
  /**
   * 格式化文件大小
   */
  protected static formatFileSize(bytes?: number): string {
    if (!bytes || bytes <= 0) return ''
    if (bytes >= 1024 * 1024 * 1024) {
      return `${parseFloat((bytes / (1024 * 1024 * 1024)).toFixed(1))}GB`
    }
    if (bytes >= 1024 * 1024) {
      return `${parseFloat((bytes / (1024 * 1024)).toFixed(1))}MB`
    }
    if (bytes >= 1024) {
      return `${Math.round(bytes / 1024)}KB`
    }
    return `${bytes}B`
  }

  /**
   * 格式化日期
   */
  protected static formatDate(dateInput: string | Date | undefined, formatPattern: string): string {
    if (!dateInput) return ''
    const d = new Date(dateInput)
    if (isNaN(d.getTime())) return ''

    const YYYY = String(d.getFullYear())
    const MM = String(d.getMonth() + 1).padStart(2, '0')
    const DD = String(d.getDate()).padStart(2, '0')
    const HH = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const ss = String(d.getSeconds()).padStart(2, '0')

    let res = formatPattern || 'YYYY-MM-DD'
    res = res.replace(/YYYY/g, YYYY)
    res = res.replace(/MM/g, MM)
    res = res.replace(/DD/g, DD)
    res = res.replace(/HH/g, HH)
    res = res.replace(/mm/g, mm)
    res = res.replace(/ss/g, ss)
    return res
  }

  /**
   * 优雅折叠相邻重复分隔符与首尾冗余符号
   */
  public static collapseSeparators(name: string): string {
    if (!name) return ''
    let cleaned = name
    // 1. 清理空括号及无评分的空 [Q] 或 [q] 或 (Q) 标识
    cleaned = cleaned.replace(/\[\s*Q?\s*\]/gi, '')
    cleaned = cleaned.replace(/\(\s*Q?\s*\)/gi, '')
    cleaned = cleaned.replace(/\[\s*\]/g, '')
    cleaned = cleaned.replace(/\(\s*\)/g, '')
    cleaned = cleaned.replace(/\{\s*\}/g, '')
    cleaned = cleaned.replace(/<\s*>/g, '')
    // 2. 清理文件名非法字符 (Windows / Unix) 并替换为空格
    cleaned = cleaned.replace(/[\\/:*?"|]/g, ' ')
    // 3. 折叠多个连续下划线、减号或连续空格（保留单个标准空格与合法「 - 」连接符）
    cleaned = cleaned.replace(/_+/g, '_')
    cleaned = cleaned.replace(/-{2,}/g, '-')
    cleaned = cleaned.replace(/\s{2,}/g, ' ')
    // 4. 清理下划线与多余空格混杂（如 "_ " 或 " _" 折叠为 "_"）
    cleaned = cleaned.replace(/_\s+/g, '_').replace(/\s+_/g, '_')
    // 5. 去除首尾的多余下划线、减号与空格
    cleaned = cleaned.replace(/^[\s_\-]+|[\s_\-]+$/g, '')
    return cleaned.trim()
  }

  /**
   * 基于 DSL 模板与单个文件上下文渲染生成新文件名（不含扩展名）
   */
  public static renderTemplate(
    template: string,
    context: FileRenameContext,
    seqIndex: number = 1,
    fallbackToOrig: boolean = true
  ): string {
    if (!template || !template.trim()) {
      return fallbackToOrig ? context.smartName || context.name : ''
    }

    const origExt = context.extension || path.extname(context.path).replace(/^\./, '')
    const baseOrigName = context.name
      ? context.name.replace(new RegExp(`\\.${origExt}$`, 'i'), '')
      : ''

    let metaObj: Record<string, any> = {}
    if (context.metadata) {
      if (typeof context.metadata === 'string') {
        try {
          metaObj = JSON.parse(context.metadata)
        } catch {
          metaObj = {}
        }
      } else if (typeof context.metadata === 'object') {
        metaObj = { ...context.metadata }
      }
    }

    let rawSmartName =
      context.rawSmartName ||
      (context as any).raw_smart_name ||
      context.smartName ||
      (context as any).smart_name ||
      ''
    if (rawSmartName) {
      if (origExt) {
        rawSmartName = rawSmartName.replace(new RegExp(`\\.${origExt}$`, 'i'), '')
      }
      rawSmartName = rawSmartName.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
    }
    const baseSmartName = rawSmartName || baseOrigName

    let rendered = template

    const rawDimTagsMap: Record<string, string[]> = {}
    // #624：直接信任前置已入库的 file_tag_relations，不再做文件类型二次校验
    const registerDimensionValue = (rawKey: string, val: any) => {
      if (!rawKey || val === undefined || val === null) return
      const cleanKey = String(rawKey).trim()
      if (!cleanKey) return

      let candidateTags: string[] = []
      if (Array.isArray(val)) {
        candidateTags = val.map(s => String(s || '').trim()).filter(Boolean)
      } else {
        candidateTags = String(val)
          .split(/[,，、/|]/)
          .map(s => s.trim())
          .filter(Boolean)
      }

      if (candidateTags.length === 0) return

      const addKey = (k: string) => {
        if (!k) return
        if (!rawDimTagsMap[k]) rawDimTagsMap[k] = []
        rawDimTagsMap[k].push(...candidateTags)
      }

      // 注册原始键
      addKey(cleanKey)
      addKey(cleanKey.toLowerCase())

      // 若原始键是受控概念（或权威 code），双向扩展规范名与 code，严禁使用 t()
      if (
        cleanKey.startsWith('builtin.') ||
        cleanKey.startsWith('omw.') ||
        cleanKey.startsWith('hownet.')
      ) {
        const canonical = getCanonicalConceptName(cleanKey)
        if (canonical) {
          addKey(canonical)
          addKey(canonical.toLowerCase())
        }
      } else if (isControlledConcept(cleanKey)) {
        const code = concept(cleanKey as any)
        if (code) {
          addKey(code)
          addKey(code.toLowerCase())
          const canonical = getCanonicalConceptName(code)
          if (canonical) {
            addKey(canonical)
            addKey(canonical.toLowerCase())
          }
        }
      }
    }

    if (
      context.dimensionTags &&
      typeof context.dimensionTags === 'object' &&
      !Array.isArray(context.dimensionTags)
    ) {
      for (const [dim, val] of Object.entries(context.dimensionTags)) {
        registerDimensionValue(dim, val)
      }
    } else if (Array.isArray(context.dimensionTags)) {
      for (const item of context.dimensionTags) {
        if (item && typeof item === 'object') {
          const val = item.tagName || item.tag || item.value || item.tagValue
          const dims = [item.dimensionName, item.dimension, item.dimensionCode].filter(Boolean)

          for (const d of dims) {
            registerDimensionValue(d, val)
          }
        }
      }
    }

    if (Array.isArray(context.tags)) {
      for (const tItem of context.tags) {
        if (tItem && typeof tItem === 'object') {
          const tagVal =
            tItem.tagValue || (tItem as any).value || (tItem as any).tag || (tItem as any).tagName
          const dims = [
            tItem.dimensionName,
            (tItem as any).dimension,
            (tItem as any).dimensionCode
          ].filter(Boolean)

          for (const d of dims) {
            registerDimensionValue(d, tagVal)
          }
        } else if (typeof tItem === 'string' && tItem.trim()) {
          registerDimensionValue('内容标签', tItem)
          registerDimensionValue('builtin.content_tags', tItem)
        }
      }
    }

    if ((context as any).dimensions && typeof (context as any).dimensions === 'object') {
      for (const [dim, val] of Object.entries((context as any).dimensions)) {
        registerDimensionValue(dim, val)
      }
    }

    // 过滤掉所有扩展名触发标签（如 "图片扩展名", "视频扩展名", ".png" 等），并提取最后一个有效业务标签
    const dimTagsMap: Record<string, string> = {}
    for (const [dim, allTags] of Object.entries(rawDimTagsMap)) {
      const validTags = allTags.filter(tag => !isExtensionTriggerTagName(tag))
      if (validTags.length > 0) {
        const lastTag = validTags[validTags.length - 1]
        dimTagsMap[dim] = lastTag
        dimTagsMap[dim.toLowerCase()] = lastTag
      }
    }

    // ── 媒体领域门禁（AGENTS 全媒体领域排他门控铁律：媒体领域隔离）─────────────
    // 媒体细分维度（图片/视频/音频/压缩包/程序/数据库/磁盘映像/电子书/文本/文档/
    // 源代码/字体/系统文件细分）只属于各自的媒体领域：非该领域的文件携带该细分的标签
    // 即脏数据（如 .jpg 被误打「视频细分=影视」），渲染层必须隔离，绝不渲染。
    // 门禁按 code 级判定（细分维度名经受控概念解析到 code，再用其父领域名判所属媒体
    // 领域，与文件实际扩展名分类的领域比对），不依赖多语言维度名字符串。
    // 非媒体细分维度（题材/文件用途/学科领域/内容标签/语言等跨领域维度）不受门禁影响。
    const fileDomainClass =
      context.path || context.name ? getFileCategory(context.path || context.name) : undefined
    const subtypeSlotDomainClass = (dimKey: string): string | undefined => {
      let code: string | undefined
      if (
        dimKey.startsWith('builtin.') ||
        dimKey.startsWith('omw.') ||
        dimKey.startsWith('hownet.')
      ) {
        code = dimKey
      } else if (isControlledConcept(dimKey)) {
        code = concept(dimKey as any)
      }
      if (!code) return undefined
      const parent = (
        CONTROLLED_SUBDIMENSION_PARENTS_GENERATED as Record<string, { parentName?: string }>
      )[code]
      const parentName = parent?.parentName
      if (!parentName) return undefined
      switch (parentName) {
        case '图片':
          return 'image'
        case '视频':
          return 'video'
        case '音频':
          return 'audio'
        case '文档':
          return 'document'
        case '文本':
          return 'text'
        case '字体':
          return 'font'
        case '程序':
          return 'code'
        case '压缩包':
          return 'archive'
        case '磁盘映像':
          return 'diskimage'
        case '系统文件':
          return 'filesystem'
        case '数据库':
          return 'database'
        default:
          return undefined
      }
    }
    const mediaSlotBlocked = (dimKey: string): boolean => {
      const slotDomain = subtypeSlotDomainClass(dimKey)
      if (!slotDomain || !fileDomainClass) return false
      // 压缩包/磁盘映像/系统文件/数据库在 FILECATEGORY 归并后可能落到 ARCHIVE/EXECUTABLE/
      // APPLICATION 等，宽松处理这些跨分类的细分：仅对严格一对一的视觉/音视频/文档/文本
      // 领域做硬隔离（正是铁律要求杜绝的视觉介质标签外溢，如 .jpg 渲染 [影视]）
      const strictPairs: Record<string, string> = {
        image: 'image',
        video: 'video',
        audio: 'audio',
        document: 'office',
        text: 'text',
        font: 'font'
      }
      const expectCat = strictPairs[slotDomain]
      if (!expectCat) return false
      return fileDomainClass !== expectCat
    }

    let modDate =
      metaObj.modify_date ||
      metaObj.modified_at ||
      context.modifiedAt ||
      (context as any).modified_at ||
      (context as any).mtime ||
      (context as any).updated_at ||
      (context as any).updatedAt
    let creDate =
      metaObj.date_taken ||
      metaObj.shooting_time ||
      metaObj.create_date ||
      metaObj.creation_time ||
      metaObj.created_at ||
      context.createdAt ||
      (context as any).created_at ||
      (context as any).birthtime ||
      (context as any).ctime

    let fileSize =
      context.size !== undefined && context.size !== null
        ? context.size
        : (context as any).file_size !== undefined
          ? (context as any).file_size
          : (context as any).fileSize

    if (context.path) {
      try {
        if (fs.existsSync(context.path)) {
          const stat = fs.statSync(context.path)
          if (!modDate) modDate = stat.mtime
          if (!creDate) creDate = stat.birthtime || stat.ctime
          if (fileSize === undefined || fileSize === null || fileSize <= 0) {
            fileSize = stat.size
          }
        }
      } catch {
        // ignore fs errors
      }
    }

    // 1. {SMART_NAME}
    rendered = rendered.replace(/\{SMART_NAME\}/g, baseSmartName || '')

    // 2. {ORIG_NAME}
    rendered = rendered.replace(/\{ORIG_NAME\}/g, baseOrigName || '')

    // 3. {EXT}
    rendered = rendered.replace(/\{EXT\}/g, origExt || '')

    // 4. {SIZE}
    rendered = rendered.replace(/\{SIZE\}/g, NamingDSLEngineBase.formatFileSize(fileSize))

    // 5. {MOD:...} & {CRE:...}
    rendered = rendered.replace(/\{MOD:([^}]+)\}/g, (_, pattern) =>
      NamingDSLEngineBase.formatDate(modDate, pattern)
    )
    rendered = rendered.replace(/\{CRE:([^}]+)\}/g, (_, pattern) =>
      NamingDSLEngineBase.formatDate(creDate, pattern)
    )

    // 6. {TAG:维度名或tag_code}
    // #624：直接信任前置已入库的 file_tag_relations，不再做文件类型二次校验
    // 支持标准化 tag_code（如 dimension.media_type.image、image.screenshot）与本地化维度名双通道绑定
    rendered = rendered.replace(/\{TAG:([^}]+)\}/g, (_, dimName) => {
      const dimKey = String(dimName).trim()
      if (!dimKey) return ''

      // 媒体领域门禁：媒体细分维度只渲染于文件自身所属媒体领域，脏数据绝不渲染
      if (mediaSlotBlocked(dimKey)) return ''

      // 1) 直接精确匹配
      if (dimTagsMap[dimKey]) {
        return dimTagsMap[dimKey]
      }
      if (dimKey === '语言' || dimKey === 'Language' || dimKey === 'builtin.language') {
        const subLang =
          dimTagsMap['语言细分'] ||
          dimTagsMap['builtin.language_segmentation'] ||
          dimTagsMap['builtin.language_subdivision'] ||
          dimTagsMap[concept('语言细分')]
        if (subLang) return subLang
      }
      const lowerKey = dimKey.toLowerCase()
      if (dimTagsMap[lowerKey]) {
        return dimTagsMap[lowerKey]
      }

      // 2) 受控概念解析归一（中文名 -> code，或 code -> canonicalName）
      let code: string | undefined
      if (
        dimKey.startsWith('builtin.') ||
        dimKey.startsWith('omw.') ||
        dimKey.startsWith('hownet.')
      ) {
        code = dimKey
      } else if (isControlledConcept(dimKey)) {
        code = concept(dimKey as any)
      }

      if (code) {
        if (dimTagsMap[code]) return dimTagsMap[code]
        if (dimTagsMap[code.toLowerCase()]) return dimTagsMap[code.toLowerCase()]
        const canonical = getCanonicalConceptName(code)
        if (canonical) {
          if (dimTagsMap[canonical]) return dimTagsMap[canonical]
          if (dimTagsMap[canonical.toLowerCase()]) return dimTagsMap[canonical.toLowerCase()]
        }
      }

      // 3) 遍历不区分大小写兜底
      for (const [k, v] of Object.entries(dimTagsMap)) {
        if (k.toLowerCase() === lowerKey) {
          return v
        }
      }
      return ''
    })

    // 7. {META:属性名}（多模态属性多语言与智能别名映射）
    rendered = rendered.replace(/\{META:([^}]+)\}/g, (_, metaKey) => {
      const rawKey = String(metaKey).trim()
      const key = rawKey.toLowerCase()

      const SLOT_RESOLUTION = '分辨率'
      const SLOT_DURATION = '时长'
      const SLOT_PAGES = '页数'
      const SLOT_CODEC = '编码'
      const SLOT_CODEC_FORMAT = '编码格式'

      const localizedRes = t('分辨率').toLowerCase()
      const localizedDur = t('时长').toLowerCase()
      const localizedPages = t('页数').toLowerCase()
      const localizedCodec = t('编码').toLowerCase()
      const localizedCodecFormat = t('编码格式').toLowerCase()

      // 1. 分辨率 (Resolution)
      if (
        key === SLOT_RESOLUTION ||
        key === 'resolution' ||
        key === 'res' ||
        key === 'imagesize' ||
        key === 'image_size' ||
        key === localizedRes
      ) {
        let w =
          metaObj.ImageWidth ??
          metaObj.imageWidth ??
          metaObj.image_width ??
          metaObj.SourceImageWidth ??
          metaObj.ExifImageWidth ??
          metaObj.VideoWidth ??
          metaObj.videoWidth ??
          metaObj.video_width ??
          metaObj.width ??
          metaObj.Width ??
          metaObj[t('宽度')] ??
          metaObj['宽度']

        let h =
          metaObj.ImageHeight ??
          metaObj.imageHeight ??
          metaObj.image_height ??
          metaObj.SourceImageHeight ??
          metaObj.ExifImageHeight ??
          metaObj.VideoHeight ??
          metaObj.videoHeight ??
          metaObj.video_height ??
          metaObj.height ??
          metaObj.Height ??
          metaObj[t('高度')] ??
          metaObj['高度']

        if (!w || !h) {
          for (const [k, v] of Object.entries(metaObj)) {
            const lk = k.toLowerCase()
            if (
              !w &&
              (lk === 'imagewidth' ||
                lk === 'width' ||
                lk === 'videowidth' ||
                lk === 'sourceimagewidth')
            ) {
              w = v
            }
            if (
              !h &&
              (lk === 'imageheight' ||
                lk === 'height' ||
                lk === 'videoheight' ||
                lk === 'sourceimageheight')
            ) {
              h = v
            }
          }
        }

        if (w && h) {
          const wNum = typeof w === 'object' ? (w.value ?? w.rawValue ?? '') : w
          const hNum = typeof h === 'object' ? (h.value ?? h.rawValue ?? '') : h
          if (wNum && hNum) return `${wNum}x${hNum}`
        }

        const resStr =
          metaObj.ImageSize ??
          metaObj.imageSize ??
          metaObj.image_size ??
          metaObj.Resolution ??
          metaObj.resolution ??
          metaObj[t('分辨率')] ??
          metaObj['分辨率']

        if (resStr) {
          const val = typeof resStr === 'object' ? (resStr.value ?? resStr.rawValue ?? '') : resStr
          if (val) return String(val).trim()
        }
      }

      // 2. 时长 (Duration)
      if (
        key === SLOT_DURATION ||
        key === 'duration' ||
        key === 'dur' ||
        key === 'trackduration' ||
        key === 'mediaduration' ||
        key === 'playtime' ||
        key === localizedDur
      ) {
        let rawDur =
          metaObj.Duration ??
          metaObj.duration ??
          metaObj.durationText ??
          metaObj.duration_seconds ??
          metaObj.durationSeconds ??
          metaObj.duration_ms ??
          metaObj.durationMs ??
          metaObj.Duration_ms ??
          metaObj.DurationMs ??
          metaObj.TrackDuration ??
          metaObj.track_duration ??
          metaObj.MediaDuration ??
          metaObj.media_duration ??
          metaObj.PlayTime ??
          metaObj.play_time ??
          metaObj.AudioDuration ??
          metaObj.VideoDuration ??
          metaObj.Length ??
          metaObj.length ??
          metaObj[t('时长')] ??
          metaObj['时长']

        // 容错：不区分大小写与嵌套对象提取
        if (rawDur === undefined || rawDur === null) {
          for (const [k, v] of Object.entries(metaObj)) {
            const lk = k.toLowerCase()
            if (
              lk === 'duration' ||
              lk === 'trackduration' ||
              lk === 'mediaduration' ||
              lk === 'playtime' ||
              lk === 'duration_ms' ||
              lk === 'durationms' ||
              lk === SLOT_DURATION ||
              lk === localizedDur
            ) {
              rawDur = v
              break
            }
          }
        }

        if (rawDur !== undefined && rawDur !== null) {
          if (typeof rawDur === 'object') {
            rawDur = rawDur.seconds ?? rawDur.rawValue ?? rawDur.value ?? rawDur.duration ?? ''
          }

          let totalSeconds = 0

          if (typeof rawDur === 'number') {
            totalSeconds = rawDur > 100000 ? Math.round(rawDur / 1000) : Math.round(rawDur)
          } else {
            const durStr = String(rawDur).trim()
            const secMatch = durStr.match(/^([\d.]+)\s*s(?:ec(?:onds?)?)?$/i)
            if (secMatch) {
              totalSeconds = Math.round(parseFloat(secMatch[1]))
            } else if (durStr.includes(':')) {
              const parts = durStr.split(':').map(p => parseFloat(p.trim()) || 0)
              if (parts.length === 3) {
                totalSeconds = Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2])
              } else if (parts.length === 2) {
                totalSeconds = Math.round(parts[0] * 60 + parts[1])
              }
            } else if (/^\d+(\.\d+)?$/.test(durStr)) {
              const num = parseFloat(durStr)
              totalSeconds = num > 100000 ? Math.round(num / 1000) : Math.round(num)
            }
          }

          if (totalSeconds > 0) {
            const h = Math.floor(totalSeconds / 3600)
            const m = Math.floor((totalSeconds % 3600) / 60)
            const s = totalSeconds % 60
            const mm = String(m).padStart(2, '0')
            const ss = String(s).padStart(2, '0')
            if (h > 0) {
              const hh = String(h).padStart(2, '0')
              return t('{hh}时{mm}分{ss}秒', { hh, mm, ss })
            }
            return t('{mm}分{ss}秒', { mm, ss })
          } else if (typeof rawDur === 'string' && rawDur.trim()) {
            return rawDur.trim().replace(/[\\/:*?"<>|]/g, '')
          }
        }
      }

      // 3. 页数 (Pages / Page Count)
      if (
        key === SLOT_PAGES ||
        key === 'pages' ||
        key === 'page_count' ||
        key === 'pagecount' ||
        key === 'page' ||
        key === localizedPages
      ) {
        let pagesVal =
          metaObj.PageCount ??
          metaObj.pageCount ??
          metaObj.Pages ??
          metaObj.pages ??
          metaObj.page_count ??
          metaObj.pages_count ??
          metaObj.NumberOfPages ??
          metaObj.number_of_pages ??
          metaObj.SlideCount ??
          metaObj.slide_count ??
          metaObj.SheetCount ??
          metaObj.sheet_count ??
          metaObj[t('页数')] ??
          metaObj['页数']

        if (pagesVal === undefined || pagesVal === null) {
          for (const [k, v] of Object.entries(metaObj)) {
            const lk = k.toLowerCase()
            if (
              lk === 'pagecount' ||
              lk === 'pages' ||
              lk === 'page_count' ||
              lk === 'numberofpages' ||
              lk === 'slidecount' ||
              lk === 'sheetcount' ||
              lk === SLOT_PAGES ||
              lk === localizedPages
            ) {
              pagesVal = v
              break
            }
          }
        }

        if (pagesVal !== undefined && pagesVal !== null) {
          if (typeof pagesVal === 'object') {
            pagesVal = pagesVal.value ?? pagesVal.rawValue ?? pagesVal.count ?? ''
          }
          const num = typeof pagesVal === 'number' ? pagesVal : parseInt(String(pagesVal), 10)
          if (!isNaN(num) && num > 0) {
            return `${num}P`
          } else if (String(pagesVal).trim()) {
            return `${String(pagesVal).trim()}P`
          }
        }
      }

      // 4. 编码格式 (Codec / Media Format)
      if (
        key === SLOT_CODEC ||
        key === 'codec' ||
        key === SLOT_CODEC_FORMAT ||
        key === 'video_codec' ||
        key === 'videocodec' ||
        key === 'audio_codec' ||
        key === 'audiocodec' ||
        key === 'compressor' ||
        key === localizedCodec ||
        key === localizedCodecFormat
      ) {
        // 优先提取真正的音视频媒体编码字段，避免读取通用的 MIME 类型或基础压缩算法
        let codecVal =
          metaObj.CompressorID ??
          metaObj.CompressorName ??
          metaObj.VideoCodec ??
          metaObj.videoCodec ??
          metaObj.video_codec ??
          metaObj.AudioCodec ??
          metaObj.audioCodec ??
          metaObj.audio_codec ??
          metaObj.AudioFormat ??
          metaObj.audio_format ??
          metaObj.CodecID ??
          metaObj.codecID ??
          metaObj.codec_id ??
          metaObj.Codec ??
          metaObj.codec ??
          metaObj.FourCC ??
          metaObj.fourcc ??
          metaObj.VideoFormat ??
          metaObj.video_format ??
          metaObj.Compressor ??
          metaObj[t('编码')] ??
          metaObj['编码'] ??
          metaObj[t('编码格式')] ??
          metaObj['编码格式']

        if (codecVal === undefined || codecVal === null) {
          for (const [k, v] of Object.entries(metaObj)) {
            const lk = k.toLowerCase()
            if (
              lk === 'compressorid' ||
              lk === 'compressorname' ||
              lk === 'videocodec' ||
              lk === 'video_codec' ||
              lk === 'audiocodec' ||
              lk === 'audio_codec' ||
              lk === 'codecid' ||
              lk === 'codec' ||
              lk === 'fourcc' ||
              lk === 'audioformat' ||
              lk === 'videoformat' ||
              lk === 'compressor'
            ) {
              codecVal = v
              break
            }
          }
        }

        // 若仍为空，尝试 Format 与 Compression 兜底
        if (codecVal === undefined || codecVal === null) {
          codecVal = metaObj.Format ?? metaObj.format ?? metaObj.Compression ?? metaObj.compression
        }

        if (codecVal !== undefined && codecVal !== null) {
          if (typeof codecVal === 'object') {
            codecVal = codecVal.value ?? codecVal.rawValue ?? codecVal.name ?? ''
          }
          const cStr = String(codecVal).trim()
          const upper = cStr.toUpperCase()

          // 过滤无意义的 MIME 类型、容器类型或文件内部压缩算法（如 PDF 的 application/pdf、PNG 的 Deflate/Inflate 等）
          const isInvalidCodec =
            upper.includes('/') ||
            upper.includes('APPLICATION') ||
            upper.includes('DEFLATE') ||
            upper.includes('INFLATE') ||
            upper.includes('ZLIB') ||
            upper.includes('GZIP') ||
            upper.includes('ZIP') ||
            upper === 'PDF' ||
            upper === 'PNG' ||
            upper === 'NONE' ||
            upper === 'UNCOMPRESSED' ||
            upper === 'UNKNOWN' ||
            upper === 'STANDARD' ||
            upper === 'BINARY'

          if (isInvalidCodec) {
            return ''
          }

          // 核心媒体编码名称标准化映射
          if (upper === 'AVC1' || upper === 'H.264' || upper === 'H264' || upper === 'AVC')
            return 'H264'
          if (
            upper === 'HEV1' ||
            upper === 'HVC1' ||
            upper === 'H.265' ||
            upper === 'H265' ||
            upper === 'HEVC'
          )
            return 'H265'
          if (upper.includes('PRORES') || upper.startsWith('AP')) return 'ProRes'
          if (upper === 'MP4A-40-2' || upper === 'MP4A' || upper === 'AAC') return 'AAC'
          if (upper === 'AV01' || upper === 'AV1') return 'AV1'
          if (upper === 'VP09' || upper === 'VP9') return 'VP9'
          if (upper === 'VP08' || upper === 'VP8') return 'VP8'
          if (upper === 'FLAC') return 'FLAC'
          if (upper === 'MP3' || upper === '.MP3') return 'MP3'
          if (upper === 'OPUS') return 'Opus'
          if (upper === 'VORBIS') return 'Vorbis'

          return cStr
            .replace(/[\\/:*?"<>|]/g, '')
            .trim()
            .toUpperCase()
        }
      }

      // 常规自定义元数据字段回退匹配
      if (
        metaObj[rawKey] !== undefined &&
        metaObj[rawKey] !== null &&
        String(metaObj[rawKey]).trim() !== ''
      ) {
        return String(metaObj[rawKey]).trim()
      }
      for (const [k, v] of Object.entries(metaObj)) {
        if (k.toLowerCase() === key && v !== undefined && v !== null && String(v).trim() !== '') {
          return String(v).trim()
        }
      }

      return ''
    })

    // 8. {AUTHOR}
    const authorVal =
      context.author ||
      (context as any).author_name ||
      metaObj.author ||
      metaObj['作者'] ||
      dimTagsMap['作者'] ||
      dimTagsMap[concept('作者')] ||
      dimTagsMap['Author'] ||
      dimTagsMap['创作者'] ||
      ''
    rendered = rendered.replace(/\{AUTHOR\}/g, authorVal)

    // 9. {LANG}
    const langVal =
      context.language ||
      (context as any).lang ||
      metaObj.language ||
      metaObj['语言'] ||
      dimTagsMap['语言'] ||
      dimTagsMap['语言细分'] ||
      dimTagsMap['builtin.language_segmentation'] ||
      dimTagsMap['builtin.language_subdivision'] ||
      dimTagsMap[concept('语言细分')] ||
      dimTagsMap['Language'] ||
      ''
    rendered = rendered.replace(/\{LANG\}/g, langVal)

    // 10. {QUALITY_SCORE}
    const qualityVal =
      context.qualityScore !== undefined && context.qualityScore !== null
        ? context.qualityScore
        : (context as any).quality_score !== undefined && (context as any).quality_score !== null
          ? (context as any).quality_score
          : metaObj.quality_score !== undefined
            ? metaObj.quality_score
            : undefined

    const hasValidQuality =
      qualityVal !== undefined &&
      qualityVal !== null &&
      !isNaN(Number(qualityVal)) &&
      Number(qualityVal) > 0

    if (hasValidQuality) {
      const qScoreStr = Number(qualityVal).toFixed(1)
      rendered = rendered.replace(/\{QUALITY_SCORE\}/g, qScoreStr)
    } else {
      // 如果没有有效质量评分，则将 [Q{QUALITY_SCORE}]、Q{QUALITY_SCORE}、{QUALITY_SCORE} 整体优雅移除
      rendered = rendered.replace(/\[\s*Q\s*\{QUALITY_SCORE\}\s*\]/gi, '')
      rendered = rendered.replace(/\(\s*Q\s*\{QUALITY_SCORE\}\s*\)/gi, '')
      rendered = rendered.replace(/Q\s*\{QUALITY_SCORE\}/gi, '')
      rendered = rendered.replace(/\{QUALITY_SCORE\}/g, '')
    }

    // 11. {SEQ:01}, {SEQ:001}, {SEQ:03}, {SEQ:1}
    const currentSeq = seqIndex > 0 ? seqIndex : 1
    rendered = rendered.replace(/\{SEQ:([^}]+)\}/g, (_, formatStr) => {
      const width = /^\d+$/.test(formatStr)
        ? Math.max(formatStr.length, parseInt(formatStr, 10))
        : 2
      return String(currentSeq).padStart(width, '0')
    })
    rendered = rendered.replace(/\{SEQ\}/g, String(currentSeq).padStart(2, '0'))

    // 折叠冗余分隔符
    const finalBaseName = NamingDSLEngineBase.collapseSeparators(rendered)
    if (!fallbackToOrig) {
      return finalBaseName
    }
    return finalBaseName || baseSmartName || baseOrigName || 'untitled'
  }

  /**
   * 剥离 DSL 模板中包裹在各变量外围的类型修饰符（如 []、()、<>）
   */
  public static stripTypeDelimiters(template: string): string {
    if (!template) return ''
    let res = template
    // 1. 剥离包裹在维度与作者/质量分/语言外围的 []
    res = res.replace(/\[\s*(\{TAG:[^}]+\})\s*\]/gi, '$1')
    res = res.replace(/\[\s*(\{AUTHOR\})\s*\]/gi, '$1')
    res = res.replace(/\[\s*Q?(\{QUALITY_SCORE\})\s*\]/gi, '$1')
    res = res.replace(/\[\s*(\{LANG\})\s*\]/gi, '$1')
    // 2. 剥离包裹在序号外围的 ()
    res = res.replace(/\(\s*(\{SEQ(?::[^}]+)?\})\s*\)/gi, '$1')
    // 3. 剥离包裹在元数据外围的 <>
    res = res.replace(/<\s*(\{META:[^}]+\})\s*>/gi, '$1')
    // 4. 清理任何孤立的空括号
    res = res.replace(/\[\s*\]/g, '')
    res = res.replace(/\(\s*\)/g, '')
    res = res.replace(/<\s*>/g, '')
    // 5. 优雅折叠多余下划线
    res = res.replace(/__+/g, '_').replace(/^\s*[_\-]|[\-_]\s*$/g, '')
    return res
  }

  /**
   * 为 DSL 模板中未包裹的变量添加规范的类型修饰符（标签 []、序号 ()、元数据 <>）
   */
  public static applyTypeDelimiters(template: string): string {
    if (!template) return ''
    let res = NamingDSLEngineBase.stripTypeDelimiters(template)
    res = res.replace(/\{TAG:([^}]+)\}/g, '[{TAG:$1}]')
    res = res.replace(/\{AUTHOR\}/g, '[{AUTHOR}]')
    res = res.replace(/\{QUALITY_SCORE\}/g, '[Q{QUALITY_SCORE}]')
    res = res.replace(/\{SEQ(:[^}]+)?\}/g, '({SEQ$1})')
    res = res.replace(/\{META:([^}]+)\}/g, '<{META:$1}>')
    return res
  }

  /**
   * 获取随机命名模板
   */
  public static getRandomTemplate(): string {
    const pool = PRESET_NAMING_TEMPLATES()
    const randomIndex = Math.floor(Math.random() * pool.length)
    return pool[randomIndex].template
  }

  /**
   * 判定 DSL 变量所属分类分组类型（供色彩渲染与分组识别）
   */
  public static getTokenCategory(
    tokenStr: string
  ): 'name' | 'date' | 'tag' | 'meta' | 'seq' | 'literal' {
    const tStr = String(tokenStr || '').trim()
    if (
      tStr.includes('SMART_NAME') ||
      tStr.includes('ORIG_NAME') ||
      tStr.includes('EXT') ||
      tStr.includes('SIZE')
    ) {
      return 'name'
    }
    if (
      tStr.includes('MOD:') ||
      tStr.includes('CRE:') ||
      tStr.includes('MOD') ||
      tStr.includes('CRE')
    ) {
      return 'date'
    }
    if (tStr.includes('TAG:') || tStr.includes('AUTHOR') || tStr.includes('LANG')) {
      return 'tag'
    }
    if (tStr.includes('META:')) {
      return 'meta'
    }
    if (tStr.includes('SEQ') || tStr.includes('QUALITY_SCORE')) {
      return 'seq'
    }
    return 'literal'
  }
}
