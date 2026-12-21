import { BadGatewayException, BadRequestException, Body, Controller, Get, HttpException, Injectable, Module, OnModuleInit, Param, Post, Put, Req, ServiceUnavailableException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { Equals, IsBoolean, IsEmail, IsIn, IsOptional, IsString, IsUrl, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { createCipheriv, createHash, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { open } from 'node:fs/promises';
import type { Request } from 'express';
import { AuthModule, AuthService, ControlAccess, Identity, type Viewer } from './auth';
import { AppConfig } from './config';
import { Database } from './database';
import { IconUploads, IconUploadsModule } from './icon-uploads';

import { BACKUP_NAME, backupDataVersion, manifestNames, readArchiveData, validateManifest, type BackupFile, type BackupManifest } from './backup-format';
import { stateFailure } from './backup-state';
import { extractArchive } from './backup-restore';
import { BackupWorkflow } from './backup-workflow';

const clean = ({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value;
const SETTINGS_ID = 'primary';
const REQUEST_TIMEOUT_MS = 30_000;

export class WebDavSettingsDto {
  @ApiProperty({ maxLength: 2048 }) @Transform(clean)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false, max_allowed_length: 2048 }) @MaxLength(2048)
  directoryUrl!: string;

  @ApiProperty({ maxLength: 254 }) @Transform(clean) @IsString() @MinLength(1) @MaxLength(254)
  username!: string;

  @ApiProperty({ required: false, maxLength: 1024 })
  @ValidateIf((_, value) => value !== undefined && value !== '') @IsString() @MinLength(1) @MaxLength(1024)
  password?: string;

  @ApiProperty({ maxLength: 1024 }) @IsString() @MinLength(8) @MaxLength(1024)
  currentPassword!: string;
}

export class BackupRunDto {
  @ApiProperty({ default: false }) @IsBoolean()
  includeUploads!: boolean;
}

export class BackupPreflightDto {
  @ApiProperty() @IsString() @MaxLength(200) manifestName!: string;
  @ApiProperty() @IsBoolean() restoreUploads!: boolean;
  @ApiProperty({ required: false, enum: ['preserve', 'backup'] }) @IsOptional() @IsIn(['preserve', 'backup']) accountMode?: 'preserve' | 'backup';
}
// 旧版客户端提交 confirmation: '覆盖当前数据'，新版改为勾选 confirmed: true。
// 两个字段都保留，升级后仍停留在旧页面的浏览器不会因为字段缺失而恢复失败。
export const RESTORE_CONFIRMATION = '覆盖当前数据';
const CONFIRM_MESSAGE = '请先确认将覆盖当前数据';
export const restoreConfirmed = (value: { confirmed?: unknown; confirmation?: unknown }) =>
  value.confirmed === true || value.confirmation === RESTORE_CONFIRMATION;
export class BackupRestoreDto extends BackupPreflightDto {
  @ApiProperty({ maxLength: 1024 }) @IsString() @MinLength(1) @MaxLength(1024) currentPassword!: string;
  @ApiProperty({ type: Boolean, required: false, description: '勾选“我已了解恢复会覆盖当前数据”后为 true' })
  @ValidateIf(object => object.confirmation === undefined)
  @Equals(true, { message: CONFIRM_MESSAGE }) confirmed?: boolean;
  @ApiProperty({ required: false, deprecated: true, enum: [RESTORE_CONFIRMATION], description: '旧版客户端的文字确认，仅用于兼容' })
  @IsOptional() @IsString() @Equals(RESTORE_CONFIRMATION, { message: CONFIRM_MESSAGE }) confirmation?: string;
}
export class RestoreJobDto {
  @ApiProperty() @IsString() @MinLength(48) @MaxLength(48) preflightId!: string;
  @ApiProperty({ maxLength: 1024, required: false }) @IsOptional() @IsString() @MaxLength(1024) currentPassword?: string;
  @ApiProperty({ type: Boolean, required: false, description: '勾选“我已了解恢复会覆盖当前数据”后为 true' })
  @ValidateIf(object => object.confirmation === undefined)
  @Equals(true, { message: CONFIRM_MESSAGE }) confirmed?: boolean;
  @ApiProperty({ required: false, deprecated: true, enum: [RESTORE_CONFIRMATION], description: '旧版客户端的文字确认，仅用于兼容' })
  @IsOptional() @IsString() @Equals(RESTORE_CONFIRMATION, { message: CONFIRM_MESSAGE }) confirmation?: string;
}
export class RecoveryPreflightDto { @ApiProperty() @IsString() @MinLength(32) @MaxLength(32) recoveryId!: string; }
export class SetupWebDavDto {
  @ApiProperty() @Transform(clean) @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false }) @MaxLength(2048) directoryUrl!: string;
  @ApiProperty() @Transform(clean) @IsString() @MinLength(1) @MaxLength(254) username!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(1024) password!: string;
}
export class SetupOwnerDto {
  @ApiProperty() @Transform(clean) @IsEmail() @MaxLength(254) email!: string;
  @ApiProperty() @IsString() @MinLength(8) @MaxLength(1024) password!: string;
}

export interface StoredWebDavSettings {
  directoryUrl: string;
  username: string;
  passwordCiphertext: string;
}

export function normalizedWebDavDirectory(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new BadRequestException('WebDAV 地址无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new BadRequestException('WebDAV 地址只能使用 HTTP/HTTPS，且不能包含账号、密码、查询参数或片段');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

function encryptionKey(config: AppConfig) {
  const key = Buffer.from(config.webdavCredentialKey, 'base64url');
  if (key.length !== 32) throw new ServiceUnavailableException('服务器尚未配置备份密钥');
  return key;
}

export function encryptSecret(value: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join('.');
}

export function decryptSecret(value: string, key: Buffer) {
  const [iv, tag, ciphertext, extra] = value.split('.');
  if (!iv || !tag || !ciphertext || extra) throw new Error('WebDAV 密钥数据格式无效');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}

function authorization(settings: Pick<StoredWebDavSettings, 'username'>, password: string) {
  return `Basic ${Buffer.from(`${settings.username}:${password}`, 'utf8').toString('base64')}`;
}

function remoteFileUrl(directoryUrl: string, filename: string) {
  const directory = new URL(directoryUrl);
  return `${directory.origin}${directory.pathname.replace(/\/+$/, '')}/${encodeURIComponent(filename)}`;
}

function webDavUploadError(action: string, status: number) {
  const hints: Record<number, string> = {
    401: '请检查 WebDAV 账号和应用密码；坚果云需要使用第三方应用密码',
    403: '账号无权写入该目录，请检查目录访问和写入权限',
    404: '请确认完整目录已创建、文件夹名称和大小写正确，并检查账号是否有权访问',
    405: '该地址不支持文件上传，请填写 WebDAV 目录地址',
    409: '上级目录不存在或路径冲突，请先创建完整的备份目录',
    429: '请求过于频繁，请稍后重试',
  };
  const hint = hints[status];
  return new BadGatewayException(`WebDAV ${action}失败（HTTP ${status}）${hint ? `：${hint}` : ''}`);
}

// Body streaming happens outside the fetch try/catch: a reset connection, a proxy timeout or a
// WebDAV rate limit surfaces here as a raw TypeError/TimeoutError and must stay readable.
function transferFailure(error: unknown) {
  if (error instanceof HttpException) return error;
  const name = error instanceof Error ? error.name : 'UnknownError';
  const detail = error instanceof Error && error.message ? '：' + error.message : '';
  return new BadGatewayException('WebDAV 数据传输中断（' + name + detail + '），请检查网络或网盘限流后重试');
}

export class WebDavClient {
  async test(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string) {
    const filename = `linkora-webdav-test-${randomBytes(16).toString('hex')}.txt`;
    const fileUrl = remoteFileUrl(settings.directoryUrl, filename);
    const auth = authorization(settings, password);
    let response: globalThis.Response;
    try {
      response = await fetch(fileUrl, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Authorization: auth, 'Content-Type': 'text/plain; charset=utf-8' },
        body: 'Linkora WebDAV connection test\n',
      });
    } catch { throw new BadGatewayException('无法上传 WebDAV 测试文件，请检查地址和网络'); }
    if (![200, 201, 204].includes(response.status)) throw webDavUploadError('验证上传', response.status);

    let warning: string | undefined;
    try {
      const cleanup = await fetch(fileUrl, {
        method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Authorization: auth },
      });
      if (![200, 202, 204, 404].includes(cleanup.status)) {
        warning = `测试文件 ${filename} 已上传，但自动删除失败（HTTP ${cleanup.status}），请到网盘手动删除。`;
      }
    } catch {
      warning = `测试文件 ${filename} 已上传，但清理时网络异常，请到网盘检查并手动删除。`;
    }
    return { reachable: true, ...(warning ? { warning } : {}) };
  }

  async put(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string, filename: string, path: string) {
    const file = await stat(path);
    try {
      const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
      const response = await fetch(remoteFileUrl(settings.directoryUrl, filename), {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(15 * 60_000),
        headers: { Authorization: authorization(settings, password), 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size) },
        body, duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      if (!response.ok) throw webDavUploadError('备份上传', response.status);
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      throw new BadGatewayException('无法上传备份到 WebDAV');
    }
  }
  private async request(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string, filename?: string) {
    try {
      const response = await fetch(filename ? remoteFileUrl(settings.directoryUrl, filename) : settings.directoryUrl.replace(/\/+$/, '') + '/', {
        method: filename ? 'GET' : 'PROPFIND', redirect: 'error', signal: AbortSignal.timeout(filename?.endsWith('.dump') || filename?.endsWith('.tar.gz') ? 15 * 60_000 : REQUEST_TIMEOUT_MS),
        headers: { Authorization: authorization(settings, password), ...(filename ? {} : { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }) },
        ...(filename ? {} : { body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>' }),
      });
      if (!(filename ? response.status === 200 : response.status === 207)) throw webDavUploadError(filename ? '读取备份' : '读取备份目录', response.status);
      return response;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('无法读取 WebDAV，请检查目录权限和网络');
    }
  }

  private async limitedText(response: globalThis.Response, maximum: number) {
    let size = 0;
    const chunks: Buffer[] = [];
    if (!response.body) throw new BadGatewayException('WebDAV 返回空文件');
    try {
      for await (const chunk of Readable.fromWeb(response.body as never)) {
        const bytes = Buffer.from(chunk); size += bytes.length;
        if (size > maximum) throw new BadRequestException('WebDAV 响应过大');
        chunks.push(bytes);
      }
    } catch (error) { throw transferFailure(error); }
    return Buffer.concat(chunks).toString('utf8');
  }

  async list(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string) {
    return manifestNames(await this.limitedText(await this.request(settings, password), 2 * 1024 * 1024), settings.directoryUrl);
  }

  async manifest(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string, name: string) {
    if (!BACKUP_NAME.test(name)) throw new BadRequestException('备份清单名称无效');
    const text = await this.limitedText(await this.request(settings, password, name), 64 * 1024);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new BadRequestException('备份清单内容损坏'); }
    return validateManifest(name, value);
  }

  async download(settings: Pick<StoredWebDavSettings, 'directoryUrl' | 'username'>, password: string, file: BackupFile, destination: string) {
    const response = await this.request(settings, password, file.name);
    if (!response.body) throw new BadGatewayException('备份文件为空');
    const output = await open(destination, 'wx', 0o600);
    const hash = createHash('sha256');
    let size = 0;
    try {
      try {
        for await (const chunk of Readable.fromWeb(response.body as never)) {
          const bytes = Buffer.from(chunk); size += bytes.length;
          if (size > file.size) throw new BadRequestException('备份文件大小与清单不符');
          hash.update(bytes); await output.writeFile(bytes);
        }
      } catch (error) { throw transferFailure(error); }
      if (size !== file.size || hash.digest('hex') !== file.sha256) throw new BadRequestException('备份文件校验失败，当前数据库未更改');
    } finally { await output.close(); }
  }

}

function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGTERM'), 30 * 60_000);
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 8000) stderr += chunk; });
    child.on('error', () => { clearTimeout(timeout); reject(new ServiceUnavailableException(`${command} 未安装或无法启动`)); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new BadGatewayException(stderr.trim().slice(-1500) || `${command} 执行失败`));
    });
  });
}

export function postgresArgs(databaseUrl: string, outputPath: string) {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { throw new ServiceUnavailableException('数据库连接地址无效'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new ServiceUnavailableException('数据库连接地址不是 PostgreSQL');
  const schema = url.searchParams.get('schema') || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new ServiceUnavailableException('数据库 schema 名无效');
  const args = ['--format=custom', '--no-owner', '--no-acl', '--schema=' + schema, `--exclude-table-data=${schema}.sessions`, `--exclude-table-data=${schema}.webdav_settings`, '--file', outputPath,
    '--host', url.hostname.replace(/^\[|\]$/g, ''), '--port', url.port || '5432', '--username', decodeURIComponent(url.username), '--dbname', decodeURIComponent(url.pathname.slice(1))];
  return { args, env: {
    ...process.env,
    PGPASSWORD: decodeURIComponent(url.password),
    ...(url.searchParams.get('sslmode') ? { PGSSLMODE: url.searchParams.get('sslmode')! } : {}),
    ...(url.searchParams.get('sslrootcert') ? { PGSSLROOTCERT: url.searchParams.get('sslrootcert')! } : {}),
  } };
}

@Injectable()
export class BackupsService implements OnModuleInit {
  private readonly webdav = new WebDavClient();
  private readonly operation = { running: false };
  private get running() { return this.operation.running; }
  private set running(value: boolean) { this.operation.running = value; }
  readonly workflow: BackupWorkflow;
  constructor(private readonly db: Database, private readonly config: AppConfig, private readonly auth: AuthService, private readonly uploads: IconUploads) {
    this.workflow = new BackupWorkflow(db, config, auth, uploads, this.webdav, this.operation, () => this.credentials(), run, postgresArgs);
  }
  async onModuleInit() { await this.workflow.initialize(); }
  async setupConnection(dto: SetupWebDavDto, request: Request) {
    await this.workflow.authorizeSetup(request);
    if (this.running) throw new BadRequestException('备份或恢复正在进行');
    this.running = true;
    try {
      const settings = { directoryUrl: normalizedWebDavDirectory(dto.directoryUrl), username: dto.username };
      await this.webdav.list(settings, dto.password);
      const passwordCiphertext = encryptSecret(dto.password, encryptionKey(this.config));
      await this.db.webDavSettings.upsert({ where: { id: SETTINGS_ID }, create: { id: SETTINGS_ID, ...settings, passwordCiphertext }, update: { ...settings, passwordCiphertext } });
      return this.view(settings);
    } finally { this.running = false; }
  }

  private view(settings: { directoryUrl: string; username: string } | null) {
    return settings ? { configured: true, directoryUrl: settings.directoryUrl, username: settings.username } : { configured: false, directoryUrl: '', username: '' };
  }

  async getSettings() {
    const settings = await this.db.webDavSettings.findUnique({ where: { id: SETTINGS_ID }, select: { directoryUrl: true, username: true } });
    return this.view(settings);
  }

  // 侧栏同步状态：只读目录列表与最新一份清单，避免像 listBackups 那样逐个拉取全部清单。
  // dataUpdatedAt 是本地数据最后改动时间，remoteUpdatedAt 是最新那份备份里数据的改动时间，
  // 两者相等说明网盘上就是当前数据，前者更大说明备份之后又改过，后者更大说明远端比本地新。
  async syncStatus() {
    const [saved, owner] = await Promise.all([
      this.db.webDavSettings.findUnique({ where: { id: SETTINGS_ID } }),
      this.db.user.findFirst({ select: { contentUpdatedAt: true, createdAt: true } }),
    ]);
    // 刚升级或从旧备份恢复时还没有改动时间，退化为账号创建时间，避免侧栏显示「当前版本 —」。
    const dataUpdatedAt = (owner?.contentUpdatedAt ?? owner?.createdAt)?.toISOString() || null;
    if (!saved) return { configured: false, backupCount: 0, lastBackupAt: null, remoteUpdatedAt: null, dataUpdatedAt, directoryUrl: '' };
    const settings = { directoryUrl: saved.directoryUrl, username: saved.username };
    const password = decryptSecret(saved.passwordCiphertext, encryptionKey(this.config));
    const names = await this.webdav.list(settings, password);
    const latest = names[0] ? await this.webdav.manifest(settings, password, names[0]) : null;
    // 旧版本写的清单没有 dataUpdatedAt，前端会退回用备份时间做两态判断。
    const remoteUpdatedAt = latest?.metadata?.dataUpdatedAt || null;
    return { configured: true, backupCount: names.length, lastBackupAt: latest?.createdAt || null, remoteUpdatedAt, dataUpdatedAt, directoryUrl: saved.directoryUrl };
  }

  async saveSettings(viewer: Viewer, dto: WebDavSettingsDto, request: Request) {
    if (this.running) throw new BadRequestException('备份或恢复正在进行，请稍后重试');
    await this.auth.reauthenticate(viewer.ownerId!, dto.currentPassword, request);
    if (this.running) throw new BadRequestException('备份或恢复正在进行，请稍后重试');
    this.running = true;
    try {
    const directoryUrl = normalizedWebDavDirectory(dto.directoryUrl);
    const key = encryptionKey(this.config);
    const current = await this.db.webDavSettings.findUnique({ where: { id: SETTINGS_ID } });
    if (!dto.password && current && (current.directoryUrl !== directoryUrl || current.username !== dto.username)) throw new BadRequestException('更换 WebDAV 地址或账号时，请重新填写应用密码');
    let savedPassword = '';
    if (!dto.password && current) { try { savedPassword = decryptSecret(current.passwordCiphertext, key); } catch { throw new BadRequestException('无法解密已保存的 WebDAV 密码，请重新填写应用密码并保存连接'); } }
    const password = dto.password || savedPassword;
    if (!password) throw new BadRequestException('请填写 WebDAV 密码');
    const settings = { directoryUrl, username: dto.username };
    const verification = await this.webdav.test(settings, password);
    const saved = await this.db.webDavSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID, ...settings, passwordCiphertext: encryptSecret(password, key) },
      update: { ...settings, passwordCiphertext: encryptSecret(password, key) },
      select: { directoryUrl: true, username: true },
    });
    return { ...this.view(saved), ...(verification.warning ? { verificationWarning: verification.warning } : {}) };
    } finally { this.running = false; }
  }

  async runBackup(dto: BackupRunDto) {
    if (this.running) throw new BadRequestException('备份或恢复正在进行，请稍后重试');
    this.running = true;
    let directory: string | undefined;
    try {
      const saved = await this.db.webDavSettings.findUnique({ where: { id: SETTINGS_ID } });
      if (!saved) throw new BadRequestException('请先设置并验证 WebDAV');
      const password = decryptSecret(saved.passwordCiphertext, encryptionKey(this.config));
      const settings = { directoryUrl: saved.directoryUrl, username: saved.username };
      const createdAt = new Date().toISOString();
      const id = randomBytes(12).toString('hex');
      const basename = `linkora-${createdAt.replace(/[:.]/g, '-')}-${id}`;
      directory = await mkdtemp(join(tmpdir(), 'linkora-backup-'));
      const databaseFile = join(directory, 'database.dump');
      const uploadFile = join(directory, 'uploads.tar.gz');
      const database = postgresArgs(process.env.DATABASE_URL || '', databaseFile);
      await run(this.config.pgDumpPath, database.args, database.env);
      const files: { name: string; size: number; sha256: string }[] = [];
      const databaseHash = createHash('sha256');
      for await (const chunk of createReadStream(databaseFile)) databaseHash.update(chunk);
      const databaseStat = await stat(databaseFile);
      if (databaseStat.size > 512 * 1024 * 1024) throw new BadRequestException('数据库归档超过 512 MiB，无法通过网页备份');
      const databaseName = `${basename}.dump`;
      files.push({ name: databaseName, size: databaseStat.size, sha256: databaseHash.digest('hex') });
      await this.webdav.put(settings, password, databaseName, databaseFile);

      if (dto.includeUploads) {
        await mkdir(this.uploads.directory, { recursive: true });
        await run('tar', ['-czf', uploadFile, '-C', this.uploads.directory, '.'], process.env);
        const uploadHash = createHash('sha256');
        for await (const chunk of createReadStream(uploadFile)) uploadHash.update(chunk);
        const uploadStat = await stat(uploadFile);
        if (uploadStat.size > 128 * 1024 * 1024) throw new BadRequestException('图标归档超过 128 MiB，请仅备份数据库');
        const uploadsName = `${basename}.uploads.tar.gz`;
        files.push({ name: uploadsName, size: uploadStat.size, sha256: uploadHash.digest('hex') });
        await this.webdav.put(settings, password, uploadsName, uploadFile);
      }

      const archiveSql = join(directory, 'metadata.sql');
      await extractArchive(this.config.pgRestorePath, databaseFile, archiveSql);
      const data = await readArchiveData(archiveSql);
      const [server] = await this.db.$queryRaw<{ version: string }[]>`SELECT current_setting('server_version') AS version`;
      // 备份本身的时间（createdAt）总晚于数据最后改动的时间，拿它跟当前版本比会永远显示「远程更新」；
      // 记下这份备份里数据的改动时间，侧栏才能直接判断两边是同一份数据、还是哪一边更新。
      // 升级后还没写过数据时该列为空，退化为账号创建时间，与 sync-status 给「当前版本」的规则一致，
      // 否则新备份也记不下版本，侧栏会一直停在「远程版本 未知」。
      const snapshot = backupDataVersion(data.get('users')!.rows[0]);
      const metadata = { appVersion: this.config.appVersion, schemaVersion: data.get('_prisma_migrations')!.rows.filter(row => row.finished_at && !row.rolled_back_at).map(row => row.migration_name!).sort().at(-1) || 'unknown',
        counts: { categories: data.get('categories')!.rows.length, bookmarks: data.get('bookmarks')!.rows.length, tags: data.get('tags')!.rows.length }, databaseVersion: server.version,
        ...(snapshot ? { dataUpdatedAt: snapshot } : {}) };
      const manifest = { formatVersion: 1, createdAt, application: 'Linkora', metadata,
        database: 'PostgreSQL custom archive; restore with pg_restore; sessions and WebDAV settings data excluded, table schemas retained',
        includesUploads: dto.includeUploads, files };
      const manifestPath = join(directory, 'manifest.json');
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
      const manifestName = `${basename}.manifest.json`;
      validateManifest(manifestName, manifest);
      await this.webdav.put(settings, password, manifestName, manifestPath);
      return { createdAt, files: [...files.map(file => file.name), manifestName], includesUploads: dto.includeUploads };
    } catch (error) {
      throw stateFailure(error, directory || tmpdir());
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      this.running = false;
    }
  }
  private async credentials() {
    const saved = await this.db.webDavSettings.findUnique({ where: { id: SETTINGS_ID } });
    if (!saved) throw new BadRequestException('请先设置并验证 WebDAV');
    let password: string;
    try { password = decryptSecret(saved.passwordCiphertext, encryptionKey(this.config)); } catch { throw new BadRequestException('备份密钥与已保存的密码不匹配，请在连接设置中重新填写 WebDAV 应用密码'); }
    return { settings: { directoryUrl: saved.directoryUrl, username: saved.username }, password };
  }

  async listBackups() {
    const { settings, password } = await this.credentials();
    const names = await this.webdav.list(settings, password);
    const backups: { manifestName: string; createdAt: string; includesUploads: boolean; size: number; metadata?: BackupManifest['metadata'] }[] = [];
    let skipped = 0;
    for (const name of names.slice(0, 100)) {
      let manifest: BackupManifest;
      try { manifest = await this.webdav.manifest(settings, password, name); }
      catch (error) { if (error instanceof BadRequestException) { skipped++; continue; } throw error; }
      backups.push({ manifestName: name, createdAt: manifest.createdAt, includesUploads: manifest.includesUploads, ...(manifest.metadata ? { metadata: manifest.metadata } : {}), size: manifest.files.reduce((sum, file) => sum + file.size, 0) });
    }
    return { backups: backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), skipped, limited: names.length > 100 };
  }

  restore(viewer: Viewer, dto: BackupRestoreDto, request: Request) {
    return this.workflow.legacyRestore(viewer, { ...dto, confirmed: restoreConfirmed(dto) }, request);
  }
}

@Controller('backups')
class BackupsController {
  constructor(private readonly backups: BackupsService) {}
  @Get() list() { return this.backups.listBackups(); }
  @Post('restore') restore(@Identity() viewer: Viewer, @Body() dto: BackupRestoreDto, @Req() request: Request) {
    return this.backups.restore(viewer, dto, request);
  }
  @Post('preflight') preflight(@Identity() viewer: Viewer, @Body() dto: BackupPreflightDto) { return this.backups.workflow.preflight(dto, viewer.ownerId!); }
  @Post('restore-jobs') start(@Identity() viewer: Viewer, @Body() dto: RestoreJobDto, @Req() request: Request) {
    return this.backups.workflow.start(dto.preflightId, viewer.ownerId!, dto.currentPassword || '', restoreConfirmed(dto), request, viewer.tokenHash);
  }
  @ControlAccess() @Get('jobs/:id') job(@Param('id') id: string, @Req() request: Request) { return this.backups.workflow.job(id, request.get('x-restore-token') || ''); }
  @Get('recovery-points') recoveries() { return this.backups.workflow.recoveries(); }
  @Post('recovery-points/preflight') recovery(@Identity() viewer: Viewer, @Body() dto: RecoveryPreflightDto) { return this.backups.workflow.recoveryPreflight(dto.recoveryId, viewer.ownerId!); }
  @Get('webdav') getSettings() { return this.backups.getSettings(); }
  @Get('sync-status') syncStatus() { return this.backups.syncStatus(); }
  @Put('webdav') saveSettings(@Identity() viewer: Viewer, @Body() dto: WebDavSettingsDto, @Req() request: Request) {
    return this.backups.saveSettings(viewer, dto, request);
  }
  @Post() create(@Body() dto: BackupRunDto) { return this.backups.runBackup(dto); }
}

@Controller('setup')
@ControlAccess()
class SetupController {
  constructor(private readonly backups: BackupsService) {}
  @Get('status') status() { return this.backups.workflow.status(); }
  @Post('owner') owner(@Body() dto: SetupOwnerDto, @Req() request: Request) { return this.backups.workflow.initializeOwner(dto.email, dto.password, request); }
  @Post('webdav') connection(@Body() dto: SetupWebDavDto, @Req() request: Request) { return this.backups.setupConnection(dto, request); }
  @Post('backups') async list(@Req() request: Request) { await this.backups.workflow.authorizeSetup(request); return this.backups.listBackups(); }
  @Post('preflight') async preflight(@Body() dto: BackupPreflightDto, @Req() request: Request) {
    await this.backups.workflow.authorizeSetup(request); return this.backups.workflow.preflight({ ...dto, accountMode: 'backup' }, null);
  }
  @Post('restore-jobs') start(@Body() dto: RestoreJobDto, @Req() request: Request) { return this.backups.workflow.start(dto.preflightId, null, '', restoreConfirmed(dto), request); }
  @Post('recovery-points') async recoveries(@Req() request: Request) { await this.backups.workflow.authorizeSetup(request); return this.backups.workflow.recoveries(); }
  @Post('recovery-points/preflight') async recovery(@Body() dto: RecoveryPreflightDto, @Req() request: Request) {
    await this.backups.workflow.authorizeSetup(request); return this.backups.workflow.recoveryPreflight(dto.recoveryId, null);
  }
}

@Module({ imports: [AuthModule, IconUploadsModule], controllers: [BackupsController, SetupController], providers: [BackupsService] })
export class BackupsModule {}
