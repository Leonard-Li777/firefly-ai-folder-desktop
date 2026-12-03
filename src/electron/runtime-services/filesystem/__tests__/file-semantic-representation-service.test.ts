/**
 * 智能聚类语义证据与 code_path 译名防哈希泄漏回归测试。
 *
 * 复现缺陷：`_ext.<slug>.<8hex>`（如 `_ext.fushi.9d969efc`）经 `readableCodeSegment` 回退时会直接吐出
 * 末段 8 位十六进制哈希（`9d969efc` / `28db7fe6`），并被 `FileSemanticRepresentationService` 塞进聚类
 * 关键词池；在 Omni HAC 排序同频平局时，ASCII 字典序稳定击败中文标签，最终生成 `白色/9d969efc` 等无意义目录名。
 */
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import {
  CanonicalDao,
  isHashLikeCodeSegment,
  readableCodeSegment
} from '../../database/dao/canonical-dao'
import { FileSemanticRepresentationService } from '../file-semantic-representation-service'

describe('readableCodeSegment & isHashLikeCodeSegment 防哈希/数字ID泄漏', () => {
  it('拦截 _ext.<slug>.<8hex> 与 builtin.h_/t_ 哈希段，返回空串', () => {
    expect(readableCodeSegment('_ext.fushi.9d969efc')).toBe('')
    expect(readableCodeSegment('_ext.yundong.28db7fe6')).toBe('')
    expect(readableCodeSegment('builtin.h_9d969efc')).toBe('')
    expect(readableCodeSegment('builtin.t_28db7fe6')).toBe('')
    expect(readableCodeSegment('_ext.9d969efc')).toBe('')
  })

  it('拦截 omw/hownet 纯数字 synset ID，返回空串', () => {
    expect(readableCodeSegment('omw.10332385.n')).toBe('')
    expect(readableCodeSegment('hownet.000000043396.n')).toBe('')
  })

  it('保留正常可读后缀且不误杀自然语言英文词', () => {
    expect(readableCodeSegment('builtin.content_tags')).toBe('content_tags')
    expect(isHashLikeCodeSegment('9d969efc')).toBe(true)
    expect(isHashLikeCodeSegment('28db7fe6')).toBe(true)
    expect(isHashLikeCodeSegment('h_9d969efc')).toBe(true)
    expect(isHashLikeCodeSegment('portrait')).toBe(false)
    expect(isHashLikeCodeSegment('interior')).toBe(false)
    expect(isHashLikeCodeSegment('服饰')).toBe(false)
  })
})

describe('FileSemanticRepresentationService & CanonicalDao 防哈希泄漏进聚类关键词与 namePath', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY,
        file_fingerprint TEXT,
        path TEXT,
        name TEXT,
        is_analyzed INTEGER DEFAULT 1,
        last_analyzed_at TEXT
      );
      CREATE TABLE files (
        file_fingerprint TEXT PRIMARY KEY,
        smart_name TEXT,
        description TEXT,
        file_group TEXT,
        canonical_text TEXT,
        canonical_vector_state TEXT,
        author TEXT,
        language TEXT,
        created_at TEXT
      );
      CREATE TABLE file_contents (
        file_fingerprint TEXT PRIMARY KEY,
        content TEXT,
        ocr TEXT,
        asr TEXT,
        lrc TEXT,
        quality_score REAL
      );
      CREATE TABLE tag_paths (
        path_id INTEGER PRIMARY KEY,
        code_path TEXT NOT NULL
      );
      CREATE TABLE file_tags_private (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE tag_aliases (
        locale TEXT NOT NULL,
        tag_code TEXT NOT NULL,
        lemma TEXT NOT NULL,
        is_canonical INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE file_tag_relations (
        file_fingerprint TEXT NOT NULL,
        tag_code TEXT NOT NULL,
        path_id INTEGER NOT NULL,
        tag_group TEXT NOT NULL,
        confidence REAL DEFAULT 1.0,
        via_parent_code TEXT DEFAULT ''
      );
    `)
  })

  afterEach(() => {
    db.close()
  })

  it('扩展标签 _ext.<slug>.<8hex> 在聚类关键词中只保留真实展示名，绝不泄漏 8 位哈希', async () => {
    db.exec(`
      INSERT INTO workspace_files (id, file_fingerprint, path, name, is_analyzed)
      VALUES (1, 'fp_1', 'C:\\test\\photo.jpg', 'photo.jpg', 1);
      INSERT INTO files (file_fingerprint, smart_name, description)
      VALUES ('fp_1', '[服饰] 现代与传统融合_20260831.jpg', '传统服饰展示');
      INSERT INTO tag_paths (path_id, code_path)
      VALUES
        (1, '/builtin.content_tags/_ext.fushi.9d969efc'),
        (2, '/builtin.content_tags/_ext.orphan.28db7fe6'),
        (3, '/builtin.content_tags/omw.99999991.n'),
        (4, '/builtin.content_tags/omw.99999992.n');
      INSERT INTO file_tags_private (code, name)
      VALUES ('_ext.fushi.9d969efc', '服饰');
      INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical)
      VALUES ('zh-CN', 'omw.99999991.n', '滑板', 1);
      INSERT INTO file_tag_relations (file_fingerprint, tag_code, path_id, tag_group, confidence)
      VALUES
        ('fp_1', '_ext.fushi.9d969efc', 1, 'ai', 0.95),
        ('fp_1', '_ext.orphan.28db7fe6', 2, 'ai', 0.90),
        ('fp_1', 'omw.99999991.n', 3, 'fused', 0.92),
        ('fp_1', 'omw.99999992.n', 4, 'fused', 0.88);
    `)

    const service = new FileSemanticRepresentationService({
      db,
      configOrchestrator: {
        getInstance: () => ({
          getValue: (key: string) => {
            if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
            if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
            return undefined
          }
        })
      } as any
    })

    const evidences = await service.getSemanticEvidences([1], { requireVector: false })
    expect(evidences).toHaveLength(1)
    const keywords = evidences[0].keywords
    expect(keywords).toContain('服饰')
    expect(keywords).toContain('滑板')
    expect(keywords).not.toContain('9d969efc')
    expect(keywords).not.toContain('28db7fe6')
    expect(keywords).not.toContain('99999991')
    expect(keywords).not.toContain('99999992')
    expect(keywords).not.toContain('内容标签')
  })

  it('CanonicalDao.loadCanonicalSourceData 组装 namePath 时使用 file_tags_private 展示名，不泄漏哈希段', () => {
    db.exec(`
      INSERT INTO workspace_files (id, file_fingerprint, path, name, is_analyzed)
      VALUES (1, 'fp_1', 'C:\\test\\photo.jpg', 'photo.jpg', 1);
      INSERT INTO files (file_fingerprint, smart_name)
      VALUES ('fp_1', '[服饰] 现代与传统融合_20260831.jpg');
      INSERT INTO tag_paths (path_id, code_path)
      VALUES (1, '/builtin.content_tags/_ext.fushi.9d969efc');
      INSERT INTO file_tags_private (code, name)
      VALUES ('_ext.fushi.9d969efc', '服饰');
      INSERT INTO file_tag_relations (file_fingerprint, tag_code, path_id, tag_group, confidence)
      VALUES ('fp_1', '_ext.fushi.9d969efc', 1, 'ai', 0.95);
    `)

    const dao = new CanonicalDao(db)
    const source = dao.loadCanonicalSourceData('fp_1')
    expect(source.exists).toBe(true)
    expect(source.tags).toHaveLength(1)
    expect(source.tags[0].namePath).toBe('/内容标签/服饰')
    expect(source.tags[0].namePath).not.toContain('9d969efc')
  })
})
