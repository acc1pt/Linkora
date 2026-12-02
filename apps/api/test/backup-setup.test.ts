import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Global, Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import request from 'supertest';
import { BackupsModule } from '../src/backups';
import { Database } from '../src/database';
import { configureHttp } from '../src/http';
import { digestToken, RestoreState } from '../src/backup-state';

const origin = 'http://localhost:8080', token = 't'.repeat(43), jobToken = 'j'.repeat(43);
let owner: { id: string; email: string } | null = null, app: INestApplication, directory: string;
const db = {
  restoring: false,
  user: { findFirst: async () => owner, create: async ({ data }: { data: { email: string } }) => { owner = { id: 'owner-id', email: data.email }; return owner; } },
  $transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: async () => [{ acquired: true }] }),
};
@Global() @Module({ providers: [{ provide: Database, useValue: db }], exports: [Database] }) class TestDatabase {}
@Module({ imports: [TestDatabase, BackupsModule] }) class TestApp {}
const api = () => request(app.getHttpServer());

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'linkora-setup-api-'));
  process.env.SITE_URL = origin; process.env.APP_STATE_DIR = directory; process.env.LINKORA_SETUP_TOKEN = token;
  app = await NestFactory.create(TestApp, { logger: false }); configureHttp(app); await app.init();
  const state = new RestoreState(directory); await state.save({ id: 'a'.repeat(32), tokenHash: digestToken(jobToken), state: 'completed', phase: '恢复完成', progress: 100, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
});
after(async () => { await app?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

test('首次启动仅公开是否需要初始化，不公开服务器口令', async () => {
  const result = await api().get('/api/v1/setup/status').expect(200);
  assert.equal(result.body.required, true); assert.equal(JSON.stringify(result.body).includes(token), false);
  await api().get('/api/v1/backups').expect(401);
});
test('初始化写入需要服务器口令和可信来源', async () => {
  const body = { email: 'owner@example.test', password: 'Linkora-demo-2026' };
  await api().post('/api/v1/setup/owner').set('Origin', origin).send(body).expect(403);
  await api().post('/api/v1/setup/owner').set('Origin', 'https://evil.example').set('X-Setup-Token', token).send(body).expect(403);
  assert.equal(owner, null);
});
test('恢复时进度端点仍可访问，进度凭证仅能读取自己的任务', async () => {
  db.restoring = true;
  try {
    await api().get('/api/v1/auth/me').expect(503);
    await api().get('/api/v1/backups/jobs/' + 'a'.repeat(32)).expect(403);
    const result = await api().get('/api/v1/backups/jobs/' + 'a'.repeat(32)).set('X-Restore-Token', jobToken).expect(200);
    assert.equal(result.body.state, 'completed'); assert.equal('tokenHash' in result.body, false); assert.equal('token' in result.body, false);
    const status = await api().get('/api/v1/setup/status').expect(200); assert.equal(status.body.restoring, true);
    await api().post('/api/v1/backups/restore-jobs').set('X-Restore-Token', jobToken).send({}).expect(503);
  } finally { db.restoring = false; }
});
test('创建账号后初始化入口立即关闭，保留只读进度访问', async () => {
  await api().post('/api/v1/setup/owner').set('Origin', origin).set('X-Setup-Token', token).send({ email: 'owner@example.test', password: 'Linkora-demo-2026' }).expect(201);
  assert.ok(owner);
  const status = await api().get('/api/v1/setup/status').expect(200); assert.equal(status.body.required, false);
  await api().post('/api/v1/setup/owner').set('Origin', origin).set('X-Setup-Token', token).send({ email: 'other@example.test', password: 'Linkora-demo-2026' }).expect(409);
  await api().post('/api/v1/setup/backups').set('Origin', origin).set('X-Setup-Token', token).expect(409);
  await api().get('/api/v1/backups/jobs/' + 'a'.repeat(32)).set('X-Restore-Token', jobToken).expect(200);
});
