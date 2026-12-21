import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArchiveTable } from './backup-format';

export const KNOWN_MIGRATIONS = [
  '202610300001_initial', '202610310001_permanent_sessions', '202611010001_bookmark_icons',
  '202611020001_secondary_url', '202611020002_iconify_source', '202611020003_display_preferences',
  '202612010001_bookmark_manual_order', '202612010002_bookmark_view_order', '202612010003_webdav_settings',
  '202612030001_home_quick_order', '202612080001_content_updated_at',
] as const;
type MigrationRow = Record<string, string | null>;
export async function migrationChecksums(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) return new Set<string>();
  for (const directory of [join(__dirname, '../prisma/migrations'), join(__dirname, '../../prisma/migrations')]) {
    let content: string;
    try { content = await readFile(join(directory, name, 'migration.sql'), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const lf = content.replace(/\r\n/g, '\n');
    return new Set([content, lf, lf.replace(/\n/g, '\r\n')].map(value => createHash('sha256').update(value).digest('hex')));
  }
  return new Set<string>();
}
const completed = (rows: MigrationRow[]) => rows.filter(row => row.finished_at && !row.rolled_back_at)
  .sort((a, b) => (a.migration_name || '').localeCompare(b.migration_name || ''));
export async function migrationHistoriesMatch(currentRows: MigrationRow[], archiveRows: MigrationRow[]) {
  const current = completed(currentRows), archived = completed(archiveRows);
  if (current.length !== archived.length || new Set(current.map(row => row.migration_name)).size !== current.length
    || new Set(archived.map(row => row.migration_name)).size !== archived.length) return false;
  for (let index = 0; index < current.length; index++) {
    const actual = current[index], saved = archived[index];
    if (!actual.migration_name || actual.migration_name !== saved.migration_name || !actual.checksum || !saved.checksum) return false;
    if (actual.checksum === saved.checksum) continue;
    const accepted = await migrationChecksums(actual.migration_name);
    if (!accepted.has(actual.checksum) || !accepted.has(saved.checksum)) return false;
  }
  return true;
}
const baseColumns: Record<string, string[]> = {
  users: ['id', 'singleton', 'email', 'password_hash', 'content_revision', 'created_at'],
  categories: ['id', 'owner_id', 'parent_id', 'name', 'is_private', 'sort_order', 'created_at', 'updated_at'],
  bookmarks: ['id', 'owner_id', 'category_id', 'title', 'url', 'description', 'notes', 'is_private', 'is_favorite', 'visit_count', 'last_visited_at', 'created_at', 'updated_at'],
  tags: ['id', 'owner_id', 'name', 'normalized_name'], bookmark_tags: ['owner_id', 'bookmark_id', 'tag_id'],
  user_preferences: ['user_id', 'theme', 'default_engine', 'default_view', 'expanded_categories'],
};
// 不传版本时取当前程序支持的最新结构，避免调用方写死迁移数量后与新增迁移脱节。
export function columnsAt(version: number = KNOWN_MIGRATIONS.length) {
  const columns = structuredClone(baseColumns);
  if (version >= 3) columns.bookmark_icons = ['bookmark_id', 'source', 'version', 'dashboard_id', 'dashboard_commit', 'dashboard_format', 'upload_key'];
  if (version >= 4) columns.bookmarks.push('url2');
  if (version >= 5) columns.bookmark_icons.push('iconify_id');
  if (version >= 6) columns.user_preferences.push('bookmark_font_size', 'category_font_size', 'show_workspace', 'workspace_items');
  if (version >= 7) columns.bookmarks.push('sort_order');
  if (version >= 8) columns.bookmark_view_orders = ['owner_id', 'view_category_id', 'bookmark_id', 'position'];
  if (version >= 10) columns.user_preferences.push('quick_order');
  if (version >= 11) columns.users.push('content_updated_at');
  return columns;
}
export interface Compatibility { kind: 'same' | 'upgrade'; sourceSchema: string; targetSchema: string; conversions: string[] }
const incompatible = (message: string) => new BadRequestException({ statusCode: 400, code: 'BACKUP_VERSION_UNSUPPORTED', message });

export async function convertArchive(tables: Map<string, ArchiveTable>, currentRows: MigrationRow[]) {
  const sourceRows = tables.get('_prisma_migrations')?.rows || [], source = completed(sourceRows), target = completed(currentRows);
  const exact = await migrationHistoriesMatch(currentRows, sourceRows);
  const version = source.length;
  if (!exact) {
    if (source.length > target.length) throw incompatible('备份来自更新的数据结构。请先升级当前 Linkora，再重新检查备份；不要向旧版数据库直接导入。');
    if (!source.length || target.length !== KNOWN_MIGRATIONS.length || source.length >= target.length) throw incompatible('备份的数据库迁移版本不在已知兼容范围。请使用备份对应版本启动临时实例，恢复后逐步升级，再重新备份。');
    for (const rows of [source, target]) for (const [index, row] of rows.entries()) {
      if (row.migration_name !== KNOWN_MIGRATIONS[index] || !row.checksum || !(await migrationChecksums(row.migration_name)).has(row.checksum)) {
        throw incompatible('备份包含未知或修改过的迁移记录。请使用来源版本恢复并导出新备份，不能跳过迁移校验。');
      }
    }
  } else if (source.some((row, i) => row.migration_name !== KNOWN_MIGRATIONS[i]) || version !== KNOWN_MIGRATIONS.length) {
    throw incompatible('当前程序未定义该数据版本的恢复规则，请使用对应 Linkora 发行版本恢复。');
  }
  if (sourceRows.some(row => !row.finished_at && !row.rolled_back_at) || new Set(source.map(row => row.migration_name)).size !== source.length) throw incompatible('备份的数据库迁移未完成，请先在原实例修复迁移并重新备份。');
  const expected = columnsAt(version);
  for (const [name, data] of tables) {
    if (name === '_prisma_migrations') continue;
    if (!expected[name] || [...data.columns].sort().join(',') !== [...expected[name]].sort().join(',')) throw incompatible('备份表 ' + name + ' 的字段与声明的版本不符，已取消恢复。');
  }
  for (const name of Object.keys(expected)) if (!tables.has(name)) throw incompatible('备份缺少 ' + name + ' 数据表，请检查备份完整性。');
  const converted = new Map([...tables].map(([name, data]) => [name, structuredClone(data)]));
  const conversions: string[] = [];
  if (version < 3) { converted.set('bookmark_icons', { columns: columnsAt().bookmark_icons, rows: [] }); conversions.push('补充图标设置'); }
  if (version < 4) { for (const row of converted.get('bookmarks')!.rows) row.url2 = null; conversions.push('补充备用网址'); }
  if (version < 5) for (const row of converted.get('bookmark_icons')!.rows) row.iconify_id = null;
  if (version < 6) {
    for (const row of converted.get('user_preferences')!.rows) Object.assign(row, { bookmark_font_size: '12', category_font_size: '12', show_workspace: 't', workspace_items: '{home,all,starred,private}' });
    conversions.push('补充显示偏好默认值');
  }
  if (version < 7) {
    const ordered = [...converted.get('bookmarks')!.rows].sort((a, b) => Date.parse(a.created_at!) - Date.parse(b.created_at!) || a.id!.localeCompare(b.id!));
    const positions = new Map<string, number>();
    for (const row of ordered) { const key = row.category_id || ''; const position = positions.get(key) || 0; row.sort_order = String(position); positions.set(key, position + 1); }
    conversions.push('保留原有书签顺序');
  }
  if (version < 8) { converted.set('bookmark_view_orders', { columns: columnsAt().bookmark_view_orders, rows: [] }); conversions.push('补充分组排序设置'); }
  if (version < 10) { for (const row of converted.get('user_preferences')!.rows) row.quick_order = '{}'; conversions.push('补充首页常用书签顺序'); }
  // 旧备份没有改动时间，留空表示未知；侧栏只在有值时提示待备份。
  if (version < 11) { for (const row of converted.get('users')!.rows) row.content_updated_at = null; conversions.push('补充数据改动时间'); }
  for (const [name, columns] of Object.entries(columnsAt())) converted.get(name)!.columns = columns;
  return { tables: converted, compatibility: { kind: exact ? 'same' : 'upgrade', sourceSchema: source.at(-1)?.migration_name || 'unknown',
    targetSchema: target.at(-1)?.migration_name || 'unknown', conversions } as Compatibility };
}

export function categoryLayers(data: ArchiveTable) {
  const byId = new Map(data.rows.map(row => [row.id, row]));
  if (byId.size !== data.rows.length) throw new BadRequestException('备份分类 ID 重复');
  const children = new Map<string | null, typeof data.rows>();
  for (const row of data.rows) {
    if (!row.id || row.parent_id && !byId.has(row.parent_id)) throw new BadRequestException('备份分类引用不存在');
    const parent = row.parent_id || null;
    const group = children.get(parent) || []; group.push(row); children.set(parent, group);
  }
  const layers: typeof data.rows[] = [];
  let current = children.get(null) || [], count = 0;
  while (current.length) { layers.push(current); count += current.length; current = current.flatMap(row => children.get(row.id!) || []); }
  if (count !== data.rows.length) throw new BadRequestException('备份分类存在循环引用');
  return layers;
}
