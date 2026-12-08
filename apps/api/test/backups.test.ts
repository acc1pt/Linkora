import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import * as argon2 from 'argon2';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from '../src/auth';
import { BackupsService, decryptSecret, encryptSecret, normalizedWebDavDirectory, postgresArgs, WebDavClient, WebDavSettingsDto } from '../src/backups';
import { archiveTime, backupDataVersion, validateManifest } from '../src/backup-format';
import { AppConfig } from '../src/config';
import { Database } from '../src/database';
import { IconUploads } from '../src/icon-uploads';

test('WebDAV 地址仅接受不含凭据、查询参数或片段的 HTTP(S) 目录', () => {
  assert.equal(normalizedWebDavDirectory(' https://cloud.example.test/dav/linkora/// '), 'https://cloud.example.test/dav/linkora');
  for (const value of ['ftp://cloud.example.test/dav', 'https://user:pass@cloud.example.test/dav', 'https://cloud.example.test/dav?token=x', 'https://cloud.example.test/dav#fragment']) {
    assert.throws(() => normalizedWebDavDirectory(value));
  }
});

test('WebDAV 凭据使用带认证标签的 AES-GCM 加密，篡改会被拒绝', () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptSecret('webdav-secret', key);
  assert.notEqual(encrypted, 'webdav-secret');
  assert.equal(decryptSecret(encrypted, key), 'webdav-secret');
  const [iv, tag, ciphertext] = encrypted.split('.');
  const changedTag = `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`;
  assert.throws(() => decryptSecret(`${iv}.${changedTag}.${ciphertext}`, key));
});

test('数据库归档保留迁移所需表结构，只排除会话和 WebDAV 配置数据', () => {
  const { args, env } = postgresArgs('postgresql://owner:p%40ss@db.example.test:5433/linkora?sslmode=require', 'linkora.dump');
  assert.ok(args.includes('--format=custom'));
  assert.ok(args.includes('--exclude-table-data=public.sessions'));
  assert.ok(args.includes('--exclude-table-data=public.webdav_settings'));
  assert.ok(!args.some(argument => argument === '--exclude-table=public.sessions' || argument === '--exclude-table=public.webdav_settings'));
  assert.equal(env.PGPASSWORD, 'p@ss');
  assert.equal(env.PGSSLMODE, 'require');
  assert.ok(postgresArgs('postgresql://owner:pass@db.example.test/linkora?schema=linkora_data', 'linkora.dump').args.includes('--exclude-table-data=linkora_data.webdav_settings'));
  assert.throws(() => postgresArgs('postgresql://owner:pass@db.example.test/linkora?schema=bad%2Aschema', 'linkora.dump'));
});

test('设置 DTO 要求 Linkora 当前密码，WebDAV 密码可留空以保留已保存值', () => {
  const dto = plainToInstance(WebDavSettingsDto, {
    directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', password: '', currentPassword: 'linkora-password',
  });
  assert.deepEqual(validateSync(dto).map(error => error.property), []);
  const missingCurrentPassword = plainToInstance(WebDavSettingsDto, {
    directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', password: 'webdav-password',
  });
  assert.ok(validateSync(missingCurrentPassword).some(error => error.property === 'currentPassword'));
});

test('保存 WebDAV 配置先重新验证 Linkora 密码，并且只返回非敏感字段', async () => {
  const key = Buffer.alloc(32, 8);
  let stored: { id: string; directoryUrl: string; username: string; passwordCiphertext: string } | undefined;
  const db = {
    webDavSettings: {
      findUnique: async () => null,
      upsert: async ({ create }: { create: NonNullable<typeof stored> }) => { stored = create; return create; },
    },
  } as unknown as Database;
  const auth = { reauthenticate: async (_viewer: unknown, password: string) => {
    if (password !== 'linkora-password') throw new ForbiddenException();
  } } as unknown as AuthService;
  const config = { webdavCredentialKey: key.toString('base64url') } as AppConfig;
  const service = new BackupsService(db, config, auth, {} as IconUploads);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => new Response(null, { status: init?.method === 'PUT' ? 201 : 204 });
  try {
    const result = await service.saveSettings({ ownerId: 'owner-id' }, {
      directoryUrl: 'https://cloud.example.test/dav/linkora/', username: 'owner', password: 'webdav-secret', currentPassword: 'linkora-password',
    }, { get: () => 'https://linkora.example.test' } as unknown as Request);
    assert.equal(result.directoryUrl, 'https://cloud.example.test/dav/linkora');
    assert.equal(result.username, 'owner');
    assert.equal('password' in result, false);
    assert.ok(stored);
    assert.equal(decryptSecret(stored.passwordCiphertext, key), 'webdav-secret');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Linkora 密码验证失败时不会访问或写入 WebDAV 配置', async () => {
  const db = { webDavSettings: { findUnique: async () => { throw new Error('must not query settings'); } } } as unknown as Database;
  const auth = { reauthenticate: async () => { throw new ForbiddenException(); } } as unknown as AuthService;
  const service = new BackupsService(db, { webdavCredentialKey: Buffer.alloc(32).toString('base64url') } as AppConfig, auth, {} as IconUploads);
  await assert.rejects(service.saveSettings({ ownerId: 'owner-id' }, {
    directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', password: 'secret', currentPassword: 'wrong-password',
  }, {} as Request), ForbiddenException);
});

test('Linkora 重新认证会检查可信来源和账号密码', async () => {
  const passwordHash = await argon2.hash('linkora-password');
  const db = { user: { findUnique: async () => ({ passwordHash }) } } as unknown as Database;
  const config = {
    allowedOrigins: [new URL('https://linkora.example.test')], loginWindowMs: 60_000, loginLimit: 5,
  } as AppConfig;
  const auth = new AuthService(db, config);
  const request = { ip: '127.0.0.1', get: () => 'https://linkora.example.test' } as unknown as Request;
  await auth.reauthenticate('owner-id', 'linkora-password', request);
  await assert.rejects(auth.reauthenticate('owner-id', 'wrong-password', request), error => {
    assert.ok(error instanceof ForbiddenException);
    assert.equal(error.getStatus(), 403);
    assert.equal((error.getResponse() as { code: string }).code, 'REAUTHENTICATION_FAILED');
    assert.match(error.message, /当前 Linkora 密码不正确/);
    return true;
  });
});

test('WebDAV 用文件上传验证多层目录可写，随后删除同一个测试文件', async t => {
  const requests: { method: string; path: string; auth: string | undefined; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method!, path: request.url!, auth: request.headers.authorization, body });
      response.writeHead(request.method === 'PUT' ? 201 : request.method === 'DELETE' ? 204 : 404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const result = await new WebDavClient().test({
    directoryUrl: normalizedWebDavDirectory(`http://127.0.0.1:${address.port}/dav/test-backups/`), username: 'test-user',
  }, 'test-app-password');
  assert.deepEqual(result, { reachable: true });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(request => request.method), ['PUT', 'DELETE']);
  assert.match(requests[0].path, /^\/dav\/test-backups\/linkora-webdav-test-[a-f0-9]{32}\.txt$/);
  assert.equal(requests[1].path, requests[0].path);
  assert.equal(requests[0].auth, `Basic ${Buffer.from('test-user:test-app-password').toString('base64')}`);
  assert.equal(requests[1].auth, requests[0].auth);
  assert.equal(requests[0].body, 'Linkora WebDAV connection test\n');
  assert.equal(requests[1].body, '');
});

test('WebDAV 上传失败提供具体提示，并且不会发送删除请求', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, hint] of [[401, '应用密码'], [403, '写入权限'], [404, '完整目录已创建'], [405, 'WebDAV 目录地址'], [409, '上级目录'], [429, '稍后重试']] as const) {
      let calls = 0;
      globalThis.fetch = async (_input, init) => {
        calls++;
        assert.equal(init?.method, 'PUT');
        assert.equal(init?.redirect, 'error');
        return new Response(null, { status });
      };
      await assert.rejects(new WebDavClient().test({ directoryUrl: 'https://cloud.example.test/dav/test-backups', username: 'owner' }, 'secret'), error => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(`HTTP ${status}`));
        assert.ok(error.message.includes(hint));
        return true;
      });
      assert.equal(calls, 1);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('WebDAV 测试文件删除失败时仍可保存配置，并向网页返回清理提示', async () => {
  const key = Buffer.alloc(32, 9);
  let saved = false;
  const db = { webDavSettings: {
    findUnique: async () => null,
    upsert: async ({ create }: { create: { directoryUrl: string; username: string } }) => { saved = true; return create; },
  } } as unknown as Database;
  const auth = { reauthenticate: async () => {} } as unknown as AuthService;
  const service = new BackupsService(db, { webdavCredentialKey: key.toString('base64url') } as AppConfig, auth, {} as IconUploads);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => new Response(null, { status: init?.method === 'PUT' ? 201 : 403 });
  try {
    const result = await service.saveSettings({ ownerId: 'owner' }, {
      directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', password: 'secret', currentPassword: 'linkora-password',
    }, {} as Request);
    assert.equal(saved, true);
    assert.equal(result.configured, true);
    assert.match(result.verificationWarning || '', /自动删除失败（HTTP 403）/);
    assert.match(result.verificationWarning || '', /linkora-webdav-test-[a-f0-9]{32}\.txt/);
    assert.equal('password' in result, false);
    assert.equal('passwordCiphertext' in result, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('WebDAV 清理请求网络异常只产生提示，不掩盖测试上传成功', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'DELETE') throw new Error('test network failure');
    return new Response(null, { status: 201 });
  };
  try {
    const result = await new WebDavClient().test({ directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner' }, 'secret');
    assert.equal(result.reachable, true);
    assert.match(result.warning || '', /清理时网络异常/);
  } finally { globalThis.fetch = originalFetch; }
});

test('WebDAV 验证上传失败时不保存或覆盖已有配置', async () => {
  const db = { webDavSettings: {
    findUnique: async () => null,
    upsert: async () => { throw new Error('must not save failed settings'); },
  } } as unknown as Database;
  const service = new BackupsService(db, { webdavCredentialKey: Buffer.alloc(32).toString('base64url') } as AppConfig,
    { reauthenticate: async () => {} } as unknown as AuthService, {} as IconUploads);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 404 });
  try {
    await assert.rejects(service.saveSettings({ ownerId: 'owner' }, {
      directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', password: 'secret', currentPassword: 'linkora-password',
    }, {} as Request), /HTTP 404/);
  } finally { globalThis.fetch = originalFetch; }
});

test('再次验证时账号已不存在仍返回登录失效', async () => {
  const auth = new AuthService({ user: { findUnique: async () => null } } as unknown as Database, {
    allowedOrigins: [new URL('https://linkora.example.test')], loginWindowMs: 60_000, loginLimit: 5,
  } as AppConfig);
  await assert.rejects(auth.reauthenticate('missing-owner', 'current-password', { ip: '127.0.0.1', get: () => 'https://linkora.example.test' } as unknown as Request), UnauthorizedException);
});

test('备份清单只接受可解析的数据改动时间，归档时间统一转成 ISO', () => {
  const name = 'linkora-2026-12-03T09-00-00-000Z-0123456789abcdef01234567.manifest.json';
  const manifest = (metadata: unknown) => ({ formatVersion: 1, application: 'Linkora', createdAt: '2026-12-03T09:00:00.000Z', includesUploads: false, metadata,
    files: [{ name: name.replace(/\.manifest\.json$/, '.dump'), size: 10, sha256: 'a'.repeat(64) }] });
  const base = { appVersion: '1.0.0', schemaVersion: '202612080001_content_updated_at', counts: { categories: 1, bookmarks: 2, tags: 0 }, databaseVersion: '16.4' };
  assert.equal(validateManifest(name, manifest({ ...base, dataUpdatedAt: '2026-12-03T08:00:00.000Z' })).metadata?.dataUpdatedAt, '2026-12-03T08:00:00.000Z');
  // 旧版本写的清单没有这个字段，仍然可读。
  assert.equal(validateManifest(name, manifest(base)).metadata?.dataUpdatedAt, undefined);
  assert.throws(() => validateManifest(name, manifest({ ...base, dataUpdatedAt: '昨天' })), /备份版本元数据无效/);
  // pg_dump 的 COPY 文本带时区偏移，转成 ISO 才能和接口返回的时间直接比大小。
  assert.equal(archiveTime('2026-12-03 08:00:00.123+00'), '2026-12-03T08:00:00.123Z');
  assert.equal(archiveTime('2026-12-03 16:00:00+08'), '2026-12-03T08:00:00.000Z');
  assert.equal(archiveTime('2026-12-03 08:00:00.123456+00'), '2026-12-03T08:00:00.123Z');
  assert.equal(archiveTime('2026-12-03 13:30:00+05:30'), '2026-12-03T08:00:00.000Z');
  assert.equal(archiveTime('2026-12-03T08:00:00.123Z'), '2026-12-03T08:00:00.123Z');
  assert.equal(archiveTime(null), undefined);
  assert.equal(archiveTime('infinity'), undefined);
  // 清单记录的数据版本：优先改动时间，升级后还没写过数据时退化为账号创建时间，
  // 与 sync-status 给「当前版本」的退化规则一致，否则新备份也记不下版本。
  assert.equal(backupDataVersion({ content_updated_at: '2026-12-03 08:00:00+00', created_at: '2026-11-01 02:00:00+00' }), '2026-12-03T08:00:00.000Z');
  assert.equal(backupDataVersion({ content_updated_at: null, created_at: '2026-11-01 02:00:00+00' }), '2026-11-01T02:00:00.000Z');
  assert.equal(backupDataVersion({ content_updated_at: null, created_at: null }), undefined);
});

test('侧栏同步状态只读取最新一份清单，未配置时不访问 WebDAV', async () => {
  const key = Buffer.alloc(32, 3);
  const config = { webdavCredentialKey: key.toString('base64url') } as AppConfig;
  const newer = 'linkora-2026-12-03T09-00-00-000Z-0123456789abcdef01234567';
  const older = 'linkora-2026-12-01T09-00-00-000Z-fedcba9876543210fedcba98';
  const stored = { id: 'primary', directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner', passwordCiphertext: encryptSecret('app-password', key) };
  const contentUpdatedAt = new Date('2026-12-03T08:00:00.000Z');
  const service = new BackupsService({ webDavSettings: { findUnique: async () => stored }, user: { findFirst: async () => ({ contentUpdatedAt }) } } as unknown as Database,
    config, {} as AuthService, {} as IconUploads);
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let withSnapshot = true;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || 'GET';
    calls.push(`${method} ${decodeURIComponent(url.pathname)}`);
    if (method === 'PROPFIND') {
      const hrefs = [newer, older].map(name => `<d:response><d:href>/dav/linkora/${name}.manifest.json</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('');
      return new Response(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${hrefs}</d:multistatus>`,
        { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
    }
    const name = decodeURIComponent(url.pathname).split('/').pop()!;
    // 新版本写的清单里带着这份备份中数据的改动时间，侧栏据此判断远程与当前谁更新。
    const metadata = { appVersion: '1.0.0', schemaVersion: '202612080001_content_updated_at', counts: { categories: 1, bookmarks: 2, tags: 0 },
      databaseVersion: '16.4', ...(withSnapshot ? { dataUpdatedAt: contentUpdatedAt.toISOString() } : {}) };
    return Response.json({ formatVersion: 1, application: 'Linkora', createdAt: '2026-12-03T09:00:00.000Z', includesUploads: false, metadata,
      files: [{ name: name.replace(/\.manifest\.json$/, '.dump'), size: 10, sha256: 'a'.repeat(64) }] });
  };
  try {
    assert.deepEqual(await service.syncStatus(),
      { configured: true, backupCount: 2, lastBackupAt: '2026-12-03T09:00:00.000Z', remoteUpdatedAt: contentUpdatedAt.toISOString(),
        dataUpdatedAt: contentUpdatedAt.toISOString(), directoryUrl: stored.directoryUrl });
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^PROPFIND \/dav\/linkora\/$/);
    assert.equal(calls[1], `GET /dav/linkora/${newer}.manifest.json`);

    // 旧版本写的清单没有这份时间，远程版本只能留空，由前端退回备份时间做两态判断。
    withSnapshot = false;
    assert.equal((await service.syncStatus()).remoteUpdatedAt, null);
  } finally { globalThis.fetch = originalFetch; }

  const unconfigured = new BackupsService({ webDavSettings: { findUnique: async () => null }, user: { findFirst: async () => null } } as unknown as Database,
    config, {} as AuthService, {} as IconUploads);
  assert.deepEqual(await unconfigured.syncStatus(), { configured: false, backupCount: 0, lastBackupAt: null, remoteUpdatedAt: null, dataUpdatedAt: null, directoryUrl: '' });

  // 刚升级的库还没有改动时间：退化为账号创建时间，侧栏才不会显示「当前版本 —」。
  const upgraded = new BackupsService({ webDavSettings: { findUnique: async () => null },
    user: { findFirst: async () => ({ contentUpdatedAt: null, createdAt: new Date('2026-11-01T02:00:00.000Z') }) } } as unknown as Database,
    config, {} as AuthService, {} as IconUploads);
  assert.equal((await upgraded.syncStatus()).dataUpdatedAt, '2026-11-01T02:00:00.000Z');
});
