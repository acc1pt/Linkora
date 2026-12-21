import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BadRequestException } from '@nestjs/common';
import { categoryLayers, columnsAt, convertArchive, KNOWN_MIGRATIONS, migrationChecksums } from '../src/backup-compatibility';
import { readArchiveData, validateManifest, type ArchiveTable } from '../src/backup-format';
import { digestToken, persistentSecret, publicJob, RestoreState, validToken, type RestoreJob } from '../src/backup-state';

async function migrations(version: number = KNOWN_MIGRATIONS.length) {
  return Promise.all(KNOWN_MIGRATIONS.slice(0, version).map(async name => ({ migration_name: name, checksum: [...await migrationChecksums(name)][0], finished_at: '2026-12-02', rolled_back_at: null })));
}
async function archive(version: number) {
  const tables = new Map<string, ArchiveTable>(Object.entries(columnsAt(version)).map(([name, columns]) => [name, { columns, rows: [] }]));
  tables.get('users')!.rows.push({ id: 'owner', singleton: 't', email: 'old@example.test', password_hash: 'hash', content_revision: '0', created_at: '2026-12-01' });
  tables.get('user_preferences')!.rows.push({ user_id: 'owner', theme: 'dark', default_engine: 'google', default_view: 'list', expanded_categories: '{}' });
  tables.set('_prisma_migrations', { columns: ['migration_name', 'checksum', 'finished_at', 'rolled_back_at'], rows: await migrations(version) });
  return tables;
}

test('最早版本数据补齐显示、备用网址、图标与排序字段，并保留原始归档', async () => {
  const source = await archive(1);
  source.get('bookmarks')!.rows.push(
    { id: 'b', category_id: 'c', created_at: '2026-11-02' }, { id: 'a', category_id: 'c', created_at: '2026-11-01' },
    { id: 'd', category_id: null, created_at: '2026-10-01' });
  const result = await convertArchive(source, await migrations());
  assert.equal(result.compatibility.kind, 'upgrade');
  assert.equal(result.tables.get('bookmarks')!.rows[0].url2, null);
  assert.deepEqual(result.tables.get('bookmarks')!.rows.map(row => row.sort_order), ['1', '0', '0']);
  assert.equal(result.tables.get('user_preferences')!.rows[0].bookmark_font_size, '12');
  assert.equal(result.tables.get('user_preferences')!.rows[0].theme, 'dark');
  assert.deepEqual(result.tables.get('bookmark_icons')!.rows, []);
  assert.deepEqual(result.tables.get('bookmark_view_orders')!.rows, []);
  assert.equal(source.get('bookmarks')!.rows[0].sort_order, undefined);
});

test('已知版本的每个完整迁移前缀都能升级到当前结构', async () => {
  const current = await migrations();
  for (let version = 1; version <= KNOWN_MIGRATIONS.length; version++) {
    const result = await convertArchive(await archive(version), current);
    assert.equal(result.compatibility.kind, version === KNOWN_MIGRATIONS.length ? 'same' : 'upgrade');
    assert.deepEqual(result.tables.get('bookmarks')!.columns.sort(), ['id', 'owner_id', 'category_id', 'title', 'url', 'url2', 'description', 'notes', 'is_private', 'is_favorite', 'sort_order', 'visit_count', 'last_visited_at', 'created_at', 'updated_at'].sort());
  }
});

test('较新、分叉、篡改和未完成迁移给出处理提示', async () => {
  const current = await migrations(), newer = await archive(KNOWN_MIGRATIONS.length);
  newer.get('_prisma_migrations')!.rows.push({ migration_name: '202701010001_future', checksum: 'a'.repeat(64), finished_at: '2027-01-01', rolled_back_at: null });
  await assert.rejects(convertArchive(newer, current), /请先升级/);
  const changed = await archive(6); changed.get('_prisma_migrations')!.rows[2].checksum = 'a'.repeat(64);
  await assert.rejects(convertArchive(changed, current), /未知或修改过/);
  const missing = await archive(6); missing.get('_prisma_migrations')!.rows.splice(2, 1);
  await assert.rejects(convertArchive(missing, current), /未知或修改过/);
  const unfinished = await archive(KNOWN_MIGRATIONS.length); unfinished.get('_prisma_migrations')!.rows.push({ migration_name: 'unfinished', checksum: 'b'.repeat(64), finished_at: null, rolled_back_at: null });
  await assert.rejects(convertArchive(unfinished, current), /迁移未完成/);
});

test('字段不能凭借旧版本号混入或丢失', async () => {
  const extra = await archive(1); extra.get('bookmarks')!.columns.push('unexpected');
  await assert.rejects(convertArchive(extra, await migrations()), /字段/);
  const absent = await archive(3); absent.delete('bookmark_icons');
  await assert.rejects(convertArchive(absent, await migrations()), /缺少 bookmark_icons/);
});

test('分类分层保留跨父分类的同名子分类，同时拒绝循环与重复 ID', () => {
  const data: ArchiveTable = { columns: ['id', 'parent_id', 'name'], rows: [
    { id: 'first-child', parent_id: 'first-root', name: '收藏' }, { id: 'second-child', parent_id: 'second-root', name: '收藏' },
    { id: 'first-root', parent_id: null, name: '工作' }, { id: 'second-root', parent_id: null, name: '生活' },
  ] };
  assert.deepEqual(categoryLayers(data).map(layer => layer.map(row => row.id)), [['first-root', 'second-root'], ['first-child', 'second-child']]);
  assert.throws(() => categoryLayers({ ...data, rows: [...data.rows, data.rows[0]] }), /重复/);
  assert.throws(() => categoryLayers({ ...data, rows: [{ id: 'a', parent_id: 'b' }, { id: 'b', parent_id: 'a' }] }), /循环/);
  assert.throws(() => categoryLayers({ ...data, rows: [{ id: 'a', parent_id: 'missing' }] }), /不存在/);
});

test('旧版 COPY 归档允许尚未存在的功能表，空账号只允许本地恢复点', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linkora-legacy-'));
  try {
    const source = await archive(1), filename = join(directory, 'old.sql');
    const sql = [...source].map(([name, table]) => 'COPY public.' + name + ' (' + table.columns.join(', ') + ') FROM stdin;\n' + (name === 'users' ? 'owner\tt\told@example.test\thash\t0\t2026-12-01\n' : '') + '\\.\n').join('');
    await writeFile(filename, sql); const parsed = await readArchiveData(filename);
    assert.equal(parsed.has('bookmark_icons'), false);
    await writeFile(filename, sql.replace('owner\tt\told@example.test\thash\t0\t2026-12-01\n', ''));
    await assert.rejects(readArchiveData(filename), BadRequestException);
    assert.equal((await readArchiveData(filename, { allowEmptyOwner: true })).get('users')!.rows.length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('自动生成的加密密钥跨实例保留，并且拒绝损坏文件', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linkora-secrets-'));
  try {
    const first = persistentSecret(directory, 'webdav.key'); assert.equal(Buffer.from(first, 'base64url').length, 32);
    assert.equal(persistentSecret(directory, 'webdav.key'), first);
    assert.notEqual(persistentSecret(directory, 'setup.token'), first);
    assert.equal(persistentSecret(directory, 'unused', 'supplied'), 'supplied');
    await writeFile(join(directory, 'webdav.key'), ''); assert.throws(() => persistentSecret(directory, 'webdav.key'), /密钥文件损坏/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('恢复记录重启后可读，中断任务保留恢复点，进度响应不包含凭证哈希', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linkora-jobs-'));
  try {
    const first = new RestoreState(directory); await first.initialize();
    const job: RestoreJob = { id: 'a'.repeat(32), tokenHash: digestToken('secret'), state: 'running', phase: '写入中', progress: 70,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), recoveryId: 'b'.repeat(32) };
    await first.save(job); const second = new RestoreState(directory); await second.initialize(); const saved = await second.read(job.id);
    assert.equal(saved.state, 'interrupted'); assert.equal(saved.recoveryId, job.recoveryId);
    assert.equal('tokenHash' in publicJob(saved), false); assert.ok(validToken('secret', saved.tokenHash)); assert.equal(validToken('wrong', saved.tokenHash), false);
    await assert.rejects(second.read('../private'));
    assert.equal((await readFile(join(directory, 'jobs', job.id + '.json'), 'utf8')).includes('secret'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('新元数据保留，旧清单仍可读取，错误计数会拒绝', () => {
  const name = 'linkora-2026-12-01T15-29-35-449Z-3beb9bf18cd5157cf6ab7dfc.manifest.json';
  const manifest = { formatVersion: 1, application: 'Linkora', createdAt: '2026-12-01T15:29:35.449Z', includesUploads: false, files: [{ name: name.replace('.manifest.json', '.dump'), size: 10, sha256: 'a'.repeat(64) }] };
  assert.equal(validateManifest(name, manifest).metadata, undefined);
  const metadata = { appVersion: 'v1.0.0', schemaVersion: KNOWN_MIGRATIONS[8], databaseVersion: '16.1', counts: { categories: 10, bookmarks: 50, tags: 0 } };
  assert.deepEqual(validateManifest(name, { ...manifest, metadata }).metadata, metadata);
  assert.throws(() => validateManifest(name, { ...manifest, metadata: { ...metadata, counts: { ...metadata.counts, tags: -1 } } }));
});
