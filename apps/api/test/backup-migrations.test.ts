import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrationHistoriesMatch } from '../src/backup-restore';
import { KNOWN_MIGRATIONS, columnsAt, convertArchive } from '../src/backup-compatibility';
import type { ArchiveTable } from '../src/backup-format';

const name = '202610300001_initial';
const checksum = (value: string) => createHash('sha256').update(value).digest('hex');
const row = (migrationName: string, value: string) => ({ migration_name: migrationName, checksum: value, finished_at: '2026-12-01', rolled_back_at: null });
const sql = async () => (await readFile(join(__dirname, '../../prisma/migrations', name, 'migration.sql'), 'utf8')).replace(/\r\n/g, '\n');

test('相同迁移历史忽略执行顺序和完成时间', async () => {
  const first = row(name, 'a'.repeat(64)), second = row('202610310001_permanent_sessions', 'b'.repeat(64));
  assert.equal(await migrationHistoriesMatch([first, second], [{ ...second, finished_at: '2026-12-02' }, first]), true);
});

test('同一迁移 SQL 的 LF 与 CRLF 校验码允许双向恢复', async () => {
  const lf = await sql(), crlf = lf.replace(/\n/g, '\r\n');
  assert.notEqual(checksum(lf), checksum(crlf));
  assert.equal(await migrationHistoriesMatch([row(name, checksum(lf))], [row(name, checksum(crlf))]), true);
  assert.equal(await migrationHistoriesMatch([row(name, checksum(crlf))], [row(name, checksum(lf))]), true);
});

test('迁移 SQL 内容变化或未知校验码仍然拒绝', async () => {
  const lf = await sql(), valid = row(name, checksum(lf));
  for (const value of [lf + '\n-- changed SQL', lf.trimEnd(), lf + ' ', '0'.repeat(64)]) {
    const different = row(name, value.length === 64 ? value : checksum(value));
    assert.equal(await migrationHistoriesMatch([valid], [different]), false);
    assert.equal(await migrationHistoriesMatch([different], [valid]), false);
  }
  assert.equal(await migrationHistoriesMatch([row(name, 'a'.repeat(64))], [row(name, 'b'.repeat(64))]), false);
});

test('缺失、额外或改名的迁移仍然拒绝', async () => {
  const valid = row(name, checksum(await sql()));
  assert.equal(await migrationHistoriesMatch([valid], []), false);
  assert.equal(await migrationHistoriesMatch([], [valid]), false);
  assert.equal(await migrationHistoriesMatch([valid], [{ ...valid, migration_name: 'other_migration' }]), false);
  assert.equal(await migrationHistoriesMatch([valid], [valid, valid]), false);
  assert.equal(await migrationHistoriesMatch([valid, valid], [valid, valid]), false);
});

test('未完成和已回滚的迁移不作为已应用版本', async () => {
  const valid = row(name, checksum(await sql()));
  const incomplete = { ...valid, finished_at: null }, rolledBack = { ...valid, rolled_back_at: '2026-12-02' };
  assert.equal(await migrationHistoriesMatch([valid, incomplete, rolledBack], [valid]), true);
  assert.equal(await migrationHistoriesMatch([valid], [incomplete]), false);
});

test('缺失迁移文件和路径穿越名称无法用于放宽校验', async () => {
  for (const migrationName of ['not_present', '../../owner-init', '/tmp/migration']) {
    assert.equal(await migrationHistoriesMatch([row(migrationName, 'a'.repeat(64))], [row(migrationName, 'b'.repeat(64))]), false);
  }
});

// 恢复前会用 columnsAt() 与线上 information_schema 逐列比对；任何新增迁移只要漏改列定义，
// 线上库就会多出一列，恢复被永久拒绝，所以这里直接从迁移文件反推应有列。
test('当前列定义覆盖全部迁移新增的列', async () => {
  const root = join(__dirname, '../../prisma/migrations');
  const added: [string, string][] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = await readFile(join(root, entry.name, 'migration.sql'), 'utf8');
    for (const statement of text.split(';')) {
      const table = /ALTER TABLE\s+"?(\w+)"?/i.exec(statement)?.[1];
      if (!table) continue;
      for (const match of statement.matchAll(/ADD COLUMN\s+"?(\w+)"?/gi)) added.push([table, match[1]]);
    }
  }
  assert.ok(added.length >= 7, '迁移文件解析结果异常，检查 ADD COLUMN 写法');
  const current = columnsAt();
  for (const [table, column] of added) assert.ok(current[table]?.includes(column), `columnsAt() 缺少 ${table}.${column}`);
});

test('列定义默认值跟随最新迁移，旧版本号仍按当时结构返回', () => {
  assert.deepEqual(columnsAt(), columnsAt(KNOWN_MIGRATIONS.length));
  assert.ok(columnsAt().user_preferences.includes('quick_order'));
  assert.equal(columnsAt(9).user_preferences.includes('quick_order'), false);
});

test('九个迁移的旧备份恢复时补齐 quick_order 并升级到当前结构', async () => {
  const root = join(__dirname, '../../prisma/migrations');
  const history = async (names: readonly string[]) => {
    const rows: Record<string, string | null>[] = [];
    for (const name of names) {
      const content = (await readFile(join(root, name, 'migration.sql'), 'utf8')).replace(/\r\n/g, '\n');
      rows.push({ migration_name: name, checksum: checksum(content), finished_at: '2026-12-01', rolled_back_at: null });
    }
    return rows;
  };
  const tables = new Map<string, ArchiveTable>();
  tables.set('_prisma_migrations', { columns: ['migration_name', 'checksum', 'finished_at', 'rolled_back_at'], rows: await history(KNOWN_MIGRATIONS.slice(0, 9)) });
  for (const [name, columns] of Object.entries(columnsAt(9))) tables.set(name, { columns: [...columns], rows: [] });
  tables.get('user_preferences')!.rows.push({
    user_id: 'u1', theme: 'light', default_engine: 'google', default_view: 'list', expanded_categories: '{}',
    bookmark_font_size: '12', category_font_size: '12', show_workspace: 't', workspace_items: '{home,all,starred,private}',
  });
  const result = await convertArchive(tables, await history(KNOWN_MIGRATIONS));
  assert.equal(result.compatibility.kind, 'upgrade');
  assert.ok(result.compatibility.conversions.includes('补充首页常用书签顺序'));
  assert.equal(result.tables.get('user_preferences')!.rows[0].quick_order, '{}');
  assert.deepEqual(result.tables.get('user_preferences')!.columns, columnsAt().user_preferences);
  // 旧备份没有改动时间：列补上、值为空，侧栏按「未知」处理而不是误报待备份。
  assert.ok(result.tables.get('users')!.columns.includes('content_updated_at'));
  assert.equal(columnsAt(10).users.includes('content_updated_at'), false);
});
