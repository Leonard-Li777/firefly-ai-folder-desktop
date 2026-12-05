/**
 * TTS 预置音色名称与描述多语言展示适配器 (仅限前端渲染层调用)
 * apps/desktop/src/renderer/constants/tts-voice-i18n.ts
 *
 * 设计要点：
 * 1. 严格遵守 VoerkaI18n 构建期静态字面量提取铁律：所有 51 个预置音色的显示名与描述均以静态 `t('...')` 写在 switch 分支中，
 *    确保 `voerkai18n extract` 能够完整扫描录入字典（constants 命名空间），且每次渲染 O(1) 动态求值，切换语言即时生效。
 * 2. 兼容 MOSS-TTS（curated id）与 M5-TTS（voice_m5_* id）：均统一映射至策展标准 displayName/desc，按标准文案精确匹配。
 * 3. 用户自定义克隆音色（isCustom === true）直接原样透传，不做翻译覆盖。
 * 4. 仅用于 Egress UI 展示与搜索匹配；底层播放/磁盘缓存键仍保持规范内部 displayName，避免切换语言导致音频缓存失效。
 */

import { t as defaultT } from '@app/languages'
import type { VoiceMeta } from './tts-voices'

type TranslateFn = (key: string) => string

/**
 * 获取音色的本地化展示名
 */
export function getLocalizedVoiceDisplayName(
  voice?: Pick<VoiceMeta, 'displayName' | 'isCustom'> | null,
  translate?: TranslateFn
): string {
  if (!voice?.displayName) return ''
  if (voice.isCustom) return voice.displayName

  const t = translate ?? defaultT
  switch (voice.displayName) {
    case '云希':
      return t('云希')
    case '云野':
      return t('云野')
    case 'Donald Trump':
      return t('Donald Trump')
    case 'English Native Male':
      return t('English Native Male')
    case 'Japanese Daily':
      return t('Japanese Daily')
    case '功夫·斧头帮':
      return t('功夫·斧头帮')
    case '丁真':
      return t('丁真')
    case '东北大姐':
      return t('东北大姐')
    case '深度纪录片':
      return t('深度纪录片')
    case '经典玩梗':
      return t('经典玩梗')
    case '实干青年':
      return t('实干青年')
    case '卢本伟':
      return t('卢本伟')
    case '埃尔文团长':
      return t('埃尔文团长')
    case '雷军':
      return t('雷军')
    case '励志青年':
      return t('励志青年')
    case '嘉然':
      return t('嘉然')
    case '太乙真人':
      return t('太乙真人')
    case '奶龙':
      return t('奶龙')
    case '姜文':
      return t('姜文')
    case '孙笑川':
      return t('孙笑川')
    case '亮剑老兵':
      return t('亮剑老兵')
    case '温情导师':
      return t('温情导师')
    case '常凯申':
      return t('常凯申')
    case '马保国':
      return t('马保国')
    case 'Tim':
      return t('Tim')
    case '懒羊羊':
      return t('懒羊羊')
    case '情感独白':
      return t('情感独白')
    case '傲娇少女':
      return t('傲娇少女')
    case '新闻播报女':
      return t('新闻播报女')
    case '新闻播报男':
      return t('新闻播报男')
    case '热血动漫男声':
      return t('热血动漫男声')
    case '曼波':
      return t('曼波')
    case '激昂播报员':
      return t('激昂播报员')
    case '派蒙':
      return t('派蒙')
    case '流萤':
      return t('流萤')
    case '奶气萌娃':
      return t('奶气萌娃')
    case '朱美':
      return t('朱美')
    case '湾湾小何':
      return t('湾湾小何')
    case '猴哥':
      return t('猴哥')
    case 'Japanese Anime':
      return t('Japanese Anime')
    case '短视频解说':
      return t('短视频解说')
    case '符玄':
      return t('符玄')
    case '纳西妲':
      return t('纳西妲')
    case '李立宏':
      return t('李立宏')
    case '营销号女声':
      return t('营销号女声')
    case '蔡徐坤':
      return t('蔡徐坤')
    case '户外主播':
      return t('户外主播')
    case '顽皮少年':
      return t('顽皮少年')
    case '李云龙':
      return t('李云龙')
    case '钟离':
      return t('钟离')
    case '麦克阿瑟':
      return t('麦克阿瑟')
    default:
      return voice.displayName
  }
}

/**
 * 获取音色的本地化描述文本
 */
export function getLocalizedVoiceDesc(
  voice?: Pick<VoiceMeta, 'desc' | 'isCustom'> | null,
  translate?: TranslateFn
): string {
  if (!voice?.desc) return ''
  if (voice.isCustom) return voice.desc

  const t = translate ?? defaultT
  switch (voice.desc) {
    case 'Azure 旗舰质感·清亮播音男声':
      return t('Azure 旗舰质感·清亮播音男声')
    case 'Azure 旗舰质感·沉稳青年男声':
      return t('Azure 旗舰质感·沉稳青年男声')
    case 'Trump 官方原声旁白':
      return t('Trump 官方原声旁白')
    case '标准原生美语男声':
      return t('标准原生美语男声')
    case '日系生活日常温柔女声':
      return t('日系生活日常温柔女声')
    case '周星驰《功夫》名场面配音':
      return t('周星驰《功夫》名场面配音')
    case '纯真质朴原声男声':
      return t('纯真质朴原声男声')
    case '热情豪爽东北女声':
      return t('热情豪爽东北女声')
    case '深沉凝重历史解说男声':
      return t('深沉凝重历史解说男声')
    case '网络流行趣味原声':
      return t('网络流行趣味原声')
    case '朝气自信青年男声':
      return t('朝气自信青年男声')
    case '电竞主播激昂解说':
      return t('电竞主播激昂解说')
    case '进击的巨人 悲壮热血演讲':
      return t('进击的巨人 悲壮热血演讲')
    case '雷军 AI 原声配音':
      return t('雷军 AI 原声配音')
    case '坚定积极正能量男声':
      return t('坚定积极正能量男声')
    case '嘉然戴安娜 偶像可爱女声':
      return t('嘉然戴安娜 偶像可爱女声')
    case '诙谐幽默仙风道骨原声':
      return t('诙谐幽默仙风道骨原声')
    case '软萌治愈童声音色':
      return t('软萌治愈童声音色')
    case '浑厚霸气 电影质感男声':
      return t('浑厚霸气 电影质感男声')
    case '网络主播特色原声':
      return t('网络主播特色原声')
    case '豪迈硬汉影视原声':
      return t('豪迈硬汉影视原声')
    case '亲切和蔼鼓励男声':
      return t('亲切和蔼鼓励男声')
    case '经典历史影视原声':
      return t('经典历史影视原声')
    case '浑元形意太极掌门人原声':
      return t('浑元形意太极掌门人原声')
    case '影视飓风 Tim 科技解说':
      return t('影视飓风 Tim 科技解说')
    case '软糯慵懒萌系童声':
      return t('软糯慵懒萌系童声')
    case '低沉感性内心独白男声':
      return t('低沉感性内心独白男声')
    case '轻快娇俏动漫女声':
      return t('轻快娇俏动漫女声')
    case '端庄专业新闻主播女声':
      return t('端庄专业新闻主播女声')
    case '字正腔圆权威新闻男声':
      return t('字正腔圆权威新闻男声')
    case '二次元热血动漫对白':
      return t('二次元热血动漫对白')
    case '可爱欢快萌系配音':
      return t('可爱欢快萌系配音')
    case '高亢激昂专业播报女声':
      return t('高亢激昂专业播报女声')
    case '活泼灵动向导伙伴原声':
      return t('活泼灵动向导伙伴原声')
    case '温柔清澈少女原声音色':
      return t('温柔清澈少女原声音色')
    case '稚嫩可爱童话萌娃':
      return t('稚嫩可爱童话萌娃')
    case '知性干练都市女性原声':
      return t('知性干练都市女性原声')
    case '自然随和台湾腔男声':
      return t('自然随和台湾腔男声')
    case '活灵活现经典西游原声':
      return t('活灵活现经典西游原声')
    case '日系元气问候少女':
      return t('日系元气问候少女')
    case '快节奏电影解说男声':
      return t('快节奏电影解说男声')
    case '冷静知性古风少女原声':
      return t('冷静知性古风少女原声')
    case '纯真智慧神明萝莉音':
      return t('纯真智慧神明萝莉音')
    case '《舌尖上的中国》纪录片解说':
      return t('《舌尖上的中国》纪录片解说')
    case '抓人眼球短视频营销配音':
      return t('抓人眼球短视频营销配音')
    case '特色偶像男声':
      return t('特色偶像男声')
    case '生动写实接地气男声':
      return t('生动写实接地气男声')
    case '俏皮生活学生少年音':
      return t('俏皮生活学生少年音')
    case '亮剑独立团李云龙霸气原声':
      return t('亮剑独立团李云龙霸气原声')
    case '沉稳儒雅厚重帝君原声':
      return t('沉稳儒雅厚重帝君原声')
    case '传奇五星上将纪录片解说':
      return t('传奇五星上将纪录片解说')
    default:
      return voice.desc
  }
}
