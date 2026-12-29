/**
 * 拼音检索查询规划器 (Pinyin Query Planner)
 *
 * 设计文档：docs/specs/pinyin-forward-index-redesign-spec.md §5.1
 * （取代 10-18「PinyinQueryExpander」逆向展开方案——封闭词表已被正排索引取代）
 *
 * 核心职责（查询侧只做分类与匹配，不做任何拼音→中文翻译）：
 * 1. 判定输入是否走拼音路（四重熔断闸，与词库无关的分类逻辑，从 10-18 继承）；
 * 2. 产出拼音匹配 token 集，供 files_pinyin_fts 直接 MATCH：
 *    - len >= 3 → trigram 子串匹配（全拼与首字母缩写通用）；
 *    - len == 2 → 独立双字词精确匹配（索引侧同词 run 存为首尾补空格的独立 token，
 *      故 " cw " 只命中独立成词的「财务」，句子内部缩写仍受 >=3 约束——已裁决边界）；
 *    - len < 2  → 丢弃（ai/db/js 类双字母无意义匹配）；
 * 3. 纯拼音查询（isPinyin）时调用方跳过向量路：拼音串送入中文 CLIP 无语义。
 *
 * 召回后的候选校验与中文词回填由 HybridSearchArbiter.verifyPinyinCandidates 承担
 * （复用 pinyin-text.ts 同一构造器，音节边界对齐硬约束）。
 */

const CJK_CHAR_RE = /[\u4e00-\u9fa5]/

/**
 * 汉语拼音首字母集合中绝对不可能出现的字母（所有汉字的拼音首字母仅落在 a-z 去除 i/u/v 的 23 个字母中）。
 * 若某个分段包含 i/u/v 且无法切分为标准普通话拼音音节序列，则在数学上既不可能是全拼，也不可能是首字母缩写。
 */
const IMPOSSIBLE_PINYIN_INITIAL_RE = /[iuv]/

/**
 * 英文单词特征（用于多词短语下识别不含 i/u/v 的常见英文词，如 old/red/dark/sales/report/new/year/cat/photo/only）：
 * - 非首字符含元音 a/e/o（多词短语的分段若含非首位 a/e/o 且切不成合法拼音，绝大多数为英文词，如 red/bad/dark/mode/cat/new/year/sales/report；
 *   注：单字实时输入前缀如 baog/caiw 不进入多词闸 4，不受本规则影响）
 * - 或命中不含 i/u/v 且无非首位 a/e/o 的常见高频英文短词集合（精确表驱动，不误杀 aly/alk/asj/algs/albb/asjg/aqjc 等中文零声母首字母缩写）
 */
const NON_INITIAL_AEO_RE = /[aeo]/
const COMMON_SHORT_ENGLISH_WORDS = new Set([
  'old',
  'all',
  'end',
  'add',
  'art',
  'act',
  'ask',
  'off',
  'err',
  'arm',
  'app',
  'egg',
  'owl',
  'own',
  'opt',
  'oak',
  'elf',
  'elk',
  'ash',
  'amp',
  'ant',
  'apt',
  'arc',
  'any',
  'and',
  'only',
  'army',
  'ally',
  'angry',
  'arts',
  'acts',
  'ends',
  'adds',
  'olds',
  'offs',
  'apps',
  'arms',
  'arch',
  'etch',
  'env',
  'envs',
  'envy',
  'edgy',
  'fly',
  'sky',
  'gym',
  'dry',
  'try',
  'cry',
  'fry',
  'shy',
  'spy',
  'why'
])

function isLikelyEnglishWordSegment(seg: string, isTrailingSegment = false): boolean {
  if (seg.length < 2 || isValidPinyinSequence(seg)) return false
  // 尾段实时输入前缀豁免：长度 >= 4 的合法拼音前缀（如 "caiwu baog"）或高确定性 3 字母声母+o 前缀（zho/cho/sho）
  if (
    isTrailingSegment &&
    ((seg.length >= 4 && isValidPinyinPrefix(seg)) || /^(?:zh|ch|sh)o$/.test(seg))
  ) {
    return false
  }
  // 豁免含 lv/nv 的合法拼音+缩写组合（如 lvy 旅游、nvz 女装、gzlv 贵州旅游），避免其中的 v 误判为英文特征
  const strippedForIuv = seg.replace(/lv|nv/g, '')
  if (IMPOSSIBLE_PINYIN_INITIAL_RE.test(strippedForIuv)) return true
  if (NON_INITIAL_AEO_RE.test(seg.slice(1))) return true
  if (COMMON_SHORT_ENGLISH_WORDS.has(seg)) return true
  return false
}

/**
 * 标准普通话合法拼音无调音节表（含输入法常用 v 替代 ü 的 lv/nv/lve/nve）
 * 用于多词查询下的英文短语识别，避免 "young man portrait" 类英文短语被拆分后 OR 召回拼音索引
 */
const VALID_PINYIN_SYLLABLES = new Set<string>([
  'a',
  'ai',
  'an',
  'ang',
  'ao',
  'ba',
  'bai',
  'ban',
  'bang',
  'bao',
  'bei',
  'ben',
  'beng',
  'bi',
  'bian',
  'biao',
  'bie',
  'bin',
  'bing',
  'bo',
  'bu',
  'ca',
  'cai',
  'can',
  'cang',
  'cao',
  'ce',
  'cen',
  'ceng',
  'cha',
  'chai',
  'chan',
  'chang',
  'chao',
  'che',
  'chen',
  'cheng',
  'chi',
  'chong',
  'chou',
  'chu',
  'chua',
  'chuai',
  'chuan',
  'chuang',
  'chui',
  'chun',
  'chuo',
  'ci',
  'cong',
  'cou',
  'cu',
  'cuan',
  'cui',
  'cun',
  'cuo',
  'da',
  'dai',
  'dan',
  'dang',
  'dao',
  'de',
  'dei',
  'den',
  'deng',
  'di',
  'dia',
  'dian',
  'diao',
  'die',
  'ding',
  'diu',
  'dong',
  'dou',
  'du',
  'duan',
  'dui',
  'dun',
  'duo',
  'e',
  'ei',
  'en',
  'eng',
  'er',
  'fa',
  'fan',
  'fang',
  'fei',
  'fen',
  'feng',
  'fiao',
  'fo',
  'fou',
  'fu',
  'ga',
  'gai',
  'gan',
  'gang',
  'gao',
  'ge',
  'gei',
  'gen',
  'geng',
  'gong',
  'gou',
  'gu',
  'gua',
  'guai',
  'guan',
  'guang',
  'gui',
  'gun',
  'guo',
  'ha',
  'hai',
  'han',
  'hang',
  'hao',
  'he',
  'hei',
  'hen',
  'heng',
  'hong',
  'hou',
  'hu',
  'hua',
  'huai',
  'huan',
  'huang',
  'hui',
  'hun',
  'huo',
  'ji',
  'jia',
  'jian',
  'jiang',
  'jiao',
  'jie',
  'jin',
  'jing',
  'jiong',
  'jiu',
  'ju',
  'juan',
  'jue',
  'jun',
  'ka',
  'kai',
  'kan',
  'kang',
  'kao',
  'ke',
  'kei',
  'ken',
  'keng',
  'kong',
  'kou',
  'ku',
  'kua',
  'kuai',
  'kuan',
  'kuang',
  'kui',
  'kun',
  'kuo',
  'la',
  'lai',
  'lan',
  'lang',
  'lao',
  'le',
  'lei',
  'leng',
  'li',
  'lia',
  'lian',
  'liang',
  'liao',
  'lie',
  'lin',
  'ling',
  'liu',
  'lo',
  'long',
  'lou',
  'lu',
  'luan',
  'lue',
  'lun',
  'luo',
  'lv',
  'lve',
  'ma',
  'mai',
  'man',
  'mang',
  'mao',
  'me',
  'mei',
  'men',
  'meng',
  'mi',
  'mian',
  'miao',
  'mie',
  'min',
  'ming',
  'miu',
  'mo',
  'mou',
  'mu',
  'na',
  'nai',
  'nan',
  'nang',
  'nao',
  'ne',
  'nei',
  'nen',
  'neng',
  'ni',
  'nian',
  'niang',
  'niao',
  'nie',
  'nin',
  'ning',
  'niu',
  'nong',
  'nou',
  'nu',
  'nuan',
  'nue',
  'nun',
  'nuo',
  'nv',
  'nve',
  'o',
  'ou',
  'pa',
  'pai',
  'pan',
  'pang',
  'pao',
  'pei',
  'pen',
  'peng',
  'pi',
  'pian',
  'piao',
  'pie',
  'pin',
  'ping',
  'po',
  'pou',
  'pu',
  'qi',
  'qia',
  'qian',
  'qiang',
  'qiao',
  'qie',
  'qin',
  'qing',
  'qiong',
  'qiu',
  'qu',
  'quan',
  'que',
  'qun',
  'ran',
  'rang',
  'rao',
  're',
  'ren',
  'reng',
  'ri',
  'rong',
  'rou',
  'ru',
  'rua',
  'ruan',
  'rui',
  'run',
  'ruo',
  'sa',
  'sai',
  'san',
  'sang',
  'sao',
  'se',
  'sen',
  'seng',
  'sha',
  'shai',
  'shan',
  'shang',
  'shao',
  'she',
  'shei',
  'shen',
  'sheng',
  'shi',
  'shou',
  'shu',
  'shua',
  'shuai',
  'shuan',
  'shuang',
  'shui',
  'shun',
  'shuo',
  'si',
  'song',
  'sou',
  'su',
  'suan',
  'sui',
  'sun',
  'suo',
  'ta',
  'tai',
  'tan',
  'tang',
  'tao',
  'te',
  'tei',
  'teng',
  'ti',
  'tian',
  'tiao',
  'tie',
  'ting',
  'tong',
  'tou',
  'tu',
  'tuan',
  'tui',
  'tun',
  'tuo',
  'wa',
  'wai',
  'wan',
  'wang',
  'wei',
  'wen',
  'weng',
  'wo',
  'wu',
  'xi',
  'xia',
  'xian',
  'xiang',
  'xiao',
  'xie',
  'xin',
  'xing',
  'xiong',
  'xiu',
  'xu',
  'xuan',
  'xue',
  'xun',
  'ya',
  'yan',
  'yang',
  'yao',
  'ye',
  'yi',
  'yin',
  'ying',
  'yo',
  'yong',
  'you',
  'yu',
  'yuan',
  'yue',
  'yun',
  'za',
  'zai',
  'zan',
  'zang',
  'zao',
  'ze',
  'zei',
  'zen',
  'zeng',
  'zha',
  'zhai',
  'zhan',
  'zhang',
  'zhao',
  'zhe',
  'zhei',
  'zhen',
  'zheng',
  'zhi',
  'zhong',
  'zhou',
  'zhu',
  'zhua',
  'zhuai',
  'zhuan',
  'zhuang',
  'zhui',
  'zhun',
  'zhuo',
  'zi',
  'zong',
  'zou',
  'zu',
  'zuan',
  'zui',
  'zun',
  'zuo'
])

/**
 * 判定当前语言设置是否为中文（仅 zh* 语言允许激活拼音检索与拼音匹配）
 */
export function isChineseLanguage(language?: string | null): boolean {
  return (language ?? '').trim().toLowerCase().startsWith('zh')
}

/**
 * 所有合法标准普通话音节的前缀集合（用于多词实时输入尾段前缀判定，如 "caiwu baog"）
 */
const VALID_PINYIN_PREFIXES = (() => {
  const prefixes = new Set<string>()
  for (const syl of VALID_PINYIN_SYLLABLES) {
    for (let i = 1; i <= syl.length; i++) {
      prefixes.add(syl.slice(0, i))
    }
  }
  return prefixes
})()

/**
 * 判定纯小写字母串是否为合法标准普通话拼音序列的完整前缀（最后一个音节可未敲完）
 */
function isValidPinyinPrefix(token: string): boolean {
  const s = (token || '').toLowerCase()
  const n = s.length
  if (n === 0) return false
  const dp = new Uint8Array(n + 1)
  dp[0] = 1
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue
    const maxLen = Math.min(6, n - i)
    for (let len = 1; len <= maxLen; len++) {
      const sub = s.slice(i, i + len)
      if (VALID_PINYIN_SYLLABLES.has(sub)) {
        dp[i + len] = 1
      } else if (i + len === n && VALID_PINYIN_PREFIXES.has(sub)) {
        return true
      }
    }
  }
  return dp[n] === 1
}

/**
 * 判定纯小写字母串是否可完整切分为一个或多个合法标准普通话拼音音节（O(n) 动态规划）
 */
export function isValidPinyinSequence(token: string): boolean {
  const s = (token || '').toLowerCase()
  const n = s.length
  if (n === 0) return false
  const dp = new Uint8Array(n + 1)
  dp[0] = 1
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue
    const maxLen = Math.min(6, n - i)
    for (let len = 1; len <= maxLen; len++) {
      if (VALID_PINYIN_SYLLABLES.has(s.slice(i, i + len))) {
        dp[i + len] = 1
      }
    }
  }
  return dp[n] === 1
}

/**
 * 常见高频英文保留词 / 技术术语白名单
 * 命中此名单的纯字母词严格豁免拼音路，保障英文原生检索体验
 */
export const RESERVED_ENGLISH_WORDS = new Set([
  'song',
  'long',
  'fan',
  'pin',
  'bin',
  'men',
  'can',
  'pan',
  'lan',
  'run',
  'die',
  'app',
  'api',
  'doc',
  'git',
  'hub',
  'dev',
  'src',
  'web',
  'log',
  'tag',
  'key',
  'url',
  'uri',
  'sql',
  'css',
  'npm',
  'mac',
  'win',
  'zip',
  'tar',
  'pdf',
  'png',
  'jpg',
  'wav',
  'mp3',
  'mp4',
  'txt',
  'vue',
  'bot',
  'pro',
  'sub',
  'pub',
  'raw',
  'net',
  'com',
  'org',
  'box',
  'top',
  'fit',
  'tab',
  'set',
  'get',
  'put'
])

/** PinyinQueryPlanner.plan 的可选上下文 */
export interface PinyinQueryPlanOptions {
  /** 当前界面语言（如 zh-CN / zh-TW / en-US）。显式传入且非中文时直接禁用拼音路 */
  language?: string
}

/** 拼音检索计划（查询分类产物；不含任何中文候选词——中文词由索引侧召回后校验回填） */
export interface PinyinQueryPlan {
  /** 原始用户输入词（已 trim，如 "khxs" / "ke huan xiao shuo"） */
  rawKeyword: string
  /** 是否判定为拼音查询（过四闸）——是则并入 files_pinyin_fts 召回路 */
  isPinyin: boolean
  /** 拼音匹配 token 集（去重；len>=2；含合并紧凑串与各分段） */
  pinyinTokens: string[]
}

/** 非拼音查询的空计划（汉字短路 / 保留词豁免 / 无有效 token 时返回） */
function nativePlan(rawKeyword: string): PinyinQueryPlan {
  return { rawKeyword, isPinyin: false, pinyinTokens: [] }
}

export class PinyinQueryPlanner {
  private static instance: PinyinQueryPlanner | null = null

  private constructor() {
    // 无内存词库：正排索引取代封闭词表，规划器是无状态纯函数容器
  }

  public static getInstance(): PinyinQueryPlanner {
    if (!PinyinQueryPlanner.instance) {
      PinyinQueryPlanner.instance = new PinyinQueryPlanner()
    }
    return PinyinQueryPlanner.instance
  }

  /**
   * 对检索词执行查询分类与拼音 token 生成（语言门禁 + 四重熔断闸）：
   * - 闸 0：显式传入非中文语言（!isChineseLanguage(language)）→ 直接关闭拼音路；
   * - 闸 1：含汉字 → 即时短路，100% 原生中文检索；
   * - 闸 2：清洗后命中 RESERVED_ENGLISH_WORDS → 豁免，保持英文原生检索；
   * - 闸 3：token 长度门禁——>=3 子串匹配 / ==2 独立词精确匹配 / <2 丢弃；
   * - 闸 4：多词空白 → 先拦截含明显非拼音英文词的多词短语（如 "young man portrait"），
   *         再输出 {合并紧凑串} ∪ {各分段}（兼容「ke huan xiao shuo」键入习惯）。
   */
  public plan(rawQuery: string, options?: PinyinQueryPlanOptions): PinyinQueryPlan {
    const rawKeyword = (rawQuery || '').trim()
    if (!rawKeyword) return nativePlan('')

    // 闸 0：仅当前语言设置为中文（zh*）时允许激活拼音路；非中文语言严格关闭
    if (options?.language !== undefined && !isChineseLanguage(options.language)) {
      return nativePlan(rawKeyword)
    }

    // 熔断闸 1：若包含汉字，即时短路退出，100% 保持原生中文检索
    if (CJK_CHAR_RE.test(rawKeyword)) {
      return nativePlan(rawKeyword)
    }

    // 清洗空白与特殊分隔符，生成紧凑小写字母串
    const compactAlpha = rawKeyword.toLowerCase().replace(/[^a-z]/g, '')
    if (!compactAlpha) return nativePlan(rawKeyword)

    // 熔断闸 2：英文保留词/科技词白名单豁免
    if (RESERVED_ENGLISH_WORDS.has(compactAlpha)) {
      return nativePlan(rawKeyword)
    }

    // 熔断闸 4：多词空白自适应——先执行多词英文保护，再产出合并紧凑串 + 各分段（OR 语义）
    const segments = rawKeyword
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter(Boolean)
    if (segments.length >= 2) {
      const lastSegIdx = segments.length - 1
      const hasLikelyEnglishWord = segments.some(
        (seg, idx) => seg.length >= 2 && isLikelyEnglishWordSegment(seg, idx === lastSegIdx)
      )
      const longSegments = segments.filter(seg => seg.length >= 2)
      const allReservedEnglish =
        longSegments.length > 0 && longSegments.every(seg => RESERVED_ENGLISH_WORDS.has(seg))
      if (hasLikelyEnglishWord || allReservedEnglish) {
        return nativePlan(rawKeyword)
      }
    }
    const tokenSet = new Set<string>([compactAlpha, ...segments])

    // 熔断闸 3：长度门禁（2 字符仅独立词精确匹配，由索引侧首尾补空格约定支撑）
    const pinyinTokens = Array.from(tokenSet).filter(t => t.length >= 2)
    if (pinyinTokens.length === 0) {
      return nativePlan(rawKeyword)
    }

    return { rawKeyword, isPinyin: true, pinyinTokens }
  }
}
