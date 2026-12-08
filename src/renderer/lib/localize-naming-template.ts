import { t } from '@app/languages'

export interface LocalizeNamingTemplateOptions {
  /** 是否剥离末尾冗余的 `{EXT}` 或静态扩展名后缀（目录策略编辑器使用） */
  stripExtension?: boolean
}

/**
 * 将数据库或官方工作流 JSON 中以中文规范键落盘的内置 `{TAG:...}` / `{META:...}` 维度槽位
 * 按当前界面语言实时本地化显示。
 */
export function localizeNamingTemplateSlots(
  raw: string,
  options?: LocalizeNamingTemplateOptions
): string {
  if (!raw) return raw

  const tagMap: Record<string, string> = {
    文件类型: t('文件类型'),
    文件用途: t('文件用途'),
    内容标签: t('内容标签'),
    属性: t('属性'),
    处理状态: t('处理状态'),
    财务类型: t('财务类型'),
    文档细分: t('文档细分'),
    学科领域: t('学科领域'),
    合同票据细分: t('合同票据细分'),
    源代码细分: t('源代码细分'),
    画质等级: t('画质等级'),
    景别: t('景别'),
    题材: t('题材'),
    作者: t('作者'),
    出版状态: t('出版状态'),
    作品来源: t('作品来源'),
    地理位置: t('地理位置'),
    音乐类型: t('音乐类型'),
    游戏类型: t('游戏类型'),
    运行平台: t('运行平台'),
    安全等级: t('安全等级'),
    家庭生活细分: t('家庭生活细分'),
    系统文件细分: t('系统文件细分'),
    截图细分: t('截图细分')
  }

  const metaMap: Record<string, string> = {
    版本: t('版本'),
    分辨率: t('分辨率'),
    时长: t('时长'),
    页数: t('页数'),
    编码: t('编码')
  }

  let result = raw
  if (options?.stripExtension) {
    result = result
      .replace(/[._\s-]*\{EXT\}\s*$/i, '')
      .replace(/(?:\.(?=[a-zA-Z0-9]*[a-zA-Z])[a-zA-Z0-9]{1,8})+\s*$/, '')
  }

  return result
    .replace(/\{TAG:([^}]+)\}/g, (full, key: string) =>
      tagMap[key] ? `{TAG:${tagMap[key]}}` : full
    )
    .replace(/\{META:([^}]+)\}/g, (full, key: string) =>
      metaMap[key] ? `{META:${metaMap[key]}}` : full
    )
}
