/**
 * 目录上下文分析服务
 * 智能分析工作目录的整体用途和内容特征
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import Database from 'better-sqlite3'
import { DirectoryContextAnalysis, ConfigInheritMode } from '@firefly/types/dimension-types'
import { LanguageCode } from '@firefly/types/i18n-types'
import {
  logger,
  LogCategory,
  FileCategory,
  getFileCategory,
  validateAndNormalizeNamingPattern,
  isSubPath,
  isPathEqual,
  normalizeForCache,
  getCanonicalConceptName,
  isControlledTagCode,
  resolveEffectiveDirectoryPolicyFromChain,
  validateNamingTemplateField
} from '@firefly/shared'
import { invalidateDirectoryCaches } from './directory-profile-aggregator'
import { t } from '@app/languages'
import { magikaService } from '../system/magika-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { resolveUnitRecognitionConfigForPath } from '../system/workspace-analysis-context'
import { loadIgnoreRules, shouldIgnoreFile } from '../analysis/analysis-ignore-service'
import { IIgnoreRule } from '@firefly/types/settings-types'
import { DirectoryAnalyzer, IModelCapabilityAdapter, AIHelper } from '@firefly/core-engine'
import { LlamaIndexAIAdapter } from '../../adapters/llama-index-ai-adapter'
import { ILlamaIndexAIService } from '@firefly/types'
import { databaseService } from '../database/database-service'
import { NamingDSLEngine } from './naming-dsl-engine'
import { getDirectoryContextMockResultFromDB } from './directory-context-test-mock'

/**
 * 目录上下文分析服务类
 */
export class DirectoryContextService {
  private aiService: ILlamaIndexAIService
  private directoryAnalyzer: DirectoryAnalyzer
  private capabilityAdapter: IModelCapabilityAdapter
  private aiHelper: AIHelper

  constructor(aiService: ILlamaIndexAIService) {
    const aiAdapter = new LlamaIndexAIAdapter(aiService)
    this.aiService = aiService
    this.capabilityAdapter = aiAdapter.capabilityAdapter
    this.aiHelper = new AIHelper(this.capabilityAdapter)

    // 创建正确的AI适配器
    // 传递 aiAdapter 作为 aiService 给 DirectoryAnalyzer
    this.directoryAnalyzer = new DirectoryAnalyzer(
      aiAdapter,
      aiAdapter.capabilityAdapter,
      (key: string) => ConfigOrchestrator.getInstance().getValue(key as any),
      this.aiHelper
    )
  }

  /** 获取 DirectoryAnalyzer 实例（供其他服务使用） */
  getDirectoryAnalyzer(): DirectoryAnalyzer {
    return this.directoryAnalyzer
  }

  private get db(): Database.Database {
    if (!databaseService.db) {
      throw new Error(t('数据库连接未初始化'))
    }
    return databaseService.db
  }

  /**
   * 分析目录上下文
   */
  async analyzeDirectoryContext(
    directoryPath: string,
    language: LanguageCode,
    force = false
  ): Promise<DirectoryContextAnalysis> {
    try {
      // 优先检查模拟结果（测试模式；生产非 E2E 构建编译期 DCE 彻底剥离）
      if (
        (!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) &&
          (process.env.APP_ENV === 'test' || process.env.NODE_ENV === 'test')) ||
        (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)
      ) {
        const mockResult = await getDirectoryContextMockResultFromDB(directoryPath)
        if (mockResult) {
          // 确保返回的是完整的 DirectoryContextAnalysis 结构
          const contextAnalysis: DirectoryContextAnalysis = {
            ...mockResult,
            directoryPath: directoryPath,
            analyzedAt: new Date()
          }
          // 保存到当前测试数据库中，以便后续使用缓存
          await this.saveContextAnalysis(directoryPath, contextAnalysis)
          return contextAnalysis
        }
      }

      // 直接使用原生路径，不归一化
      // 如果不是强制分析，尝试使用缓存（若已有分析策略、命名规则、模板或维度标签，则直接复用）
      if (!force) {
        const cached = await this.getDirectoryContext(directoryPath)
        // 检查缓存是否有效（包含必要的AI分析结果或用户配置）
        if (
          cached &&
          (cached.analysisStrategy ||
            cached.namingPattern ||
            cached.namingTemplate ||
            (cached.recommendedTags && Object.keys(cached.recommendedTags).length > 0))
        ) {
          logger.debug(LogCategory.DIRECTORY_CONTEXT, `使用缓存的目录上下文分析: ${directoryPath}`)
          return cached
        }
      }

      logger.debug(LogCategory.DIRECTORY_CONTEXT, `开始分析目录上下文: ${directoryPath}`)

      // 读取已有记录（包含用户自定义编辑内容与继承配置）
      const existing = await this.getDirectoryContext(directoryPath)

      // 1. 收集目录统计信息
      const stats = await this.collectDirectoryStats(directoryPath)

      // 2. 分析文件名模式
      const namingPatterns = await this.analyzeNamingPatterns(directoryPath)

      // 3. 检测语言特征
      const languageDetected = await this.detectLanguageFeatures(directoryPath)

      // 4. 检测特殊文件
      const specialFiles = await this.detectSpecialFiles(directoryPath)

      // 5. 判断是否为极速工作区
      let isSpeedy = false
      try {
        const workspaceRow = databaseService.db
          ?.prepare(
            `
          SELECT w.type FROM workspaces w
          JOIN workspace_directories wd ON wd.workspace_id = w.workspace_id
          WHERE wd.path = ? LIMIT 1
        `
          )
          .get(directoryPath) as { type?: string }
        if (workspaceRow?.type === 'SPEEDY') {
          isSpeedy = true
        }
      } catch (e) {
        // 忽略查询错误
      }

      // 6. 使用AI进行综合分析
      const aiAnalysis = await this.performAIAnalysis(
        {
          directoryPath: directoryPath,
          fileTypeDistribution: stats.fileTypeDistribution,
          namingPatterns,
          languageDetected,
          specialFiles
        },
        language,
        isSpeedy
      )

      const isRoot = !this.findAncestorDirectories(directoryPath).length

      // 继承模式：如果已有则优先保留已有设置，否则根目录默认 broadcast，子目录默认 inherit
      const defaultMode: ConfigInheritMode = isRoot ? 'broadcast' : 'inherit'
      const inheritMode: {
        analysisStrategy?: ConfigInheritMode
        namingPattern?: ConfigInheritMode
        namingTemplate?: ConfigInheritMode
      } = {
        analysisStrategy: defaultMode,
        namingPattern: defaultMode,
        namingTemplate: defaultMode,
        ...(existing?.inheritMode || {})
      }

      const normalizedNamingPatternSuggestion = validateAndNormalizeNamingPattern(
        aiAnalysis.namingPattern
      )

      const contextAnalysis: DirectoryContextAnalysis = {
        ...existing,
        directoryPath: directoryPath,
        directoryType: aiAnalysis.directoryType,
        fileTypeDistribution: stats.fileTypeDistribution,
        namingPatterns,
        languageDetected,
        specialFiles,
        recommendedDimensions: aiAnalysis.recommendedDimensions,
        recommendedTags: aiAnalysis.recommendedTags,
        // AI 建议的新增独立子字段（每次分析均存入最新 AI 建议值）
        analysisStrategy_suggestion: aiAnalysis.analysisStrategy || '',
        namingPattern_suggestion: normalizedNamingPatternSuggestion || '',
        // 正式生效的字段：默认不自动填入 AI 建议值，仅保留用户已设置/快照的值；需用户手动点击采纳
        analysisStrategy:
          existing?.customConfigSnapshot?.analysisStrategy || existing?.analysisStrategy || '',
        namingPattern:
          existing?.customConfigSnapshot?.namingPattern || existing?.namingPattern || '',
        // 始终保留已有重命名模板
        namingTemplate: existing?.namingTemplate !== undefined ? existing.namingTemplate : '',
        inheritMode,
        confidence: aiAnalysis.confidence,
        analyzedAt: new Date()
      }

      // 7. 保存到数据库
      await this.saveContextAnalysis(directoryPath, contextAnalysis)

      logger.debug(LogCategory.DIRECTORY_CONTEXT, `目录上下文分析完成: ${directoryPath}`)
      return contextAnalysis
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, `目录上下文分析失败: ${directoryPath}`, error)
      throw error
    }
  }

  private async collectDirectoryStats(
    directoryPath: string
  ): Promise<{ fileTypeDistribution: Record<string, number> }> {
    const fileTypeDistribution: Record<string, number> = {}

    try {
      const entries = await fs.readdir(directoryPath, { withFileTypes: true })
      const files = entries.filter(e => e.isFile())

      for (const file of files) {
        const ext = path.extname(file.name)
        const type = this.getFileTypeCategory(ext)
        fileTypeDistribution[type] = (fileTypeDistribution[type] || 0) + 1
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '收集目录统计信息失败:', error)
    }

    return { fileTypeDistribution }
  }

  /**
   * 获取文件类型分类
   */
  private getFileTypeCategory(ext: string): string {
    const category = getFileCategory(ext)
    if (category === FileCategory.UNKNOWN || (category as string) === 'unknown') return 'other'
    return category
  }

  /**
   * 分析文件名模式
   */
  private async analyzeNamingPatterns(directoryPath: string): Promise<string[]> {
    const patterns: Set<string> = new Set()

    try {
      const entries = await fs.readdir(directoryPath)
      const fileNames = entries.filter(name => !name.startsWith('.'))

      if (fileNames.length === 0) return []

      // 检测数字编号模式 (前缀)
      // 宽松模式：只要有文件以数字开头即可 (保留原有逻辑，但可以稍微严格一点，比如>10%)
      if (fileNames.filter(name => /^\d+/.test(name)).length > 0) {
        patterns.add('numeric_prefix')
      }

      // 检测数字编号模式 (后缀) - 常见于 name_01.jpg
      if (fileNames.some(name => /[\-_]?\d+\.[^.]+$/.test(name))) {
        patterns.add('numeric_suffix')
      }

      // 检测章节模式
      if (fileNames.some(name => /第\d+章|chapter\d+|ep\d+/i.test(name))) {
        patterns.add('chapter_pattern')
      }

      // 检测日期模式 (增强版)
      // 支持 YYYY-MM-DD, YYYYMMDD, YYYY_MM_DD, YYMMDD 等
      if (fileNames.some(name => /(\d{4}[-_\.]?\d{2}[-_\.]?\d{2})/.test(name))) {
        patterns.add('date_pattern')
      }

      // 检测系列模式 (Robust)
      // 只要有超过 50% 的文件共享相同的前3个字符，就认为是系列模式
      const prefixCounts = new Map<string, number>()
      let validLenCount = 0
      for (const name of fileNames) {
        if (name.length >= 3) {
          const p = name.substring(0, 3)
          prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1)
          validLenCount++
        }
      }

      // 如果文件数量足够，且大部分文件共享前缀
      if (validLenCount > 0) {
        const maxCount = Math.max(...Array.from(prefixCounts.values()))
        // 阈值：至少3个文件，或者超过50%的文件
        const threshold = Math.max(3, validLenCount * 0.5)

        if (maxCount >= threshold || (validLenCount < 6 && maxCount >= 2)) {
          patterns.add('series_pattern')
        }
      }

      // 保留原来的严格检查作为补充 (以防前缀很长但文件数少的情况)
      const baseName = this.findCommonBaseName(fileNames)
      if (baseName && baseName.length >= 3) {
        // 修改为 >= 3
        patterns.add('series_pattern')
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '分析文件名模式失败:', error)
    }

    return Array.from(patterns)
  }

  /**
   * 查找公共基础名称
   */
  private findCommonBaseName(fileNames: string[]): string {
    if (fileNames.length === 0) return ''

    let common = fileNames[0]
    for (let i = 1; i < fileNames.length; i++) {
      let j = 0
      while (j < common.length && j < fileNames[i].length && common[j] === fileNames[i][j]) {
        j++
      }
      common = common.substring(0, j)
      if (common.length === 0) break
    }

    return common.trim()
  }

  /**
   * 检测语言特征
   */
  private async detectLanguageFeatures(directoryPath: string): Promise<string[]> {
    const languages: Set<string> = new Set()

    try {
      const entries = await fs.readdir(directoryPath)

      for (const name of entries) {
        // 检测中文
        if (/[\u4e00-\u9fa5]/.test(name)) {
          languages.add('zh-CN')
        }

        // 检测日文
        if (/[\u3040-\u309f\u30a0-\u30ff]/.test(name)) {
          languages.add('ja-JP')
        }

        // 检测韩文
        if (/[\uac00-\ud7af]/.test(name)) {
          languages.add('ko-KR')
        }

        // 如果没有特殊字符，假定为英文
        if (/^[a-zA-Z0-9\s\-_]+\.[a-zA-Z0-9]+$/.test(name)) {
          languages.add('en-US')
        }
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '检测语言特征失败:', error)
    }

    return Array.from(languages)
  }

  /**
   * 检测特殊文件
   */
  private async detectSpecialFiles(directoryPath: string): Promise<string[]> {
    const specialFiles: string[] = []

    const { enableUnitRecognition } = await resolveUnitRecognitionConfigForPath(directoryPath)
    const specialFileNames = [
      'package.json',
      '.gitignore',
      'README.md',
      'tsconfig.json',
      '.minunit',
      'index.html',
      'main.py'
    ].filter(name => {
      // 如果禁用了最小单元识别，则忽略 .minunit 文件
      if (name === '.minunit' && !enableUnitRecognition) {
        return false
      }
      return true
    })

    try {
      const entries = await fs.readdir(directoryPath)

      for (const name of specialFileNames) {
        if (entries.includes(name)) {
          specialFiles.push(name)
        }
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '检测特殊文件失败:', error)
    }

    return specialFiles
  }

  /**
   * 递归扫描目录并获取文件相对路径列表
   */
  private async scanDirectoryRecursively(
    dir: string,
    root: string,
    ignoreRules: IIgnoreRule[] = []
  ): Promise<string[]> {
    let results: string[] = []
    try {
      const list = await fs.readdir(dir)
      for (const file of list) {
        const filePath = path.join(dir, file)

        // 使用统一的忽略规则检查
        if (shouldIgnoreFile(filePath, file, ignoreRules)) {
          continue
        }

        const stat = await fs.stat(filePath)

        if (stat && stat.isDirectory()) {
          const subResults = await this.scanDirectoryRecursively(filePath, root, ignoreRules)
          results = results.concat(subResults)
        } else {
          // 直接使用原生路径，不归一化
          results.push(path.relative(root, filePath))
        }
      }
    } catch (error) {
      logger.warn(LogCategory.DIRECTORY_CONTEXT, `扫描目录失败: ${dir}`, error)
    }
    return results
  }

  /**
   * 使用AI进行综合分析
   */
  private async performAIAnalysis(
    data: {
      directoryPath: string
      fileTypeDistribution: Record<string, number>
      namingPatterns: string[]
      languageDetected: string[]
      specialFiles: string[]
    },
    language: LanguageCode,
    isSpeedy?: boolean
  ): Promise<{
    directoryType: string
    recommendedDimensions: string[]
    recommendedTags: Record<string, string[]>
    analysisStrategy: string
    namingPattern: string
    confidence: number
  }> {
    try {
      // 递归扫描文件结构
      // 加载统一配置中的忽略规则
      const ignoreRules = loadIgnoreRules()
      const fileStructure = await this.scanDirectoryRecursively(
        data.directoryPath,
        data.directoryPath,
        ignoreRules
      )

      // 动态计算文件数量限制 (每个文件名预估30字符)
      // 使用公共辅助类计算截断长度 (内部自动判断本地/云端及上下文长度)
      const maxContentLength =
        (await this.aiHelper.getMaxContentLength()) - AIHelper.DIRECTORY_ANALYSIS_PREVIEW_LIMIT
      const fileLimit = Math.floor(maxContentLength / 30)

      // 随机抽取文件作为预览样本，避免以篇概全
      const shuffled = [...fileStructure].sort(() => 0.5 - Math.random())
      const limitedFileStructure = shuffled.slice(0, fileLimit)
      if (fileStructure.length > fileLimit) {
        limitedFileStructure.push(`... (共 ${fileStructure.length} 个文件)`)
      }

      const { unitRecognitionPrompt } = await resolveUnitRecognitionConfigForPath(
        data.directoryPath
      )

      // 使用 DirectoryAnalyzer 进行分析（优先透传工作目录级最小单元识别提示词）
      return await this.directoryAnalyzer.analyzeDirectoryWithAI(
        {
          ...data,
          fileStructure: limitedFileStructure,
          unitRecognitionPrompt
        },
        language,
        isSpeedy
      )
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, 'AI分析失败:', error)
      // 返回默认值或抛出错误
      return {
        directoryType: 'unknown',
        recommendedDimensions: [],
        recommendedTags: {},
        analysisStrategy: 'standard',
        namingPattern: '[领域]内容描述',
        confidence: 0
      }
    }
  }

  /**
   * 保存上下文分析到数据库
   */
  private async saveContextAnalysis(
    directoryPath: string,
    analysis: DirectoryContextAnalysis
  ): Promise<void> {
    try {
      // 仅对非空自定义格式执行校验规范化；空串 '' 表示未自定义，必须原样保留以允许继承父级或兜底工作流
      if (analysis.namingPattern && analysis.namingPattern.trim()) {
        analysis.namingPattern = validateAndNormalizeNamingPattern(analysis.namingPattern)
      } else if (analysis.namingPattern !== undefined) {
        analysis.namingPattern = ''
      }
      logger.debug(LogCategory.DIRECTORY_CONTEXT, `保存目录上下文分析: ${directoryPath}`)

      try {
        await databaseService.addDirectory(directoryPath)
      } catch (addError) {
        logger.warn(
          LogCategory.DIRECTORY_CONTEXT,
          `确保目录记录存在时失败: ${directoryPath}`,
          addError
        )
      }

      // 获取已有记录，进行保护性合并，严防抹除用户手动编辑的属性与继承模式
      const existing = await this.getDirectoryContext(directoryPath)
      const isRoot = !this.findAncestorDirectories(directoryPath).length

      const defaultMode: ConfigInheritMode = isRoot ? 'broadcast' : 'inherit'
      const mergedAnalysis: DirectoryContextAnalysis = {
        ...existing,
        ...analysis,
        analysisStrategy_suggestion:
          analysis.analysisStrategy_suggestion !== undefined
            ? analysis.analysisStrategy_suggestion
            : existing?.analysisStrategy_suggestion || '',
        namingPattern_suggestion:
          analysis.namingPattern_suggestion !== undefined
            ? analysis.namingPattern_suggestion
            : existing?.namingPattern_suggestion || '',
        inheritMode: {
          analysisStrategy: defaultMode,
          namingPattern: defaultMode,
          namingTemplate: defaultMode,
          ...(existing?.inheritMode || {}),
          ...(analysis.inheritMode || {})
        },
        namingTemplate:
          analysis.namingTemplate !== undefined
            ? analysis.namingTemplate
            : existing?.namingTemplate || '',
        customConfigSnapshot: {
          ...(existing?.customConfigSnapshot || {}),
          ...(analysis.customConfigSnapshot || {})
        }
      }

      const stmt = this.db.prepare(`
        UPDATE workspace_directories
        SET context_analysis = ?, is_analyzed = 1, last_analyzed_at = ?
        WHERE path = ?
      `)

      const result = stmt.run(
        JSON.stringify(mergedAnalysis),
        new Date().toISOString(),
        directoryPath
      )

      if (result.changes === 0) {
        logger.warn(
          LogCategory.DIRECTORY_CONTEXT,
          `保存目录上下文分析失败：未找到匹配的记录: ${directoryPath}`
        )
      } else {
        logger.debug(
          LogCategory.DIRECTORY_CONTEXT,
          `成功保存目录上下文分析: ${directoryPath}, changes: ${result.changes}`
        )
        // 广播目录画像更新事件给所有前端窗口
        try {
          const { BrowserWindow } = require('electron')
          BrowserWindow.getAllWindows().forEach((win: any) => {
            if (!win.isDestroyed()) {
              win.webContents.send('directory-context-updated', {
                directoryPath,
                contextAnalysis: mergedAnalysis
              })
            }
          })
        } catch (e) {
          logger.warn(LogCategory.DIRECTORY_CONTEXT, '广播目录上下文更新事件失败:', e)
        }
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '保存上下文分析失败:', error)
      throw error
    }
  }

  /**
   * 原子更新目录上下文的特定字段（智能文件名格式 / AI分析策略 / 重命名模板 / 继承模式）
   * - 采用 SQLite `CASE WHEN json_valid(context_analysis) THEN context_analysis ELSE '{}' END` + `json_set`/`json_remove`
   *   实现字段级原子 patch（坏 JSON 时记录 logger.warn 并自愈重建，绝不丢未勾选字段）；
   * - 保存后立即向下失效自身及子孙目录的 anchorCache。
   */
  async updateDirectoryContextAnalysis(
    directoryPath: string,
    updates: {
      namingPattern?: string
      analysisStrategy?: string
      namingTemplate?: string
      analysisStrategy_suggestion?: string
      namingPattern_suggestion?: string
      inheritMode?: {
        analysisStrategy?: ConfigInheritMode
        namingPattern?: ConfigInheritMode
        namingTemplate?: ConfigInheritMode
      }
    }
  ): Promise<void> {
    try {
      const isRoot = !this.findAncestorDirectories(directoryPath).length
      const defaultMode: ConfigInheritMode = isRoot ? 'broadcast' : 'inherit'

      // 检查并核验现有行（若 context_analysis 损坏则留痕 warn 以便原子重建）
      const existingRow = this.db
        .prepare(
          `SELECT id, context_analysis,
                  CASE WHEN context_analysis IS NOT NULL AND json_valid(context_analysis) = 0 THEN 1 ELSE 0 END AS is_corrupt
           FROM workspace_directories
           WHERE path = ? COLLATE NOCASE
           LIMIT 1`
        )
        .get(directoryPath) as
        | { id: number; context_analysis: string | null; is_corrupt: number }
        | undefined

      if (existingRow?.is_corrupt === 1) {
        logger.warn(
          LogCategory.DIRECTORY_CONTEXT,
          `[目录规则] 检测到损坏的 context_analysis JSON，将在原子 patch 中自愈重建: ${directoryPath}`
        )
      }

      const existing = await this.getDirectoryContext(directoryPath)
      const currentInherit = {
        analysisStrategy: defaultMode,
        namingPattern: defaultMode,
        namingTemplate: defaultMode,
        ...(existing?.inheritMode || {})
      }

      const setPairs: Array<[string, unknown]> = [
        ['$.directoryPath', directoryPath],
        ['$.analyzedAt', new Date().toISOString()]
      ]
      const removePaths: string[] = []
      const nextInherit = { ...currentInherit }

      if (updates.namingPattern !== undefined) {
        const trimmedPattern = updates.namingPattern.trim()
        const normalized = trimmedPattern ? validateAndNormalizeNamingPattern(trimmedPattern) : ''
        setPairs.push(['$.namingPattern', normalized])
        setPairs.push(['$.customConfigSnapshot.namingPattern', normalized])
        if (
          !isRoot &&
          nextInherit.namingPattern === 'inherit' &&
          !updates.inheritMode?.namingPattern
        ) {
          nextInherit.namingPattern = 'current_only'
        }
      }

      if (updates.analysisStrategy !== undefined) {
        setPairs.push(['$.analysisStrategy', updates.analysisStrategy])
        setPairs.push(['$.customConfigSnapshot.analysisStrategy', updates.analysisStrategy])
        if (
          !isRoot &&
          nextInherit.analysisStrategy === 'inherit' &&
          !updates.inheritMode?.analysisStrategy
        ) {
          nextInherit.analysisStrategy = 'current_only'
        }
      }

      if (updates.namingTemplate !== undefined) {
        const trimmedTemplate = updates.namingTemplate.trim()
        let normalizedTemplate = ''
        if (trimmedTemplate) {
          let check = validateNamingTemplateField(trimmedTemplate)
          if (!check.valid && check.errorCode === 'TEMPLATE_UNKNOWN_TAG_DIMENSION' && this.db) {
            // 若用户输入了非静态字典覆盖的 tag_aliases 多语言维度译名，反查 tag_aliases 还原为受控 code 后再校验
            const currentLocale = databaseService.getCurrentLanguage()
            const baseLocale = currentLocale.split('-')[0] || currentLocale
            const resolvedFromAliases = trimmedTemplate.replace(
              /\{TAG:([^}]+)\}/g,
              (full, rawKey: string) => {
                const key = rawKey.trim()
                if (!key || isControlledTagCode(key)) return full
                try {
                  const row = this.db
                    .prepare(
                      `SELECT tag_code FROM tag_aliases
                       WHERE lower(lemma) = lower(?)
                         AND tag_code LIKE 'dim.%'
                       ORDER BY (locale = ?) DESC, (locale = ?) DESC, is_canonical DESC, tag_code ASC
                       LIMIT 1`
                    )
                    .get(key, currentLocale, baseLocale) as { tag_code?: string } | undefined
                  if (row?.tag_code) {
                    return `{TAG:${row.tag_code}}`
                  }
                } catch (err) {
                  // tag_aliases 查询异常时记录告警并保持原样交由校验器拦截
                  logger.warn(
                    LogCategory.DIRECTORY_CONTEXT,
                    '[DirectoryContextService] tag_aliases 反向解析维度译名失败:',
                    err
                  )
                }
                return full
              }
            )
            if (resolvedFromAliases !== trimmedTemplate) {
              check = validateNamingTemplateField(resolvedFromAliases)
            }
          }
          if (!check.valid) {
            throw new Error(`Invalid namingTemplate: ${check.errorCode || 'INVALID_TEMPLATE'}`)
          }
          normalizedTemplate = check.value
        }
        setPairs.push(['$.namingTemplate', normalizedTemplate])
        setPairs.push(['$.customConfigSnapshot.namingTemplate', normalizedTemplate])
        if (
          !isRoot &&
          nextInherit.namingTemplate === 'inherit' &&
          !updates.inheritMode?.namingTemplate
        ) {
          nextInherit.namingTemplate = 'current_only'
        }
      }

      if (updates.analysisStrategy_suggestion !== undefined) {
        if (updates.analysisStrategy_suggestion === '') {
          removePaths.push('$.analysisStrategy_suggestion')
        } else {
          setPairs.push(['$.analysisStrategy_suggestion', updates.analysisStrategy_suggestion])
        }
      }

      if (updates.namingPattern_suggestion !== undefined) {
        if (updates.namingPattern_suggestion === '') {
          removePaths.push('$.namingPattern_suggestion')
        } else {
          setPairs.push(['$.namingPattern_suggestion', updates.namingPattern_suggestion])
        }
      }

      if (updates.inheritMode !== undefined) {
        if (updates.inheritMode.analysisStrategy) {
          nextInherit.analysisStrategy = updates.inheritMode.analysisStrategy
        }
        if (updates.inheritMode.namingPattern) {
          nextInherit.namingPattern = updates.inheritMode.namingPattern
        }
        if (updates.inheritMode.namingTemplate) {
          nextInherit.namingTemplate = updates.inheritMode.namingTemplate
        }
      }

      setPairs.push(['$.inheritMode.analysisStrategy', nextInherit.analysisStrategy])
      setPairs.push(['$.inheritMode.namingPattern', nextInherit.namingPattern])
      setPairs.push(['$.inheritMode.namingTemplate', nextInherit.namingTemplate])

      if (existingRow) {
        let expr = `CASE WHEN context_analysis IS NOT NULL AND json_valid(context_analysis) THEN context_analysis ELSE '{"namingPattern":"","namingTemplate":"","analysisStrategy":""}' END`
        const params: unknown[] = []

        if (setPairs.length > 0) {
          const placeholders = setPairs.map(() => '?, ?').join(', ')
          expr = `json_set(${expr}, ${placeholders})`
          for (const [k, v] of setPairs) {
            params.push(k, v)
          }
        }
        if (removePaths.length > 0) {
          const placeholders = removePaths.map(() => '?').join(', ')
          expr = `json_remove(${expr}, ${placeholders})`
          params.push(...removePaths)
        }

        this.db
          .prepare(
            `UPDATE workspace_directories
             SET context_analysis = ${expr},
                 is_analyzed = 1,
                 last_analyzed_at = CURRENT_TIMESTAMP,
                 modified_at = CURRENT_TIMESTAMP
             WHERE id = ?`
          )
          .run(...params, existingRow.id)
      } else {
        const fresh: DirectoryContextAnalysis = {
          directoryPath,
          fileTypeDistribution: {},
          specialFiles: [],
          description: '',
          namingPattern:
            updates.namingPattern !== undefined
              ? updates.namingPattern.trim()
                ? validateAndNormalizeNamingPattern(updates.namingPattern.trim())
                : ''
              : '',
          analysisStrategy: updates.analysisStrategy ?? '',
          namingTemplate: updates.namingTemplate ?? '',
          inheritMode: nextInherit,
          customConfigSnapshot: {
            ...(updates.namingPattern !== undefined
              ? {
                  namingPattern: updates.namingPattern.trim()
                    ? validateAndNormalizeNamingPattern(updates.namingPattern.trim())
                    : ''
                }
              : {}),
            ...(updates.analysisStrategy !== undefined
              ? { analysisStrategy: updates.analysisStrategy }
              : {}),
            ...(updates.namingTemplate !== undefined
              ? { namingTemplate: updates.namingTemplate }
              : {})
          },
          confidence: 1.0,
          analyzedAt: new Date()
        }
        await this.saveContextAnalysis(directoryPath, fresh)
      }

      // 向下失效自身及所有子孙目录的 anchorCache，保障 broadcast 规则即时生效
      invalidateDirectoryCaches(directoryPath, 'down', { emitProfileUpdate: false })

      logger.debug(
        LogCategory.DIRECTORY_CONTEXT,
        `目录上下文分析字段已原子更新: ${directoryPath}`,
        updates
      )
    } catch (error) {
      logger.error(
        LogCategory.DIRECTORY_CONTEXT,
        `更新目录上下文分析字段失败: ${directoryPath}`,
        error
      )
      throw error
    }
  }

  /**
   * 解析目录的有效生效配置（考虑自底向上的继承链）
   */
  /**
   * 查找目录所属工作区（含父工作区）绑定的工作流配置中的智能文件名规则（格式与附加属性模板）。
   * 解析顺序：
   * 1. 优先使用目录自身 bound_workflow_id；
   * 2. 其次使用所属工作区 bound_workflow_id 与 workspaces.workspace_config（优先尊重用户在工作区级自定义的值）；
   * 3. 最后回退读取 local_workflows 表中官方模板预设值。
   */
  private async resolveBoundWorkflowNamingRules(directoryPath: string): Promise<{
    namingPattern: string | null
    namingTemplate: string | null
  } | null> {
    try {
      let workflowId: string | null | undefined
      let workspaceCustomConfig: any = null

      try {
        const dirRow = this.db
          .prepare(
            `SELECT bound_workflow_id FROM workspace_directories WHERE path = ? OR LOWER(path) = LOWER(?) LIMIT 1`
          )
          .get(directoryPath, directoryPath) as { bound_workflow_id?: string | null } | undefined
        workflowId = dirRow?.bound_workflow_id
      } catch {
        workflowId = undefined
      }

      // 查询所属工作区记录（含绑定的工作流ID与工作区级配置 JSON），使用 isPathEqual/isSubPath 严防同前缀路径误匹配
      try {
        const wsRows = this.db
          .prepare(`SELECT path, bound_workflow_id, workspace_config FROM workspaces`)
          .all() as Array<{
          path: string
          bound_workflow_id?: string | null
          workspace_config?: string | null
        }>

        const matchedWsRows = wsRows
          .filter(
            w => w.path && (isPathEqual(w.path, directoryPath) || isSubPath(w.path, directoryPath))
          )
          .sort((a, b) => b.path.length - a.path.length)

        const wsRow = matchedWsRows[0]

        if (!workflowId) {
          workflowId = wsRow?.bound_workflow_id
        }

        if (wsRow?.workspace_config) {
          try {
            workspaceCustomConfig = JSON.parse(wsRow.workspace_config)
          } catch {}
        }
      } catch {}

      if (!workflowId && !workspaceCustomConfig) return null

      let namingPattern: string | null = null
      let namingTemplate: string | null = null

      // 1. 优先读取工作区配置中用户自定义的 namingPattern 与 namingTemplate
      if (workspaceCustomConfig) {
        if (typeof workspaceCustomConfig.namingPattern === 'string') {
          namingPattern = workspaceCustomConfig.namingPattern.trim() || null
        }
        if (typeof workspaceCustomConfig.namingTemplate === 'string') {
          namingTemplate = workspaceCustomConfig.namingTemplate.trim() || null
        }
      }

      // 2. 若工作区配置中未显式定义，回退读取 local_workflows 表中模板预设
      if (workflowId && (!namingPattern || !namingTemplate)) {
        try {
          const wfRow = this.db
            .prepare(
              'SELECT naming_pattern, naming_template FROM local_workflows WHERE id = ? LIMIT 1'
            )
            .get(workflowId) as
            | { naming_pattern?: string | null; naming_template?: string | null }
            | undefined
          if (wfRow) {
            if (!namingPattern && wfRow.naming_pattern?.trim()) {
              namingPattern = wfRow.naming_pattern.trim()
            }
            if (!namingTemplate && wfRow.naming_template?.trim()) {
              namingTemplate = wfRow.naming_template.trim()
            }
          }
        } catch {
          // 忽略局部 SQL 异常，后续回退到 databaseService
        }

        if (!namingPattern || !namingTemplate) {
          try {
            const wfRecord = await databaseService.getLocalWorkflowById(workflowId)
            if (wfRecord) {
              if (!namingPattern && wfRecord.naming_pattern?.trim()) {
                namingPattern = wfRecord.naming_pattern.trim()
              }
              if (!namingTemplate && wfRecord.naming_template?.trim()) {
                namingTemplate = wfRecord.naming_template.trim()
              }
            }
          } catch {}
        }
      }

      if (!namingPattern && !namingTemplate) return null

      return {
        namingPattern,
        namingTemplate
      }
    } catch (err) {
      logger.warn(
        LogCategory.DIRECTORY_CONTEXT,
        `[工作流命名] 解析绑定工作流命名规则失败: ${directoryPath}`,
        err
      )
      return null
    }
  }

  private async resolveBoundWorkflowNamingTemplate(directoryPath: string): Promise<string | null> {
    const rules = await this.resolveBoundWorkflowNamingRules(directoryPath)
    return rules?.namingTemplate || null
  }

  async getEffectiveDirectoryConfig(
    directoryPath: string
  ): Promise<DirectoryContextAnalysis | null> {
    try {
      const storedCurrent = await this.getDirectoryContext(directoryPath)
      const wfNaming = await this.resolveBoundWorkflowNamingRules(directoryPath)
      const ancestorPaths = this.findAncestorDirectories(directoryPath)
      const ancestors = await Promise.all(
        ancestorPaths.map(async ancestorPath => ({
          directoryPath: ancestorPath,
          context: await this.getDirectoryContext(ancestorPath),
          isRoot: this.findAncestorDirectories(ancestorPath).length === 0
        }))
      )

      return resolveEffectiveDirectoryPolicyFromChain({
        directoryPath,
        storedCurrent,
        ancestors,
        workflowNamingRules: wfNaming
      })
    } catch (err) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, `解析目录继承配置失败: ${directoryPath}`, err)
      return this.getDirectoryContext(directoryPath)
    }
  }

  /**
   * 查找所有父级工作区目录（自底向上排序）
   */
  private findAncestorDirectories(targetPath: string): string[] {
    try {
      const rows = this.db.prepare('SELECT path FROM workspace_directories').all() as Array<{
        path: string
      }>

      return rows
        .map(r => r.path)
        .filter(
          parentPath => isSubPath(parentPath, targetPath) && !isPathEqual(parentPath, targetPath)
        )
        .sort((a, b) => b.length - a.length) // 最长路径最接近当前节点
    } catch {
      return []
    }
  }

  async getDirectoryContext(directoryPath: string): Promise<DirectoryContextAnalysis | null> {
    if (!databaseService.tryEnsureInitialized()) {
      return null
    }
    try {
      let row = this.db
        .prepare(
          `
        SELECT context_analysis
        FROM workspace_directories
        WHERE path = ?
      `
        )
        .get(directoryPath) as any

      if (!row) {
        // Windows 平台大小写容错回退
        row = this.db
          .prepare(
            `
          SELECT context_analysis
          FROM workspace_directories
          WHERE LOWER(path) = LOWER(?)
        `
          )
          .get(directoryPath) as any
      }

      if (row && row.context_analysis) {
        return JSON.parse(row.context_analysis) as DirectoryContextAnalysis
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '获取目录上下文分析失败:', error)
    }

    return null
  }

  /**
   * 清除目录上下文分析
   */
  async clearDirectoryContext(directoryPath: string): Promise<void> {
    try {
      this.db.transaction(() => {
        // 1. 重置目录状态
        this.db
          .prepare(
            `
          UPDATE workspace_directories
          SET context_analysis = NULL, is_analyzed = 0, last_analyzed_at = NULL
          WHERE path = ?
        `
          )
          .run(directoryPath)

        // 2. 同时清理分析队列中的该目录
        this.db
          .prepare(
            `
          DELETE FROM analysis_queue 
          WHERE item_id = (SELECT id FROM workspace_directories WHERE path = ?) AND item_type = 'directory'
        `
          )
          .run(directoryPath)
      })()

      logger.debug(LogCategory.DIRECTORY_CONTEXT, `已清除目录上下文分析: ${directoryPath}`)
      // 广播目录画像清空事件给所有前端窗口
      try {
        const { BrowserWindow } = require('electron')
        BrowserWindow.getAllWindows().forEach((win: any) => {
          if (!win.isDestroyed()) {
            win.webContents.send('directory-context-updated', {
              directoryPath,
              contextAnalysis: null
            })
          }
        })
      } catch (e) {
        logger.warn(LogCategory.DIRECTORY_CONTEXT, '广播目录上下文清空事件失败:', e)
      }
    } catch (error) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, '清除目录上下文分析失败:', error)
    }
  }

  /**
   * SSOT：查询可被批量命名模板安全更新的文件集合（计数 N 与批量更新共用同一函数）
   *
   * 物理保护用户手改终名（Critical 红线）：
   * - `COALESCE(f.smart_name_source, '') != 'user'`
   * - `COALESCE(f.smart_name_template_source, '') != 'user'`
   * - `COALESCE(NULLIF(f.raw_smart_name, ''), NULLIF(f.smart_name, '')) IS NOT NULL`
   * 同时严格尊重多层级 `current_only` / `broadcast` 继承边界。
   */
  async resolveEligibleNamingTemplateTargetRows(directoryPath: string): Promise<{
    template: string
    targetRows: any[]
  }> {
    const currentContext = await this.getDirectoryContext(directoryPath)
    const effectiveConfig = await this.getEffectiveDirectoryConfig(directoryPath)
    const template = effectiveConfig?.namingTemplate?.trim() || ''
    const pathModule = path

    const isRoot = !this.findAncestorDirectories(directoryPath).length
    const defaultMode: ConfigInheritMode = isRoot ? 'broadcast' : 'inherit'
    const inheritMode: ConfigInheritMode =
      currentContext?.inheritMode?.namingTemplate ||
      effectiveConfig?.inheritMode?.namingTemplate ||
      defaultMode

    const rows = this.db
      .prepare(
        `
        SELECT
          wf.id, wf.file_fingerprint, wf.path, wf.name, f.smart_name, f.extension, f.author, f.language, f.size,
          wf.created_at, wf.modified_at,
          fc.quality_score, fc.meta, f.raw_smart_name, f.smart_name_source, f.smart_name_template_source
        FROM workspace_files wf
        JOIN files f ON wf.file_fingerprint = f.file_fingerprint
        LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
        WHERE wf.is_analyzed = 1
          AND wf.is_ignored = 0
          AND COALESCE(f.smart_name_source, '') != 'user'
          AND COALESCE(f.smart_name_template_source, '') != 'user'
          AND COALESCE(NULLIF(f.raw_smart_name, ''), NULLIF(f.smart_name, '')) IS NOT NULL
      `
      )
      .all() as any[]

    let targetRows: any[] = []
    if (inheritMode === 'current_only') {
      targetRows = rows
        .filter(r => isPathEqual(pathModule.dirname(r.path), directoryPath))
        .map(r => ({ ...r, resolvedTemplate: template }))
    } else {
      const candidates = rows.filter(
        r => isSubPath(directoryPath, r.path) || r.path === directoryPath
      )

      const subDirConfigCache = new Map<string, DirectoryContextAnalysis | null>()
      const currentInheritedFrom = effectiveConfig?.inheritedFrom?.namingTemplate

      for (const row of candidates) {
        const fileDir = pathModule.dirname(row.path)
        if (isPathEqual(fileDir, directoryPath)) {
          targetRows.push({ ...row, resolvedTemplate: template })
        } else {
          const cacheKey = normalizeForCache(fileDir)
          let subConfig = subDirConfigCache.get(cacheKey)
          if (subConfig === undefined) {
            subConfig = await this.getEffectiveDirectoryConfig(fileDir)
            subDirConfigCache.set(cacheKey, subConfig)
          }
          const subInheritedFrom = subConfig?.inheritedFrom?.namingTemplate
          const subInheritMode = subConfig?.inheritMode?.namingTemplate
          const isInheritedFromCurrent = Boolean(
            subInheritedFrom && isPathEqual(subInheritedFrom, directoryPath)
          )
          const isSameWorkflowFallback = Boolean(
            subConfig &&
            subInheritMode === 'inherit' &&
            !subInheritedFrom &&
            !currentInheritedFrom &&
            (subConfig.namingTemplate?.trim() || '') === template
          )
          const isSameAncestorSource = Boolean(
            inheritMode === 'inherit' &&
            currentInheritedFrom &&
            subInheritMode === 'inherit' &&
            subInheritedFrom &&
            isPathEqual(subInheritedFrom, currentInheritedFrom)
          )
          if (isInheritedFromCurrent || isSameAncestorSource || isSameWorkflowFallback) {
            targetRows.push({ ...row, resolvedTemplate: template })
          }
        }
      }
    }

    return { template, targetRows }
  }

  /**
   * 供 UI「一键应用到已有 N 个文件」操作条查询与实际更新 100% 同源的目标文件数 N
   */
  async countEligibleNamingTemplateFiles(directoryPath: string): Promise<number> {
    const { targetRows } = await this.resolveEligibleNamingTemplateTargetRows(directoryPath)
    return targetRows.length
  }

  /**
   * 将目录（及其继承生效的）命名模板批量应用到该目录下符合保护条件的已分析文件的 smart_name
   */
  async applyNamingTemplateToDirectoryFiles(
    directoryPath: string
  ): Promise<{ updatedCount: number; totalCount: number; success: boolean }> {
    try {
      const pathModule = path
      const { template, targetRows } =
        await this.resolveEligibleNamingTemplateTargetRows(directoryPath)

      if (template) {
        const check = validateNamingTemplateField(template)
        if (!check.valid) {
          throw new Error(`非法命名模板 (${check.errorCode || 'INVALID_TEMPLATE'})`)
        }
      }

      if (targetRows.length === 0) {
        return { updatedCount: 0, totalCount: 0, success: true }
      }

      let updatedCount = 0
      // 属性面板「一键应用至已分析文件」属于「模板套用维度」：
      // 标记 smart_name_template_source='template'；核心名来源 smart_name_source 保持不动，
      // 因为本路径只重新包裹外层展示名，不重新生成核心名（raw_smart_name 不变）。
      const updateStmt = this.db.prepare(
        'UPDATE files SET smart_name = ?, smart_name_template_source = ?, modified_at = CURRENT_TIMESTAMP WHERE file_fingerprint = ?'
      )
      const updateContentStmt = this.db.prepare(
        'UPDATE file_contents SET meta = ? WHERE file_fingerprint = ?'
      )

      this.db.transaction(() => {
        for (let i = 0; i < targetRows.length; i++) {
          const row = targetRows[i]
          let metadataObj: Record<string, any> = {}
          try {
            if (row.meta) {
              metadataObj = typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta
            }
          } catch {
            metadataObj = {}
          }

          // 获取原始核心智能名（rawSmartName 不需要带扩展名），优先读 files.raw_smart_name 列
          const fileExt = pathModule.extname(row.path || row.name || '').replace(/^\./, '')
          let rawSmartName = row.raw_smart_name || row.smart_name || row.name || ''
          if (fileExt) {
            rawSmartName = rawSmartName.replace(new RegExp(`\\.${fileExt}$`, 'i'), '')
          }
          rawSmartName = rawSmartName.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
          if (!rawSmartName) {
            rawSmartName = pathModule.basename(
              row.name || row.path || '',
              pathModule.extname(row.name || row.path || '')
            )
          }

          // 查询该文件的标签维度归属（票 02 终稿口径：只认经由父 `ftr.via_parent_code`；
          // 为空即真根/无父，退自身 `ftr.tag_code`。严禁退读 `parent_codes[0]` 二次猜测。）
          const tagsRows = this.db
            .prepare(
              `
              SELECT
                ft.name,
                ftr.tag_code,
                COALESCE(NULLIF(ftr.via_parent_code, ''), ftr.tag_code) as dimension_code
              FROM file_tag_relations ftr
              LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
              WHERE ftr.file_fingerprint = ?
            `
            )
            .all(row.file_fingerprint) as Array<{
            name: string | null
            tag_code: string
            dimension_code: string
          }>

          const targetLocale =
            ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
          const isZh = targetLocale.toLowerCase().startsWith('zh')

          const dimensionTags: Record<string, string> = {}
          tagsRows.forEach(tr => {
            let name = tr.name || ''
            if (!name && tr.tag_code) {
              if (isZh) {
                name = getCanonicalConceptName(tr.tag_code) || ''
              }
              if (!name) {
                const map = databaseService.resolveTagDisplayNames([tr.tag_code], targetLocale)
                name = map[tr.tag_code] || ''
              }
              if (!name || name === tr.tag_code) {
                const parts = tr.tag_code.split('.')
                name = parts[parts.length - 1] || tr.tag_code
              }
            }
            if (tr.dimension_code && name) {
              dimensionTags[tr.dimension_code] = name
            }
          })

          const fileContext = {
            id: row.id,
            path: row.path,
            name: row.name,
            smartName: rawSmartName,
            rawSmartName,
            size: row.size,
            extension: pathModule.extname(row.path).replace(/^\./, ''),
            modifiedAt: row.modified_at,
            createdAt: row.created_at,
            qualityScore: row.quality_score,
            tags: tagsRows.map(tr => ({ dimensionName: tr.dimension_code, tagValue: tr.name })),
            dimensionTags,
            metadata: metadataObj,
            author: row.author,
            language: row.language
          }

          const rowTemplate =
            (row as any).resolvedTemplate !== undefined ? (row as any).resolvedTemplate : template
          let newSmartName = rawSmartName
          if (rowTemplate) {
            newSmartName = NamingDSLEngine.renderTemplate(rowTemplate, fileContext, i + 1, true)
          }

          // 核心规范：smart_name 字段总是要保存扩展名后缀
          const dotExt = fileExt ? (fileExt.startsWith('.') ? fileExt : `.${fileExt}`) : ''
          const finalSmartNameWithExt =
            dotExt && !newSmartName.toLowerCase().endsWith(dotExt.toLowerCase())
              ? `${newSmartName}${dotExt}`
              : newSmartName

          // 原始智能文件名已统一落 files.raw_smart_name 列，meta 中不再留存副本
          if (finalSmartNameWithExt && finalSmartNameWithExt !== row.smart_name) {
            // 应用了模板 → 'template'；模板为空（用户选择「不使用附加模板」回落核心名）→ NULL
            updateStmt.run(
              finalSmartNameWithExt,
              template ? 'template' : null,
              row.file_fingerprint
            )
            updatedCount++
          }
        }
      })()

      invalidateDirectoryCaches(directoryPath, 'up')
      logger.debug(
        LogCategory.DIRECTORY_CONTEXT,
        `批量应用命名模板完成: 目录=${directoryPath}, 模板=${template}, 更新数=${updatedCount}/${targetRows.length}`
      )
      return { updatedCount, totalCount: targetRows.length, success: true }
    } catch (err) {
      logger.error(LogCategory.DIRECTORY_CONTEXT, `批量应用命名模板失败: ${directoryPath}`, err)
      throw err
    }
  }
}
