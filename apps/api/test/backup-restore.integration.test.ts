import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import request from 'supertest';
import sharp from 'sharp';
import type { INestApplication } from '@nestjs/common';
import { createApplication } from '../src/app';
import { Database } from '../src/database';
import { AppConfig } from '../src/config';
import { IconUploads } from '../src/icon-uploads';
import { initializeOwner } from '../src/owner-init';
import { extractArchive, replaceDatabase } from '../src/backup-restore';
import { readArchiveData } from '../src/backup-format';
import { seedFixtures, TEST_EMAIL, TEST_PASSWORD } from './fixtures';

assert.equal(process.env.NODE_ENV, 'test');
assert.ok(new URL(process.env.DATABASE_URL || '').pathname.endsWith('_test'));
process.env.SITE_URL = 'http://127.0.0.1:5173';
process.env.LOGIN_LIMIT = '1000';
process.env.WEBDAV_CREDENTIAL_KEY = randomBytes(32).toString('base64url');
const origin = process.env.SITE_URL, prefix = '/api/v1';

describe('网页 WebDAV 备份与恢复的真实 PostgreSQL 验证', () => {
  let app: INestApplication, db: Database, directory: string, davUrl: string;
  let fixture: Awaited<ReturnType<typeof seedFixtures>>;
  let cloudReads = 0;
  const files = new Map<string, Buffer>();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Basic ' + Buffer.from('test-user:test-app-password').toString('base64')) { res.writeHead(401).end(); return; }
    const name = decodeURIComponent((req.url || '').split('/').pop() || '');
    if (req.method === 'PROPFIND') {
      assert.equal(req.headers.depth, '1');
      res.writeHead(207, { 'Content-Type': 'application/xml' }).end('<d:multistatus xmlns:d="DAV:">' + [...files.keys()].map(key => '<d:response><d:href>/dav/test-backups/' + key + '</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('') + '</d:multistatus>');
    } else if (req.method === 'PUT') {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      files.set(name, Buffer.concat(chunks)); res.writeHead(201).end();
    } else if (req.method === 'DELETE') { files.delete(name); res.writeHead(204).end(); }
    else if (req.method === 'GET') { cloudReads++; if (files.has(name)) res.writeHead(200).end(files.get(name)); else res.writeHead(404).end(); }
    else res.writeHead(405).end();
  });
  const api = () => request(app.getHttpServer());
  type Login = { cookie: string; csrf: string };
  const login = async (email = TEST_EMAIL, password = TEST_PASSWORD): Promise<Login> => {
    const result = await api().post(prefix + '/auth/login').set('Origin', origin).send({ email, password }).expect(201);
    return { cookie: (result.headers['set-cookie'] as unknown as string[])[0].split(';')[0], csrf: result.body.csrfToken };
  };
  const authorized = (call: request.Test, auth: Login) => call.set('Cookie', auth.cookie).set('Origin', origin).set('X-CSRF-Token', auth.csrf);
  const configure = async (auth: Login) => {
    await authorized(api().put(prefix + '/backups/webdav'), auth).send({ directoryUrl: davUrl, username: 'test-user', password: 'test-app-password', currentPassword: TEST_PASSWORD }).expect(200);
  };
  const backup = async (auth: Login, includeUploads = false) => {
    const result = await authorized(api().post(prefix + '/backups'), auth).send({ includeUploads }).expect(201);
    return result.body.files.find((name: string) => name.endsWith('.manifest.json')) as string;
  };
  const body = (manifestName: string, restoreUploads = false, currentPassword = TEST_PASSWORD) => ({ manifestName, restoreUploads, currentPassword, confirmed: true });
  const dumpTables = async (manifestName: string) => {
    const manifest = JSON.parse(files.get(manifestName)!.toString());
    const dump = join(directory, 'verify.dump'), sql = join(directory, 'verify.sql');
    await writeFile(dump, files.get(manifest.files[0].name)!);
    await extractArchive(process.env.PG_RESTORE_PATH || 'pg_restore', dump, sql);
    return readArchiveData(sql);
  };

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'linkora-http-restore-test-'));
    process.env.APP_STATE_DIR = join(directory, 'control');
    process.env.ICON_CACHE_DIR = join(directory, 'cache'); process.env.ICON_UPLOAD_DIR = join(directory, 'uploads');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    davUrl = 'http://127.0.0.1:' + address.port + '/dav/test-backups';
    db = new Database(); await db.$connect(); app = await createApplication(false); await app.init();
  });
  beforeEach(async () => { files.clear(); cloudReads = 0; await db.webDavSettings.deleteMany(); fixture = await seedFixtures(db); });
  after(async () => {
    await app?.close(); await db?.$disconnect(); await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('已有部署可恢复书签、分类、特殊字符、偏好、标签、排序和上传图标，并保留当前账号的会话与 WebDAV', async () => {
    const auth = await login(); await configure(auth);
    const notes = '中文\t制表符\n换行\r回车\\反斜杠\n\\.\n\\! touch /tmp/untrusted';
    await db.bookmark.update({ where: { id: fixture.ids.github }, data: { notes } });
    await db.userPreferences.upsert({ where: { userId: fixture.ownerId }, create: { userId: fixture.ownerId, expandedCategories: [fixture.ids.root], theme: 'dark' }, update: { expandedCategories: [fixture.ids.root], theme: 'dark' } });
    await db.bookmarkViewOrder.create({ data: { ownerId: fixture.ownerId, viewCategoryId: fixture.ids.root, bookmarkId: fixture.ids.github, position: 0 } });
    const image = await sharp({ create: { width: 4, height: 4, channels: 4, background: '#7867e9' } }).webp().toBuffer();
    const uploads = app.get(IconUploads);
    const uploadKey = await uploads.prepare(fixture.ids.github, { buffer: image, mimetype: 'image/webp' });
    await db.bookmarkIcon.create({ data: { bookmarkId: fixture.ids.github, source: 'UPLOAD', version: randomUUID(), uploadKey: uploadKey } });
    const manifestName = await backup(auth, true);
    const list = await authorized(api().get(prefix + '/backups'), auth).expect(200);
    assert.equal(list.body.backups.length, 1); assert.equal(list.body.backups[0].includesUploads, true);
    const imagePath = join(uploads.directory, fixture.ids.github, uploadKey + '.webp');
    const originalImage = await readFile(imagePath); await rm(imagePath);
    await db.bookmark.update({ where: { id: fixture.ids.github }, data: { title: '恢复前的修改', notes: 'changed' } });
    await db.category.update({ where: { id: fixture.ids.root }, data: { name: 'modified' } });
    const restored = await authorized(api().post(prefix + '/backups/restore'), auth).send(body(manifestName, true)).expect(201);
    assert.equal(restored.body.bookmarks, 6); assert.equal(restored.body.categories, 8);
    assert.equal((await db.bookmark.findUniqueOrThrow({ where: { id: fixture.ids.github } })).notes, notes);
    assert.equal((await db.bookmark.findUniqueOrThrow({ where: { id: fixture.ids.github } })).title, 'GitHub');
    assert.equal(await db.bookmarkTag.count(), 5); assert.equal(await db.bookmarkViewOrder.count(), 1);
    assert.equal((await db.userPreferences.findUniqueOrThrow({ where: { userId: fixture.ownerId } })).theme, 'dark');
    assert.deepEqual((await db.userPreferences.findUniqueOrThrow({ where: { userId: fixture.ownerId } })).expandedCategories, [fixture.ids.root]);
    assert.equal(await db.session.count(), 1); assert.equal(await db.webDavSettings.count(), 1);
    assert.ok((await readFile(imagePath)).equals(originalImage));
    await authorized(api().get(prefix + '/backups'), auth).expect(200);
  });

  test('新部署初始化临时账号后，可恢复云端账号和数据库且无需 CREATEDB 权限', async () => {
    const auth = await login(); await configure(auth); const manifestName = await backup(auth);
    await db.$executeRaw      `TRUNCATE TABLE users CASCADE`;
    const temporaryPassword = 'Temporary-restore-password-2026!';
    await initializeOwner(db, 'temporary@example.test', temporaryPassword);
    const fresh = await login('temporary@example.test', temporaryPassword);
    await authorized(api().post(prefix + '/backups/restore'), fresh).send(body(manifestName, false, temporaryPassword)).expect(201);
    assert.equal((await db.user.findFirstOrThrow()).email, TEST_EMAIL);
    assert.equal(await db.bookmark.count(), 6); assert.equal(await db.webDavSettings.count(), 1);
    await login();
  });

  test('拒绝无效恢复请求，密码错误保留会话并允许使用正确密码重试', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth); cloudReads = 0;
    await api().post(prefix + '/backups/restore').send(body(name)).expect(401);
    await api().post(prefix + '/backups/restore').set('Cookie', auth.cookie).set('Origin', origin).send(body(name)).expect(403);
    const failed = await authorized(api().post(prefix + '/backups/restore'), auth).send(body(name, false, 'Wrong-password-2026!')).expect(403);
    assert.equal(failed.body.code, 'REAUTHENTICATION_FAILED');
    assert.match(failed.body.message, /当前 Linkora 密码不正确/);
    const stillLoggedIn = await authorized(api().get(prefix + '/auth/me'), auth).expect(200);
    assert.equal(stillLoggedIn.body.authenticated, true); assert.equal(stillLoggedIn.body.csrfToken, auth.csrf);
    assert.equal(await db.session.count(), 1);
    await authorized(api().post(prefix + '/backups/restore'), auth).send({ ...body(name), confirmed: false }).expect(400);
    assert.equal(cloudReads, 0); assert.equal(await db.bookmark.count(), 6);
    await authorized(api().post(prefix + '/backups/restore'), auth).send(body(name)).expect(201);
    assert.equal(await db.bookmark.count(), 6); assert.equal(await db.session.count(), 1);
  });

  test('保存 WebDAV 配置时密码错误保留会话、原配置及继续保存能力', async () => {
    const auth = await login(); await configure(auth);
    const original = await db.webDavSettings.findFirstOrThrow(); cloudReads = 0;
    const failed = await authorized(api().put(prefix + '/backups/webdav'), auth).send({ directoryUrl: davUrl, username: 'changed', password: 'new-app-password', currentPassword: 'Wrong-password-2026!' }).expect(403);
    assert.equal(failed.body.code, 'REAUTHENTICATION_FAILED');
    const saved = await db.webDavSettings.findFirstOrThrow();
    assert.equal(saved.username, 'test-user'); assert.ok(saved.passwordCiphertext === original.passwordCiphertext);
    const me = await authorized(api().get(prefix + '/auth/me'), auth).expect(200);
    assert.equal(me.body.authenticated, true); assert.equal(await db.session.count(), 1);
    assert.equal(cloudReads, 0); await configure(auth);
  });

  test('云端归档被篡改或丢失时拒绝写入，当前会话和数据保留', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    const manifest = JSON.parse(files.get(name)!.toString()); const key = manifest.files[0].name;
    const changed = Buffer.from(files.get(key)!); changed[changed.length - 1] ^= 1; files.set(key, changed);
    await authorized(api().post(prefix + '/backups/restore'), auth).send(body(name)).expect(400);
    assert.equal(await db.bookmark.count(), 6); assert.equal(await db.session.count(), 1);
    files.delete(key);
    await authorized(api().post(prefix + '/backups/restore'), auth).send(body(name)).expect(502);
    assert.equal(await db.bookmark.count(), 6);
  });

  test('写入约束错误回滚整个事务，迁移版本不一致在清空数据前拒绝', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    const tables = await dumpTables(name);
    tables.get('bookmarks')!.rows[0].owner_id = randomUUID();
    await assert.rejects(replaceDatabase(db, tables, false));
    assert.equal(await db.bookmark.count(), 6); assert.equal(await db.category.count(), 8); assert.equal(await db.session.count(), 1);
    const incompatible = await dumpTables(name);
    incompatible.get('_prisma_migrations')!.rows[0].checksum = '0'.repeat(64);
    await assert.rejects(replaceDatabase(db, incompatible, false), /迁移版本/);
    assert.equal(await db.bookmark.count(), 6);
  });

  test('Windows 换行格式的备份可恢复到 Linux，目标迁移记录保持不变', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    const tables = await dumpTables(name);
    const query = 'SELECT migration_name, checksum FROM _prisma_migrations ORDER BY migration_name';
    const original = await db.$queryRawUnsafe<{ migration_name: string; checksum: string }[]>(query);
    for (const migration of tables.get('_prisma_migrations')!.rows) {
      if (!migration.finished_at || migration.rolled_back_at) continue;
      const content = await readFile(join(__dirname, '../../prisma/migrations', migration.migration_name!, 'migration.sql'), 'utf8');
      migration.checksum = createHash('sha256').update(content.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')).digest('hex');
    }
    assert.ok(tables.get('_prisma_migrations')!.rows.some(migration => original.find(row => row.migration_name === migration.migration_name)?.checksum !== migration.checksum));
    await db.bookmark.update({ where: { id: fixture.ids.github }, data: { title: '恢复前临时修改' } });
    const restored = await replaceDatabase(db, tables, false);
    assert.equal(restored.bookmarks, 6); assert.equal(restored.categories, 8);
    assert.equal((await db.bookmark.findUniqueOrThrow({ where: { id: fixture.ids.github } })).title, 'GitHub');
    assert.equal(await db.session.count(), 0); assert.equal(await db.webDavSettings.count(), 1);
    assert.deepEqual(await db.$queryRawUnsafe(query), original);
  });
  async function waitForJob(receipt: { id: string; token: string }) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const result = await api().get(prefix + '/backups/jobs/' + receipt.id).set('X-Restore-Token', receipt.token).expect(200);
      if (result.body.state !== 'running') return result.body;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Restore job did not finish');
  }
  const clearContent = async () => db.$executeRawUnsafe('TRUNCATE TABLE users, sessions, categories, bookmarks, tags, bookmark_tags, bookmark_icons, bookmark_view_orders, user_preferences');

  test('新恢复流程保留不同 ID 的当前账号，错误密码不创建任务，恢复后可从本地恢复点还原', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    await clearContent();
    const current = await initializeOwner(db, 'current-owner@example.test', 'Current-owner-2026!');
    const currentAuth = await login(current.email, 'Current-owner-2026!');
    const passwordBefore = (await db.user.findFirstOrThrow()).passwordHash;
    const checked = await authorized(api().post(prefix + '/backups/preflight'), currentAuth).send({ manifestName: name, restoreUploads: false, accountMode: 'preserve' }).expect(201);
    assert.equal(checked.body.email, current.email); assert.equal(checked.body.current.bookmarks, 0); assert.equal(checked.body.bookmarks, 6);
    const failed = await authorized(api().post(prefix + '/backups/restore-jobs'), currentAuth).send({ preflightId: checked.body.preflightId, currentPassword: 'Wrong-password-2026!', confirmed: true }).expect(403);
    assert.equal(failed.body.code, 'REAUTHENTICATION_FAILED'); assert.equal(await db.session.count(), 1);
    const started = await authorized(api().post(prefix + '/backups/restore-jobs'), currentAuth).send({ preflightId: checked.body.preflightId, currentPassword: 'Current-owner-2026!', confirmed: true }).expect(201);
    const completed = await waitForJob(started.body); assert.equal(completed.state, 'completed', completed.error);
    const restoredOwner = await db.user.findFirstOrThrow(); assert.equal(restoredOwner.id, current.id); assert.equal(restoredOwner.email, current.email); assert.equal(restoredOwner.passwordHash, passwordBefore);
    assert.equal(await db.bookmark.count({ where: { ownerId: current.id } }), 6); assert.equal(await db.category.count({ where: { ownerId: current.id } }), 8);
    assert.equal(await db.userPreferences.count({ where: { userId: current.id } }), 1); assert.equal(await db.session.count(), 1);
    assert.equal(completed.result.sessionPreserved, true);
    const nextAuth = await login(current.email, 'Current-owner-2026!');
    const local = await authorized(api().get(prefix + '/backups/recovery-points'), nextAuth).expect(200);
    assert.ok(local.body.some((point: { id: string }) => point.id === completed.recoveryId));
    const rollback = await authorized(api().post(prefix + '/backups/recovery-points/preflight'), nextAuth).send({ recoveryId: completed.recoveryId }).expect(201);
    const rollbackStarted = await authorized(api().post(prefix + '/backups/restore-jobs'), nextAuth).send({ preflightId: rollback.body.preflightId, currentPassword: 'Current-owner-2026!', confirmed: true }).expect(201);
    const rolledBack = await waitForJob(rollbackStarted.body); assert.equal(rolledBack.state, 'completed', rolledBack.error);
    assert.equal(await db.bookmark.count(), 0); assert.equal((await db.user.findFirstOrThrow()).email, current.email);
  });

  test('全新站点使用初始化口令直接恢复云端备份，无需临时账号；空站点恢复点也可还原', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    await clearContent(); await db.webDavSettings.deleteMany();
    const setupToken = app.get(AppConfig).setupToken;
    const setup = (call: request.Test) => call.set('Origin', origin).set('X-Setup-Token', setupToken);
    assert.equal((await api().get(prefix + '/setup/status').expect(200)).body.required, true);
    await setup(api().post(prefix + '/setup/webdav')).send({ directoryUrl: davUrl, username: 'test-user', password: 'test-app-password' }).expect(201);
    const checked = await setup(api().post(prefix + '/setup/preflight')).send({ manifestName: name, restoreUploads: false }).expect(201);
    assert.equal(checked.body.email, TEST_EMAIL); assert.equal(checked.body.current.bookmarks, 0);
    const started = await setup(api().post(prefix + '/setup/restore-jobs')).send({ preflightId: checked.body.preflightId, confirmed: true }).expect(201);
    const completed = await waitForJob(started.body); assert.equal(completed.state, 'completed', completed.error);
    assert.equal(await db.user.count(), 1); assert.equal(await db.bookmark.count(), 6); assert.equal(await db.webDavSettings.count(), 1);
    await setup(api().post(prefix + '/setup/backups')).expect(409);
    const restoredAuth = await login();
    const rollback = await authorized(api().post(prefix + '/backups/recovery-points/preflight'), restoredAuth).send({ recoveryId: completed.recoveryId }).expect(201);
    assert.equal(rollback.body.email, '');
    const rollbackStarted = await authorized(api().post(prefix + '/backups/restore-jobs'), restoredAuth).send({ preflightId: rollback.body.preflightId, currentPassword: TEST_PASSWORD, confirmed: true }).expect(201);
    const done = await waitForJob(rollbackStarted.body); assert.equal(done.state, 'completed', done.error); assert.equal(await db.user.count(), 0);
    assert.equal((await api().get(prefix + '/setup/status').expect(200)).body.required, true);
  });

  test('检查之后修改数据会阻止执行，过期检查不能再次使用', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth);
    const checked = await authorized(api().post(prefix + '/backups/preflight'), auth).send({ manifestName: name, restoreUploads: false, accountMode: 'preserve' }).expect(201);
    await db.write(fixture.ownerId, tx => tx.bookmark.update({ where: { id: fixture.ids.github }, data: { title: '检查后新修改' } }));
    const started = await authorized(api().post(prefix + '/backups/restore-jobs'), auth).send({ preflightId: checked.body.preflightId, currentPassword: TEST_PASSWORD, confirmed: true }).expect(201);
    const completed = await waitForJob(started.body); assert.equal(completed.state, 'failed'); assert.match(completed.error, /数据已改变/);
    assert.equal((await db.bookmark.findUniqueOrThrow({ where: { id: fixture.ids.github } })).title, '检查后新修改');
    await authorized(api().post(prefix + '/backups/restore-jobs'), auth).send({ preflightId: checked.body.preflightId, currentPassword: TEST_PASSWORD, confirmed: true }).expect(409);
  });

  test('已知旧结构可转换后写入，目标迁移记录始终保留', async () => {
    const auth = await login(); await configure(auth); const name = await backup(auth), tables = await dumpTables(name);
    tables.get('_prisma_migrations')!.rows = tables.get('_prisma_migrations')!.rows.filter(row => row.migration_name! <= '202611020003_display_preferences');
    tables.delete('bookmark_view_orders');
    tables.get('bookmarks')!.columns = tables.get('bookmarks')!.columns.filter(column => column !== 'sort_order');
    for (const row of tables.get('bookmarks')!.rows) delete row.sort_order;
    // 迁移 10、11 新增的列在旧结构里还不存在，构造旧备份时一并去掉。
    const preferences = tables.get('user_preferences')!;
    preferences.columns = preferences.columns.filter(column => column !== 'quick_order');
    for (const row of preferences.rows) delete row.quick_order;
    const users = tables.get('users')!;
    users.columns = users.columns.filter(column => column !== 'content_updated_at');
    for (const row of users.rows) delete row.content_updated_at;
    const history = await db.$queryRaw`SELECT migration_name, checksum FROM _prisma_migrations ORDER BY migration_name`;
    await replaceDatabase(db, tables, false);
    assert.equal(await db.bookmark.count(), 6);
    assert.deepEqual(await db.$queryRaw`SELECT migration_name, checksum FROM _prisma_migrations ORDER BY migration_name`, history);
    const ordered = await db.bookmark.findMany({ where: { categoryId: fixture.ids.root }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    assert.deepEqual(ordered.map(row => row.sortOrder), ordered.map((_, index) => index));
  });

  test('不同父分类下的同名子分类能够完整恢复', async () => {
    const auth = await login(); await configure(auth);
    const first = await db.category.create({ data: { ownerId: fixture.ownerId, name: '同名测试根一' } });
    const second = await db.category.create({ data: { ownerId: fixture.ownerId, name: '同名测试根二' } });
    await db.category.createMany({ data: [{ ownerId: fixture.ownerId, parentId: first.id, name: '同名子分类' }, { ownerId: fixture.ownerId, parentId: second.id, name: '同名子分类' }] });
    const name = await backup(auth); await authorized(api().post(prefix + '/backups/restore'), auth).send(body(name)).expect(201);
    assert.equal(await db.category.count({ where: { name: '同名子分类' } }), 2); assert.equal(await db.category.count(), 12);
  });

  test('没有上传图标时仍可选择包含图标的完整备份', async () => {
    const auth = await login(); await configure(auth);
    await rm(app.get(IconUploads).directory, { recursive: true, force: true });
    const name = await backup(auth, true);
    const checked = await authorized(api().post(prefix + '/backups/preflight'), auth).send({ manifestName: name, restoreUploads: true, accountMode: 'preserve' }).expect(201);
    assert.equal(checked.body.bookmarks, 6);
  });

});
