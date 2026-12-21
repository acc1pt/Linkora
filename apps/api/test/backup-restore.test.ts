import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { ARCHIVE_TABLES, decodeCopyValue, manifestNames, readArchiveData, readUploadArchive, validateManifest } from '../src/backup-format';
import { BackupRestoreDto, BackupsService, RestoreJobDto, WebDavClient, restoreConfirmed } from '../src/backups';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { Database } from '../src/database';
import type { AppConfig } from '../src/config';
import type { AuthService } from '../src/auth';
import type { IconUploads } from '../src/icon-uploads';

const name = 'linkora-2026-12-01T15-29-35-449Z-3beb9bf18cd5157cf6ab7dfc.manifest.json';
const file = { name: name.replace('.manifest.json', '.dump'), size: 8, sha256: 'a'.repeat(64) };
const manifest = { application: 'Linkora', formatVersion: 1, createdAt: '2026-12-01T15:29:35.449Z', includesUploads: false, files: [file] };

test('清单拒绝路径注入、重复文件、未知版本及异常大小', () => {
  assert.equal(validateManifest(name, manifest).files[0].name, file.name);
  for (const invalid of [null, { ...manifest, formatVersion: 2 }, { ...manifest, files: [file, file] }, { ...manifest, files: [{ ...file, name: '../secret' }] }, { ...manifest, files: [{ ...file, size: -1 }] }, { ...manifest, files: [{ ...file, size: 600 * 1024 * 1024 }] }, { ...manifest, files: [{ ...file, sha256: 'invalid' }] }]) assert.throws(() => validateManifest(name, invalid), BadRequestException);
  assert.throws(() => validateManifest('../' + name, manifest));
});

test('WebDAV 列表兼容命名空间与编码目录，忽略外站、子目录和无清单文件', () => {
  const directory = 'https://cloud.example.test/dav/测试';
  const entry = (href: string, status = 200) => '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 ' + status + ' OK</D:status></D:propstat></D:response>';
  const xml = '<D:multistatus xmlns:D="DAV:">' + [entry('/dav/%E6%B5%8B%E8%AF%95/' + name), entry('/dav/%E6%B5%8B%E8%AF%95/' + name), entry('https://evil.test/dav/测试/' + name), entry('/dav/测试/nested/' + name), entry('/dav/测试/' + file.name), entry('/dav/测试/' + name, 404)].join('') + '</D:multistatus>';
  assert.deepEqual(manifestNames(xml, directory), [name]);
  assert.throws(() => manifestNames('<!DOCTYPE x><D:multistatus/>', directory));
});

test('COPY 数据保留特殊字符、反斜杠与 NULL，而不执行 SQL', async () => {
  assert.equal(decodeCopyValue('hello\\tworld\\nline\\r\\\\'), 'hello\tworld\nline\r\\');
  assert.equal(decodeCopyValue('\\N'), null);
  assert.equal(decodeCopyValue('\\\\N'), '\\N');
  const directory = await mkdtemp(join(tmpdir(), 'linkora-format-test-'));
  try {
    const filename = join(directory, 'data.sql');
    const text = ARCHIVE_TABLES.map(table => 'COPY public.' + table + ' (id) FROM stdin;\n' + (table === 'users' ? 'owner\n' : '') + '\\.\n').join('') + 'SELECT untrusted_function();\n';
    await writeFile(filename, text.replace('COPY public.bookmarks (id)', 'COPY public.bookmarks ("url2")'));
    const tables = await readArchiveData(filename);
    assert.deepEqual(tables.get('users')!.rows, [{ id: 'owner' }]);
    await writeFile(filename, text.replace('COPY public.tags (id)', 'COPY public.users (id)'));
    await assert.rejects(readArchiveData(filename), BadRequestException);
    await writeFile(filename, text.replace('owner\n', 'owner\textra\n'));
    await assert.rejects(readArchiveData(filename), BadRequestException);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('下载校验拦截被截断或篡改的备份', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linkora-download-test-'));
  const originalFetch = globalThis.fetch;
  const bytes = Buffer.from('backup');
  try {
    globalThis.fetch = async () => new Response(bytes);
    const expected = { ...file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const client = new WebDavClient(), settings = { directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'test' };
    await client.download(settings, 'private', expected, join(directory, 'ok'));
    await assert.rejects(client.download(settings, 'private', { ...expected, sha256: '0'.repeat(64) }, join(directory, 'corrupt')), /校验失败/);
    await assert.rejects(client.download(settings, 'private', { ...expected, size: 1 }, join(directory, 'oversized')), /大小/);
  } finally { globalThis.fetch = originalFetch; await rm(directory, { recursive: true, force: true }); }
});

test('恢复 DTO 和服务要求勾选覆盖确认及当前密码，验证失败不读取 WebDAV', async () => {
  const dto = { manifestName: name, restoreUploads: false, currentPassword: 'current-password', confirmed: true };
  assert.deepEqual(validateSync(plainToInstance(BackupRestoreDto, dto)), []);
  assert.ok(validateSync(plainToInstance(BackupRestoreDto, { ...dto, confirmed: false })).length);
  assert.ok(validateSync(plainToInstance(BackupRestoreDto, { manifestName: name, restoreUploads: false, currentPassword: 'current-password' })).length);
  const db = { webDavSettings: { findUnique: async () => { throw new Error('must not query cloud credentials'); } } } as unknown as Database;
  const service = new BackupsService(db, {} as AppConfig, { reauthenticate: async () => { throw new ForbiddenException(); } } as unknown as AuthService, {} as IconUploads);
  await assert.rejects(service.restore({ ownerId: 'owner' }, dto, {} as Request), ForbiddenException);
  await assert.rejects(service.restore({ ownerId: 'owner' }, { ...dto, confirmed: false }, {} as Request), BadRequestException);
});

test('旧版客户端的文字确认仍被接受，错误文字与缺失确认都被拒绝', async () => {
  const legacy = { manifestName: name, restoreUploads: false, currentPassword: 'current-password', confirmation: '覆盖当前数据' };
  assert.deepEqual(validateSync(plainToInstance(BackupRestoreDto, legacy)), []);
  assert.equal(restoreConfirmed(legacy), true);
  assert.equal(restoreConfirmed({ confirmed: true }), true);
  assert.equal(restoreConfirmed({ confirmed: false }), false);
  assert.equal(restoreConfirmed({}), false);
  assert.ok(validateSync(plainToInstance(BackupRestoreDto, { ...legacy, confirmation: 'yes' })).length);
  const job = { preflightId: 'a'.repeat(48) };
  assert.deepEqual(validateSync(plainToInstance(RestoreJobDto, { ...job, confirmed: true })), []);
  assert.deepEqual(validateSync(plainToInstance(RestoreJobDto, { ...job, confirmation: '覆盖当前数据' })), []);
  assert.ok(validateSync(plainToInstance(RestoreJobDto, job)).length);
});

function tarFile(name: string, type = '0', content = Buffer.from('RIFF0000WEBP')) {
  const header = Buffer.alloc(512);
  header.write(name); header.write('0000644', 100); header.write('0000000', 108); header.write('0000000', 116);
  header.write(content.length.toString(8).padStart(11, '0'), 124); header.write('00000000000', 136); header.fill(32, 148, 156); header.write(type, 156);
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return gzipSync(Buffer.concat([header, content, Buffer.alloc(Math.ceil(content.length / 512) * 512 - content.length + 1024)]));
}

test('图标归档拒绝路径穿越、符号链接和损坏数据', () => {
  const icon = '12345678-1234-1234-1234-123456789abc/12345678-1234-1234-1234-123456789abc.webp';
  assert.equal(readUploadArchive(tarFile(icon)).size, 1);
  for (const archive of [tarFile('../secret'), tarFile(icon, '2'), tarFile(icon, '0', Buffer.from('invalid')), Buffer.from('bad gzip')]) assert.throws(() => readUploadArchive(archive), BadRequestException);
});
