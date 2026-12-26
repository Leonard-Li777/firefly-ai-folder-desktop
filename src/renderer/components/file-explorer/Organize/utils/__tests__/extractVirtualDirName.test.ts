import { describe, it, expect } from 'vitest'
import { extractVirtualDirName, parseStrategyToTree } from '../helpers'

describe('extractVirtualDirName & parseStrategyToTree 方案命名与树形结构解析', () => {
  it('应当正确提取中文冒号格式的虚拟目录名称，并返回纯净策略内容', () => {
    const raw = `虚拟目录名称：研发设计素材
- 研发项目
  - 核心架构
  - 前端设计
- 素材资源
  - 图标库
  - 规范文档`

    const result = extractVirtualDirName(raw)
    expect(result.name).toBe('研发设计素材')
    expect(result.cleanStrategy).toBe(`- 研发项目
  - 核心架构
  - 前端设计
- 素材资源
  - 图标库
  - 规范文档`)
  })

  it('应当正确提取 Markdown 标题和英文冒号的方案名称', () => {
    const raw = `### 虚拟目录名: 财务2025归档
- 财务文档
  - 报销凭证
  - 审计报表`

    const result = extractVirtualDirName(raw)
    expect(result.name).toBe('财务2025归档')
    expect(result.cleanStrategy).toBe(`- 财务文档
  - 报销凭证
  - 审计报表`)
  })

  it('应当支持提取被 Markdown 代码块包裹的内容并提取首行名称', () => {
    const raw = `好的，为您规划了以下方案：
\`\`\`markdown
虚拟目录名称：办公综合
- 办公综合
  - 行政人事
  - 财务法务
\`\`\`
希望对您有帮助！`

    const result = extractVirtualDirName(raw)
    expect(result.name).toBe('办公综合')
    expect(result.cleanStrategy).toBe(`- 办公综合
  - 行政人事
  - 财务法务`)
  })

  it('未提供虚拟目录名称前缀时应当平稳降级，name 为 undefined 且返回原始正文', () => {
    const raw = `- 个人文档
  - 读书笔记
  - 旅行照片`

    const result = extractVirtualDirName(raw)
    expect(result.name).toBeUndefined()
    expect(result.cleanStrategy).toBe(raw)
  })

  it('parseStrategyToTree 应当直接支持无同名根目录的多个并列分类大类', () => {
    const raw = `虚拟目录名称：办公综合
- 行政人事
  - 考勤管理
- 财务法务
  - 报销凭证`

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    expect(tree?.length).toBe(2)
    expect(tree?.map(s => s.name)).toEqual(['行政人事', '财务法务'])
    expect(tree?.[0].subdirectories.map(s => s.name)).toEqual(['考勤管理'])
    expect(tree?.[1].subdirectories.map(s => s.name)).toEqual(['报销凭证'])
  })

  it('parseStrategyToTree 自愈防腐：若外部模型仍输出了与虚拟目录同名的唯一单根，自动解套剥离该冗余根节点', () => {
    const raw = `虚拟目录名称：设计资料
- 设计资料
  - UI原型
  - 图标资产`

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    // 自动剥离冗余的“设计资料”单根，将“UI原型”与“图标资产”提升为顶层目录
    expect(tree?.length).toBe(2)
    expect(tree?.map(s => s.name)).toEqual(['UI原型', '图标资产'])
  })

  it('parseStrategyToTree 正常单根保留：若单根目录与虚拟目录名称不一致，保留原样不误解套', () => {
    const raw = `虚拟目录名称：综合工作区
- 核心系统
  - 用户中心
  - 订单中心`

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    expect(tree?.length).toBe(1)
    expect(tree?.[0].name).toBe('核心系统')
    expect(tree?.[0].subdirectories.map(s => s.name)).toEqual(['用户中心', '订单中心'])
  })

  it('parseStrategyToTree 修复验证：首行无制表符的根目录名紧随制表树形时不应被误跳过过滤', () => {
    const raw = `我的核心项目
├── 前端工程
│   └── 页面组件
└── 后端服务
    └── 接口服务`

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    expect(tree?.length).toBe(1)
    expect(tree?.[0].name).toBe('我的核心项目')
    expect(tree?.[0].subdirectories.length).toBe(2)
    expect(tree?.[0].subdirectories.map(s => s.name)).toEqual(['前端工程', '后端服务'])
  })

  it('parseStrategyToTree 应该过滤占位符根目录并剔除误输出的具体文件名节点', () => {
    const raw = `{目录}
  {目录}
  ├── Tools
  │   ├── SystemTools
  │   │   └──迅雷下载器_2026-08-25.lnk
  │   ├── Forms
  │   │   └──主体 (21).lnk
  │   ├── Visuals
  │   │   └──浏览器内嵌 HTML 代码与布局示意图.gif
  │   ├──TechnicalDocs
  │   │   └──JS Promise 解析规则图解.png
  │   ├──FileForms
  │3.    Docker构建命令分析.bat`

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    // 根目录应为 Tools，占位符 {目录} 被剔除
    expect(tree?.length).toBe(1)
    expect(tree?.[0].name).toBe('Tools')
    // 子目录应为纯文件夹，所有 .lnk / .gif / .png / .bat 文件均被剔除
    const subNames = tree?.[0].subdirectories.map(s => s.name)
    expect(subNames).toEqual(['SystemTools', 'Forms', 'Visuals', 'TechnicalDocs', 'FileForms'])
    // 验证子目录下没有挂载文件
    for (const sub of tree?.[0].subdirectories || []) {
      expect(sub.subdirectories.length).toBe(0)
    }
  })
  it('应当正确提取英文 Virtual directory name 前缀并解析无列表符缩进目录树', () => {
    const raw = `Virtual directory name: AssetMap

Shortcuts
  Browser and System
Text Configs
  Network and Project
Images
  Photos and Icons
Videos
  Tutorials
Documents
  Forms and Guides
Data and Interface
  Charts and Screenshots
Learning Materials
  Language and Prompts`

    const result = extractVirtualDirName(raw)
    expect(result.name).toBe('AssetMap')
    expect(result.cleanStrategy.startsWith('Shortcuts')).toBe(true)

    const tree = parseStrategyToTree(raw)
    expect(tree).not.toBeNull()
    expect(tree?.map(n => n.name)).toEqual([
      'Shortcuts',
      'Text Configs',
      'Images',
      'Videos',
      'Documents',
      'Data and Interface',
      'Learning Materials'
    ])
    expect(tree?.[0].subdirectories.map(n => n.name)).toEqual(['Browser and System'])
    expect(tree?.[6].subdirectories.map(n => n.name)).toEqual(['Language and Prompts'])
  })

  it('应当支持全部非中英文界面语言前缀、Markdown 加粗/括号/法文不间断空格格式', () => {
    const cases: Array<[string, string]> = [
      ['**Virtual Directory Name**: AssetMap\n- Docs', 'AssetMap'],
      ['**[Virtual directory name: WorkHub]**\n- Docs', 'WorkHub'],
      ['### 【虚拟目录名：Asset_Map】\n- Docs', 'Asset_Map'],
      ['_Virtual directory name: AssetMap_\n- Docs', 'AssetMap'],
      ["Virtual directory name: Bob's Files\n- Docs", "Bob's Files"],
      ['### Virtual Folder Name: DesignKit\n- Assets', 'DesignKit'],
      ['仮想ディレクトリ名: 年次計画\n- 戦略', '年次計画'],
      ['가상 디렉터리 이름: 연간 계획\n- 전략', '연간 계획'],
      ['Name des virtuellen Verzeichnisses: Jahresplanung\n- Projekte', 'Jahresplanung'],
      ['Nom du répertoire virtuel\u00A0: Planification\n- Projets', 'Planification'],
      ['Nombre del directorio virtual: Planificación\n- Proyectos', 'Planificación'],
      ['Nome do diretório virtual: Planeamento\n- Projetos', 'Planeamento'],
      ['Имя виртуального каталога: Планирование\n- Проекты', 'Планирование'],
      ['اسم الدليل الظاهري: التخطيط السنوي\n- مشاريع', 'التخطيط السنوي']
    ]

    for (const [raw, expectedName] of cases) {
      const result = extractVirtualDirName(raw)
      expect(result.name).toBe(expectedName)
      expect(result.cleanStrategy).toMatch(/^- /)
    }
  })

  it('仅含虚拟目录名称首行而无目录树正文时，parseStrategyToTree 应返回 null 而不误判为文件夹', () => {
    expect(parseStrategyToTree('Virtual directory name: AssetMap')).toBeNull()
    expect(extractVirtualDirName('Virtual directory name: __\n- Docs').name).toBeUndefined()
  })
})
