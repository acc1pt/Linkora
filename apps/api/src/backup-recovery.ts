import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArchiveTable } from './backup-format';
import { ARCHIVE_TABLES, MAX_SQL_BYTES, MAX_UPLOAD_BYTES, readUploadArchive } from './backup-format';
import { extractArchive } from './backup-restore';
import type { AppConfig } from './config';
import type { Database } from './database';

export interface RecoveryPoint { id: string; createdAt: string; reason: string; email: string | null; categories: number; bookmarks: number; size: number }
interface RecoveryRecord extends RecoveryPoint { databaseHash: string; uploadsHash: string }
export async function fileHash(filename: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
export async function readRecoveryRecord(config: AppConfig, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new BadRequestException('恢复点名称无效');
  try {
    const value = JSON.parse(await readFile(join(config.stateDir, 'recovery', id, 'point.json'), 'utf8')) as RecoveryRecord;
    if (value.id !== id || !/^[a-f0-9]{64}$/.test(value.databaseHash) || !/^[a-f0-9]{64}$/.test(value.uploadsHash)) throw new Error();
    return value;
  } catch { throw new BadRequestException('本地恢复点不存在或尚未完整保存'); }
}
export async function listRecoveryPoints(config: AppConfig): Promise<RecoveryPoint[]> {
  await mkdir(join(config.stateDir, 'recovery'), { recursive: true, mode: 0o700 });
  const points: RecoveryPoint[] = [];
  for (const id of await readdir(join(config.stateDir, 'recovery'))) {
    if (!/^[a-f0-9]{32}$/.test(id)) continue;
    try { const { databaseHash: _database, uploadsHash: _uploads, ...point } = await readRecoveryRecord(config, id); points.push(point); }
    catch { /* Incomplete recovery points are not offered for restore. */ }
  }
  return points.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function loadRecoveryPoint(config: AppConfig, id: string) {
  const record = await readRecoveryRecord(config, id), directory = join(config.stateDir, 'recovery', id);
  if (await fileHash(join(directory, 'database.json')) !== record.databaseHash || await fileHash(join(directory, 'uploads.tar.gz')) !== record.uploadsHash) throw new BadRequestException('本地恢复点校验失败');
  const info = await stat(join(directory, 'database.json'));
  if (info.size > MAX_SQL_BYTES * 3) throw new BadRequestException('本地恢复点超出读取限制');
  const entries = JSON.parse(await readFile(join(directory, 'database.json'), 'utf8')) as [string, ArchiveTable][];
  const tables = new Map(entries);
  if (ARCHIVE_TABLES.some(name => !tables.has(name))) throw new BadRequestException('本地恢复点缺少必要数据');
  return { record, tables, files: readUploadArchive(await readFile(join(directory, 'uploads.tar.gz'))) };
}

export async function createRecoveryPoint(config: AppConfig, _db: Database, uploads: string, run: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>, postgres: (url: string, output: string) => { args: string[]; env: NodeJS.ProcessEnv }, reason: string) {
  const id = randomBytes(16).toString('hex'), directory = join(config.stateDir, 'recovery', id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const dump = join(directory, 'database.dump'), sql = join(directory, 'data.sql');
    const connection = postgres(process.env.DATABASE_URL || '', dump);
    await run(config.pgDumpPath, connection.args, connection.env);
    await extractArchive(config.pgRestorePath, dump, sql);
    // Recovery points may precede first-run initialization and therefore contain zero owners.
    const { readArchiveData } = await import('./backup-format');
    const tables = await readArchiveData(sql, { allowEmptyOwner: true });
    await writeFile(join(directory, 'database.json'), JSON.stringify([...tables]), { mode: 0o600, flag: 'wx' });
    await mkdir(uploads, { recursive: true });
    await run('tar', ['-czf', join(directory, 'uploads.tar.gz'), '-C', uploads, '.'], process.env);
    if ((await stat(join(directory, 'uploads.tar.gz'))).size > MAX_UPLOAD_BYTES) throw new BadRequestException('当前上传图标过大，无法创建可供网页还原的恢复点。请先清理未使用图标或采用离线备份。');
    readUploadArchive(await readFile(join(directory, 'uploads.tar.gz')));
    const record: RecoveryRecord = { id, reason, createdAt: new Date().toISOString(), email: tables.get('users')!.rows[0]?.email || null,
      categories: tables.get('categories')!.rows.length, bookmarks: tables.get('bookmarks')!.rows.length,
      size: (await stat(dump)).size + (await stat(join(directory, 'uploads.tar.gz'))).size,
      databaseHash: await fileHash(join(directory, 'database.json')), uploadsHash: await fileHash(join(directory, 'uploads.tar.gz')) };
    await writeFile(join(directory, 'point.json'), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    await rm(sql, { force: true });
    return record;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code || '')) throw new ServiceUnavailableException('服务器磁盘空间不足，无法保存恢复点，未覆盖当前数据库。请清理空间或扩容后重试。');
    if ((error as NodeJS.ErrnoException).code === 'EACCES') throw new ServiceUnavailableException('服务器无法写入恢复点目录，未覆盖当前数据库。请检查持久化卷的权限。');
    throw error;
  }
}
