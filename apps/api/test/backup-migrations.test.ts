import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrationHistoriesMatch } from '../src/backup-restore';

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
