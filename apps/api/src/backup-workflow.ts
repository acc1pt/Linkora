import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import type { Request } from 'express';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthService, Viewer } from './auth';
import type { AppConfig } from './config';
import type { Database } from './database';
import type { IconUploads } from './icon-uploads';
import type { StoredWebDavSettings, WebDavClient } from './backups';
import { BACKUP_NAME, readArchiveData, readUploadArchive, type ArchiveTable, type BackupManifest } from './backup-format';
import { categoryLayers, columnsAt, convertArchive, type Compatibility } from './backup-compatibility';
import { extractArchive, replaceDatabase, stageUploads } from './backup-restore';
import { createRecoveryPoint, listRecoveryPoints, loadRecoveryPoint } from './backup-recovery';
import { digestToken, publicJob, RestoreState, stateFailure, validToken, type RestoreJob } from './backup-state';
import { initializeOwner } from './owner-init';

type Credentials = { settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>; password: string };
export interface RestoreChoice { manifestName: string; restoreUploads: boolean; accountMode?: 'preserve' | 'backup' }
interface Prepared {
  id: string; expiresAt: number; ownerId: string | null; revision: number; accountMode: 'preserve' | 'backup';
  tables: Map<string, ArchiveTable>; uploads: Map<string, Buffer>; restoreUploads: boolean;
  compatibility: Compatibility; email: string; categories: number; bookmarks: number; tags: number; createdAt: string;
  keepSessionTokenHash?: string;
}
export class BackupWorkflow {
  private readonly jobs = new Map<string, RestoreJob>();
  private readonly prepared = new Map<string, Prepared>();
  private readonly setupAttempts = new Map<string, { count: number; until: number }>();
  private statePromise?: Promise<RestoreState>;
  constructor(private readonly db: Database, private readonly config: AppConfig, private readonly auth: AuthService,
    private readonly uploads: IconUploads, private readonly webdav: WebDavClient, private readonly operation: { running: boolean },
    private readonly credentials: () => Promise<Credentials>,
    private readonly run: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>,
    private readonly postgres: (url: string, output: string) => { args: string[]; env: NodeJS.ProcessEnv }) {}
  private state() {
    // Do not cache a failed initialization: a transient disk or permission problem must be retryable.
    if (!this.statePromise) {
      const pending = (async () => { const state = new RestoreState(this.config.stateDir); await state.initialize(); return state; })();
      this.statePromise = pending;
      pending.catch(() => { if (this.statePromise === pending) this.statePromise = undefined; });
    }
    return this.statePromise;
  }
  initialize() { return this.state(); }
  private assertIdle() { if (this.operation.running) throw new ConflictException('备份或恢复正在进行，请稍后重试'); }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    // The advisory lock also rejects another process connected to the same database.
    return this.db.$transaction(async tx => {
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(1279872594, 2) AS acquired`;
      if (!lock.acquired) throw new ConflictException('其他实例正在备份或恢复，请稍后重试');
      return work();
    }, { timeout: 30 * 60_000, maxWait: 10_000 });
  }
  async status() {
    if (this.db.restoring) return { required: false, restoring: true, appVersion: this.config.appVersion };
    return { required: !await this.db.user.findFirst({ select: { id: true } }), restoring: false, appVersion: this.config.appVersion };
  }
  async authorizeSetup(request: Request) {
    this.auth.origin(request);
    const now = Date.now(), key = request.ip || 'unknown';
    for (const [ip, value] of this.setupAttempts) if (value.until <= now) this.setupAttempts.delete(ip);
    const attempt = this.setupAttempts.get(key) || { count: 0, until: now + 60_000 };
    attempt.count++; this.setupAttempts.set(key, attempt);
    if (attempt.count > 20) throw new HttpException('初始化验证尝试过多，请一分钟后重试', HttpStatus.TOO_MANY_REQUESTS);
    if (!validToken(request.get('x-setup-token') || '', digestToken(this.config.setupToken))) throw new ForbiddenException('初始化口令不正确，请从服务器读取口令');
    this.assertIdle();
    if (await this.db.user.findFirst({ select: { id: true } })) throw new ConflictException('站点已初始化，请登录后操作');
  }
  async initializeOwner(email: string, password: string, request: Request) {
    await this.authorizeSetup(request);
    this.operation.running = true;
    try { return await this.exclusive(async () => initializeOwner(this.db, email, password)); }
    finally { this.operation.running = false; }
  }
  private migrations() {
    return this.db.$queryRaw<Record<string, string | null>[]>`SELECT migration_name, checksum, finished_at::text, rolled_back_at::text FROM _prisma_migrations`;
  }
  private validateRelations(tables: Map<string, ArchiveTable>) {
    categoryLayers(tables.get('categories')!);
    const owner = tables.get('users')!.rows[0]?.id;
    if (tables.get('users')!.rows.length > 1) throw new BadRequestException('备份包含多个所有者');
    const ids = (table: string, column = 'id') => new Set(tables.get(table)!.rows.map(row => row[column]));
    const categories = ids('categories'), bookmarks = ids('bookmarks'), tags = ids('tags');
    for (const name of ['categories', 'bookmarks', 'tags', 'bookmark_tags', 'bookmark_view_orders']) {
      for (const row of tables.get(name)!.rows) {
        if (row.owner_id !== owner || row.category_id && !categories.has(row.category_id) || row.bookmark_id && !bookmarks.has(row.bookmark_id)
          || row.tag_id && !tags.has(row.tag_id) || row.view_category_id && !categories.has(row.view_category_id)) throw new BadRequestException('备份中存在失效的数据引用，已取消恢复');
      }
    }
    for (const row of tables.get('user_preferences')!.rows) if (row.user_id !== owner) throw new BadRequestException('备份偏好设置的账号不匹配');
    for (const row of tables.get('bookmark_icons')!.rows) if (!bookmarks.has(row.bookmark_id)) throw new BadRequestException('备份图标的书签引用不存在');
  }
  private async prepare(tables: Map<string, ArchiveTable>, files: Map<string, Buffer>, restoreUploads: boolean, choice: 'preserve' | 'backup', createdAt: string, ownerId: string | null) {
    const converted = await convertArchive(tables, await this.migrations());
    this.validateRelations(converted.tables);
    const liveColumns = await this.db.$queryRaw<{ table_name: string; column_name: string }[]>`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`;
    for (const [name, columns] of Object.entries(columnsAt())) {
      if (liveColumns.filter(column => column.table_name === name).map(column => column.column_name).sort().join(',') !== [...columns].sort().join(',')) throw new BadRequestException('当前数据库结构与程序不一致，请先检查部署迁移状态');
    }
    if (restoreUploads) for (const row of converted.tables.get('bookmark_icons')!.rows) {
      if (row.source === 'UPLOAD' && !files.has(row.bookmark_id + '/' + row.upload_key + '.webp')) throw new BadRequestException('备份缺少关联的上传图标，当前数据库未更改');
    }
    const current = await this.db.user.findFirst({ select: { id: true, email: true, contentRevision: true } });
    if ((current?.id || null) !== ownerId) throw new ConflictException('站点账号已改变，请重新打开恢复页面');
    if (!current && choice === 'preserve') throw new BadRequestException('全新站点需要使用备份账号');
    const id = randomBytes(24).toString('hex'), expiresAt = Date.now() + 15 * 60_000;
    const value: Prepared = { id, expiresAt, ownerId, revision: current?.contentRevision || 0, tables, uploads: files, restoreUploads,
      accountMode: choice, compatibility: converted.compatibility, email: choice === 'preserve' ? current!.email : tables.get('users')!.rows[0]?.email || '',
      categories: converted.tables.get('categories')!.rows.length, bookmarks: converted.tables.get('bookmarks')!.rows.length,
      tags: converted.tables.get('tags')!.rows.length, createdAt };
    this.prepared.clear(); this.prepared.set(id, value);
    return { preflightId: id, expiresAt: new Date(expiresAt).toISOString(), compatibility: value.compatibility, email: value.email,
      categories: value.categories, bookmarks: value.bookmarks, tags: value.tags, accountMode: choice, restoreUploads, createdAt,
      current: { categories: await this.db.category.count(), bookmarks: await this.db.bookmark.count() },
      warnings: [!restoreUploads ? '上传图标将改为自动获取；分类、书签、标签和偏好设置会恢复。' : '上传图标通过校验后将一并恢复。',
        '执行前会在当前服务器生成本地恢复点，当前 WebDAV 连接会保留。',
        choice === 'preserve' ? '保留当前账号和密码，恢复后保持登录状态。' : '使用备份中的账号；若与当前账号不同，恢复后需要重新登录。'] };
  }
  async preflight(choice: RestoreChoice, ownerId: string | null) {
    this.assertIdle();
    if (!BACKUP_NAME.test(choice.manifestName)) throw new BadRequestException('请正确选择备份');
    this.operation.running = true;
    let directory: string | undefined;
    try {
      const { settings, password } = await this.credentials();
      const manifest: BackupManifest = await this.webdav.manifest(settings, password, choice.manifestName);
      if (choice.restoreUploads && !manifest.includesUploads) throw new BadRequestException('此备份不包含上传图标');
      directory = await mkdtemp(join(tmpdir(), 'linkora-preflight-'));
      const dump = join(directory, 'database.dump'), sql = join(directory, 'data.sql');
      await this.webdav.download(settings, password, manifest.files[0], dump);
      await extractArchive(this.config.pgRestorePath, dump, sql);
      const tables = await readArchiveData(sql), files = new Map<string, Buffer>();
      if (choice.restoreUploads) {
        const upload = join(directory, 'uploads.tar.gz');
        await this.webdav.download(settings, password, manifest.files[1], upload);
        for (const [name, content] of readUploadArchive(await readFile(upload))) files.set(name, content);
      }
      return await this.prepare(tables, files, choice.restoreUploads, choice.accountMode || (ownerId ? 'preserve' : 'backup'), manifest.createdAt, ownerId);
    } catch (error) {
      throw stateFailure(error, directory || tmpdir());
    } finally { this.operation.running = false; if (directory) await rm(directory, { recursive: true, force: true }); }
  }
  async recoveryPreflight(id: string, ownerId: string | null) {
    this.assertIdle(); this.operation.running = true;
    try {
      const point = await loadRecoveryPoint(this.config, id), icons = point.tables.get('bookmark_icons')!;
      const valid = icons.rows.filter(row => row.source !== 'UPLOAD' || point.files.has(row.bookmark_id + '/' + row.upload_key + '.webp'));
      const missing = icons.rows.length - valid.length;
      point.tables.set('bookmark_icons', { ...icons, rows: valid });
      const result = await this.prepare(point.tables, point.files, true, 'backup', point.record.createdAt, ownerId);
      if (missing) result.warnings.push('恢复点中 ' + missing + ' 个原已缺失的上传图标将改为自动获取。');
      return result;
    }
    finally { this.operation.running = false; }
  }
  recoveries() { return listRecoveryPoints(this.config); }
  private async authorizeExecution(ownerId: string | null, password: string, request: Request) {
    if (ownerId) await this.auth.reauthenticate(ownerId, password, request);
    else await this.authorizeSetup(request);
  }
  private take(id: string, ownerId: string | null) {
    const value = this.prepared.get(id);
    if (!value || value.expiresAt < Date.now() || value.ownerId !== ownerId) throw new ConflictException('检查结果已过期，请重新检查备份');
    this.prepared.delete(id);
    return value;
  }
  async start(id: string, ownerId: string | null, password: string, confirmed: boolean, request: Request, sessionTokenHash?: string) {
    if (confirmed !== true) throw new BadRequestException('请先确认将覆盖当前数据');
    this.assertIdle(); await this.authorizeExecution(ownerId, password, request); this.assertIdle();
    const prepared = this.take(id, ownerId);
    // 是否保留会话由恢复后的账号决定：仍是同一账号就无需重新登录，跨账号则必须重登。
    prepared.keepSessionTokenHash = sessionTokenHash;
    this.operation.running = true;
    try {
      const state = await this.state(), token = randomBytes(32).toString('base64url'), now = new Date().toISOString();
      const job: RestoreJob = { id: randomBytes(16).toString('hex'), tokenHash: digestToken(token), createdAt: now, updatedAt: now, state: 'running', phase: '等待恢复', progress: 5 };
      await state.save(job);
      this.jobs.set(job.id, job);
      if (this.jobs.size > 10) this.jobs.delete(this.jobs.keys().next().value!);
      void this.execute(prepared, job, state).catch(() => { /* execute records all errors; no credentials are logged. */ });
      return { ...publicJob(job), token };
    } catch (error) { this.operation.running = false; throw error; }
  }
  async job(id: string, token: string) {
    const job = this.jobs.get(id) || await (await this.state()).read(id);
    if (!validToken(token, job.tokenHash)) throw new ForbiddenException('恢复进度凭证无效，请从原浏览器查看');
    return publicJob(job);
  }
  private async execute(prepared: Prepared, job: RestoreJob, state: RestoreState) {
    const update = async (phase: string, progress: number) => { Object.assign(job, { phase, progress, updatedAt: new Date().toISOString() }); await state.save(job); };
    let counts: Awaited<ReturnType<typeof replaceDatabase>> | undefined;
    try {
      await this.exclusive(async () => {
        this.db.restoring = true;
        await update('正在创建本地恢复点', 15);
        const current = await this.db.user.findFirst({ select: { id: true, contentRevision: true } });
        if ((current?.id || null) !== prepared.ownerId || (current?.contentRevision || 0) !== prepared.revision) throw new ConflictException('检查后数据已改变，请重新检查备份');
        const point = await createRecoveryPoint(this.config, this.db, this.uploads.directory, this.run, this.postgres, prepared.createdAt);
        job.recoveryId = point.id;
        await update('正在准备上传图标', 45);
        if (prepared.restoreUploads) await stageUploads(this.uploads.directory, prepared.uploads);
        await update('正在写入数据库', 70);
        counts = await replaceDatabase(this.db, prepared.tables, prepared.restoreUploads, { accountMode: prepared.accountMode, expectedOwnerId: prepared.ownerId, expectedRevision: prepared.revision, keepSessionTokenHash: prepared.keepSessionTokenHash });
      });
    } catch (error) {
      Object.assign(job, { state: 'failed', phase: '恢复未完成', error: error instanceof HttpException ? error.message : '恢复未能完成，请检查站点数据；本地恢复点可用于还原。', updatedAt: new Date().toISOString() });
      await state.save(job).catch(() => undefined);
      return;
    } finally {
      // 数据提交后再解除恢复标记，避免页面在此时刷新拿到 503 而退回未登录状态。
      this.db.restoring = false; this.operation.running = false;
    }
    Object.assign(job, { state: 'completed', result: { ...counts!, email: prepared.email, accountMode: prepared.accountMode } });
    try { await update('恢复完成', 100); }
    catch {
      job.error = '数据已恢复，但最后的进度记录无法保存，请检查服务器磁盘空间。';
      // 磁盘上仍是 running 时，服务重启会把这次成功的恢复标成「被中断」，与实际结果相反；再写一次终态。
      await state.save(job).catch(() => undefined);
    }
  }
  async legacyRestore(viewer: Viewer, choice: RestoreChoice & { currentPassword: string; confirmed: boolean }, request: Request) {
    if (choice.confirmed !== true || !BACKUP_NAME.test(choice.manifestName)) throw new BadRequestException('请正确选择备份并确认覆盖当前数据');
    await this.auth.reauthenticate(viewer.ownerId!, choice.currentPassword, request);
    const preflight = await this.preflight({ ...choice, accountMode: choice.accountMode || 'backup' }, viewer.ownerId!);
    const receipt = await this.start(preflight.preflightId, viewer.ownerId!, choice.currentPassword, choice.confirmed, request, viewer.tokenHash);
    // Compatibility endpoint for older clients. New clients poll the durable job endpoint.
    let job = await (await this.state()).read(receipt.id);
    while (job.state === 'running') { await new Promise(resolve => setTimeout(resolve, 100)); job = await (await this.state()).read(receipt.id); }
    if (job.state !== 'completed') throw new BadRequestException(job.error || '恢复未完成');
    return { restored: true, createdAt: preflight.createdAt, includesUploads: choice.restoreUploads, ...job.result, recoveryId: job.recoveryId };
  }
}
