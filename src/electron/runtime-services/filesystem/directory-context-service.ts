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
  getCanonicalConceptName
} from '@firefly/shared'
import { t } from '@app/languages'
import { magikaService } from '../system/magika-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { loadIgnoreRules, shouldIgnoreFile } from '../analysis/analysis-ignore-service'
import { IIgnoreRule } from '@firefly/types/settings-types'
import { DirectoryAnalyzer, IModelCapabilityAdapter, AIHelper } from '@firefly/core-engine'
import { LlamaIndexAIAdapter } from '../../adapters/llama-index-ai-adapter'
import { ILlamaIndexAIService } from '@firefly/types'
import { databaseService } from '../database/database-service'
import { NamingDSLEngine } from './naming-dsl-engine'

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
   * 从模拟数据库中获取目录分析结果（用于集成测试）
   */
  private async getMockResultFromDB(directoryPath: string): Promise<any | null> {
    const mockDbPath = process.env.TEST_MOCK_DB_PATH
    if (!mockDbPath || !require('node:fs').existsSync(mockDbPath)) return null

    logger.debug(
      LogCategory.DIRECTORY_CONTEXT,
      `[测试模式] 正在从模拟数据库尝试获取目录分析结果: ${directoryPath}`
    )

    try {
      const Database = require('better-sqlite3')
      const db = new Database(mockDbPath, { readonly: true })

      const dirName = path.basename(directoryPath)
      let row = db
        .prepare('SELECT * FROM workspace_directories WHERE path = ?')
        .get(directoryPath) as any

      if (!row) {
        // 尝试通过最后一段路径匹配
        row = db
          .prepare(
            'SELECT * FROM workspace_directories WHERE path LIKE ? AND is_analyzed = 1 LIMIT 1'
          )
          .get(`%${path.sep}${dirName}`) as any
      }

      if (row && row.context_analysis) {
        const analysis = JSON.parse(row.context_analysis)
        db.close()
        logger.debug(
          LogCategory.DIRECTORY_CONTEXT,
          `[测试模式] 成功从模拟数据库获取目录分析结果: ${directoryPath}`
        )
        return analysis
      }

      db.close()
      return null
    } catch (error) {
      logger.warn(
        LogCategory.DIRECTORY_CONTEXT,
        `[测试模式] 从模拟数据库获取目录结果失败: ${error instanceof Error ? error.message : String(error)}`
      )
      return null
    }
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
      // 优先检查模拟结果（测试模式）
      if (process.env.APP_ENV === 'test') {
        const mockResult = await this.getMockResultFromDB(directoryPath)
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

    const enableUnitRecognition =
      ConfigOrchestrator.getInstance().getValue<boolean>('ENABLE_UNIT_RECOGNITION')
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

      // 使用 DirectoryAnalyzer 进行分析
      return await this.directoryAnalyzer.analyzeDirectoryWithAI(
        {
          ...data,
          fileStructure: limitedFileStructure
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
   * 更新目录上下文的特定字段（智能文件名格式 / AI分析策略 / 重命名模板 / 继承模式）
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
      let existing: DirectoryContextAnalysis | null = await this.getDirectoryContext(directoryPath)
      const isRoot = !this.findAncestorDirectories(directoryPath).length

      if (!existing) {
        existing = {
          directoryPath,
          fileTypeDistribution: {},
          recommendedTags: {},
          specialFiles: [],
          description: '',
          namingPattern: '',
          analysisStrategy: '',
          namingTemplate: '',
          analysisStrategy_suggestion: '',
          namingPattern_suggestion: '',
          inheritMode: {
            analysisStrategy: isRoot ? 'broadcast' : 'inherit',
            namingPattern: isRoot ? 'broadcast' : 'inherit',
            namingTemplate: isRoot ? 'broadcast' : 'inherit'
          },
          confidence: 1.0,
          analyzedAt: new Date()
        }
      }

      if (!existing.customConfigSnapshot) {
        existing.customConfigSnapshot = {}
      }
      if (!existing.inheritMode) {
        existing.inheritMode = {
          analysisStrategy: isRoot ? 'broadcast' : 'inherit',
          namingPattern: isRoot ? 'broadcast' : 'inherit',
          namingTemplate: isRoot ? 'broadcast' : 'inherit'
        }
      }

      if (updates.analysisStrategy_suggestion !== undefined) {
        existing.analysisStrategy_suggestion = updates.analysisStrategy_suggestion
      }

      if (updates.namingPattern_suggestion !== undefined) {
        existing.namingPattern_suggestion = updates.namingPattern_suggestion
      }

      if (updates.namingPattern !== undefined) {
        const trimmedPattern = updates.namingPattern.trim()
        existing.namingPattern = trimmedPattern
          ? validateAndNormalizeNamingPattern(trimmedPattern)
          : ''
        existing.customConfigSnapshot.namingPattern = existing.namingPattern
        // 用户手动编辑内容时，如果未显式指定继承模式且当前为继承模式，自动设为仅当前生效
        if (
          !isRoot &&
          existing.inheritMode.namingPattern === 'inherit' &&
          !updates.inheritMode?.namingPattern
        ) {
          existing.inheritMode.namingPattern = 'current_only'
        }
      }

      if (updates.analysisStrategy !== undefined) {
        existing.analysisStrategy = updates.analysisStrategy
        existing.customConfigSnapshot.analysisStrategy = updates.analysisStrategy
        // 用户手动编辑内容时，如果未显式指定继承模式且当前为继承模式，自动设为仅当前生效
        if (
          !isRoot &&
          existing.inheritMode.analysisStrategy === 'inherit' &&
          !updates.inheritMode?.analysisStrategy
        ) {
          existing.inheritMode.analysisStrategy = 'current_only'
        }
      }

      if (updates.namingTemplate !== undefined) {
        existing.namingTemplate = updates.namingTemplate
        existing.customConfigSnapshot.namingTemplate = updates.namingTemplate
        // 用户手动编辑内容时，如果未显式指定继承模式且当前为继承模式，自动设为仅当前生效
        if (
          !isRoot &&
          existing.inheritMode.namingTemplate === 'inherit' &&
          !updates.inheritMode?.namingTemplate
        ) {
          existing.inheritMode.namingTemplate = 'current_only'
        }
      }

      if (updates.inheritMode !== undefined) {
        existing.inheritMode = {
          ...existing.inheritMode,
          ...updates.inheritMode
        }
      }

      await this.saveContextAnalysis(directoryPath, existing)
      logger.debug(
        LogCategory.DIRECTORY_CONTEXT,
        `目录上下文分析字段已更新: ${directoryPath}`,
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
          .prepare(
            `SELECT path, bound_workflow_id, workspace_config FROM workspaces`
          )
          .all() as Array<{
          path: string
          bound_workflow_id?: string | null
          workspace_config?: string | null
        }>

        const matchedWsRows = wsRows
          .filter(
            w =>
              w.path &&
              (isPathEqual(w.path, directoryPath) || isSubPath(w.path, directoryPath))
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
      const ancestors = this.findAncestorDirectories(directoryPath)
      const isRoot = !ancestors.length
      const defaultMode: ConfigInheritMode = isRoot ? 'broadcast' : 'inherit'

      const current: DirectoryContextAnalysis = storedCurrent || {
        directoryPath,
        fileTypeDistribution: {},
        recommendedTags: {},
        specialFiles: [],
        description: '',
        namingPattern: '',
        analysisStrategy: '',
        namingTemplate: '',
        analysisStrategy_suggestion: '',
        namingPattern_suggestion: '',
        inheritMode: {
          analysisStrategy: defaultMode,
          namingPattern: defaultMode,
          namingTemplate: defaultMode
        },
        confidence: 1.0,
        analyzedAt: new Date()
      }

      const inheritMode: {
        analysisStrategy: ConfigInheritMode
        namingPattern: ConfigInheritMode
        namingTemplate: ConfigInheritMode
      } = {
        analysisStrategy: defaultMode,
        namingPattern: defaultMode,
        namingTemplate: defaultMode,
        ...(current.inheritMode || {})
      }

      // 判断当前目录在非 inherit 模式下是否曾被用户显式自定义配置（包括显式清空为空串）
      const hasExplicitCustomPattern = Boolean(
        (current.customConfigSnapshot && 'namingPattern' in current.customConfigSnapshot) ||
        (current.namingPattern && current.namingPattern.trim().length > 0)
      )
      const hasExplicitCustomTemplate = Boolean(
        (current.customConfigSnapshot && 'namingTemplate' in current.customConfigSnapshot) ||
        (current.namingTemplate && current.namingTemplate.trim().length > 0)
      )

      const effective: DirectoryContextAnalysis = {
        ...current,
        inheritMode,
        inheritedFrom: {}
      }

      // 切回 inherit 模式时，清空本节点残留的旧值以便完全由祖先继承或工作流兜底决定
      if (!isRoot) {
        if (inheritMode.analysisStrategy === 'inherit') {
          effective.analysisStrategy = ''
        }
        if (inheritMode.namingPattern === 'inherit') {
          effective.namingPattern = ''
        }
        if (inheritMode.namingTemplate === 'inherit') {
          effective.namingTemplate = ''
        }
      }

      // 跟踪各字段是否已在祖先链中命中广播源，或被某级祖先的 current_only 显式阻断
      const resolved = {
        analysisStrategy: isRoot || inheritMode.analysisStrategy !== 'inherit',
        namingPattern: isRoot || inheritMode.namingPattern !== 'inherit',
        namingTemplate: isRoot || inheritMode.namingTemplate !== 'inherit'
      }
      const blockedByAncestor = {
        analysisStrategy: false,
        namingPattern: false,
        namingTemplate: false
      }

      // 自底向上遍历祖先目录：
      // - 遇 current_only：立即阻断该字段继续上溯（禁止祖父 broadcast 穿透）
      // - 遇 broadcast：若祖先有有效值（或对 namingTemplate 显式设置了空串）则命中继承并停止
      // - 遇 inherit：透传，继续上溯更远祖先
      if (!resolved.analysisStrategy || !resolved.namingPattern || !resolved.namingTemplate) {
        for (const ancestorPath of ancestors) {
          if (resolved.analysisStrategy && resolved.namingPattern && resolved.namingTemplate) {
            break
          }

          const ancestorContext = await this.getDirectoryContext(ancestorPath)
          if (!ancestorContext) continue

          const isAncestorRoot = !this.findAncestorDirectories(ancestorPath).length
          const ancestorDefaultMode: ConfigInheritMode = isAncestorRoot ? 'broadcast' : 'inherit'
          const ancestorMode: {
            analysisStrategy: ConfigInheritMode
            namingPattern: ConfigInheritMode
            namingTemplate: ConfigInheritMode
          } = {
            analysisStrategy: ancestorDefaultMode,
            namingPattern: ancestorDefaultMode,
            namingTemplate: ancestorDefaultMode,
            ...(ancestorContext.inheritMode || {})
          }

          // 1. AI 分析策略
          if (!resolved.analysisStrategy) {
            if (ancestorMode.analysisStrategy === 'current_only') {
              blockedByAncestor.analysisStrategy = true
              resolved.analysisStrategy = true
            } else if (
              ancestorMode.analysisStrategy === 'broadcast' &&
              ancestorContext.analysisStrategy?.trim()
            ) {
              effective.analysisStrategy = ancestorContext.analysisStrategy
              effective.inheritedFrom!.analysisStrategy = ancestorPath
              resolved.analysisStrategy = true
            }
          }

          // 2. 智能文件名格式
          if (!resolved.namingPattern) {
            if (ancestorMode.namingPattern === 'current_only') {
              blockedByAncestor.namingPattern = true
              resolved.namingPattern = true
            } else if (
              ancestorMode.namingPattern === 'broadcast' &&
              ancestorContext.namingPattern?.trim()
            ) {
              effective.namingPattern = ancestorContext.namingPattern
              effective.inheritedFrom!.namingPattern = ancestorPath
              resolved.namingPattern = true
            }
          }

          // 3. 智能文件名附加属性（仅在祖先为 broadcast 且非空，或祖先显式配置了空模板时才命中；严禁把未配置的空串 '' 当成命中截断祖父广播）
          if (!resolved.namingTemplate) {
            if (ancestorMode.namingTemplate === 'current_only') {
              blockedByAncestor.namingTemplate = true
              resolved.namingTemplate = true
            } else if (ancestorMode.namingTemplate === 'broadcast') {
              const ancestorHasExplicitTemplate = Boolean(
                ancestorContext.namingTemplate?.trim() ||
                (ancestorContext.customConfigSnapshot &&
                  'namingTemplate' in ancestorContext.customConfigSnapshot)
              )
              if (ancestorHasExplicitTemplate) {
                effective.namingTemplate = ancestorContext.namingTemplate || ''
                effective.inheritedFrom!.namingTemplate = ancestorPath
                resolved.namingTemplate = true
              }
            }
          }
        }
      }

      // 工作流规则兜底（严格排除 current_only 与被祖先 current_only 阻断的场景）：
      // - 子目录：仅 inherit 模式、未命中祖先广播且未被祖先 current_only 阻断时回退工作流
      // - 根目录：仅 broadcast 模式且用户未显式自定义该字段时回退工作流
      if (wfNaming) {
        const allowWorkflowPattern = isRoot
          ? inheritMode.namingPattern === 'broadcast' && !hasExplicitCustomPattern
          : inheritMode.namingPattern === 'inherit' &&
            !effective.inheritedFrom?.namingPattern &&
            !blockedByAncestor.namingPattern
        if (allowWorkflowPattern && !effective.namingPattern?.trim() && wfNaming.namingPattern) {
          effective.namingPattern = wfNaming.namingPattern
        }

        const allowWorkflowTemplate = isRoot
          ? inheritMode.namingTemplate === 'broadcast' && !hasExplicitCustomTemplate
          : inheritMode.namingTemplate === 'inherit' &&
            !effective.inheritedFrom?.namingTemplate &&
            !blockedByAncestor.namingTemplate
        if (allowWorkflowTemplate && !effective.namingTemplate?.trim() && wfNaming.namingTemplate) {
          effective.namingTemplate = wfNaming.namingTemplate
        }
      }

      // 若目录本身无落库记录，且祖先继承与工作流兜底均未产生任何有效配置，则返回 null
      if (!storedCurrent) {
        const hasAnyEffectiveValue = Boolean(
          effective.analysisStrategy?.trim() ||
            effective.namingPattern?.trim() ||
            effective.namingTemplate?.trim() ||
            effective.inheritedFrom?.analysisStrategy ||
            effective.inheritedFrom?.namingPattern ||
            effective.inheritedFrom?.namingTemplate
        )
        if (!hasAnyEffectiveValue) {
          return null
        }
      }

      return effective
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
   * 将目录（及其继承生效的）命名模板批量应用到该目录下所有已分析文件的 smart_name
   */
  async applyNamingTemplateToDirectoryFiles(
    directoryPath: string
  ): Promise<{ updatedCount: number; totalCount: number; success: boolean }> {
    try {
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

      // 查询所有已分析的文件
      const rows = this.db
        .prepare(
          `
          SELECT 
            wf.id, wf.file_fingerprint, wf.path, wf.name, f.smart_name, f.extension, f.author, f.language, f.size,
            wf.created_at, wf.modified_at,
            fc.quality_score, fc.meta, f.raw_smart_name
          FROM workspace_files wf
          JOIN files f ON wf.file_fingerprint = f.file_fingerprint
          LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
          WHERE wf.is_analyzed = 1
        `
        )
        .all() as any[]

      // 根据当前目录附加属性的继承模式筛选目标文件：
      // 1. current_only（仅当前生效）：严格仅处理直接位于当前目录下的文件，排除所有子目录下的文件
      // 2. broadcast（应用到子目录） / inherit（继承父级）：处理当前目录下直属文件，以及子目录中继承了该模板的文件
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
            // 严格遵守多层级边界：仅处理实际继承自当前目录（或当当前目录本身为 inherit 时共享同一继承源）的子目录，
            // 严禁穿透中间 current_only 或自定义 broadcast 边界误覆盖子孙目录文件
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
