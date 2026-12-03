import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Disk failures on the control directory must stay readable: the container runs as uid 1000,
// so a host directory owned by another user is the most common cause of a broken deployment.
export function stateFailure(error: unknown, directory: string) {
  const code = (error as NodeJS.ErrnoException).code || '';
  if (['EACCES', 'EPERM', 'EROFS'].includes(code)) {
    return new ServiceUnavailableException('服务器无法写入 ' + directory
      + '（' + code + '）：容器内进程以 uid 1000 运行，请确认该目录的属主和权限，例如 chown -R 1000:1000。');
  }
  if (['ENOSPC', 'EDQUOT'].includes(code)) return new ServiceUnavailableException('服务器磁盘空间不足，无法保存恢复任务记录（' + code + '）。请清理空间后重试。');
  return error;
}

export function persistentSecret(directory: string, name: string, supplied?: string) {
  if (supplied) return supplied;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = join(directory, name);
    try { const value = readFileSync(filename, 'utf8').trim(); if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('持久化密钥文件损坏，请从服务器备份恢复'); return value; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try {
      const descriptor = openSync(filename, 'wx', 0o600);
      try { writeFileSync(descriptor, randomBytes(32).toString('base64url') + '\n'); }
      finally { closeSync(descriptor); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const value = readFileSync(filename, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('持久化密钥文件损坏，请从服务器备份恢复');
    return value;
  } catch (error) {
    throw stateFailure(error, directory);
  }
}

export const digestToken = (token: string) => createHash('sha256').update(token).digest('hex');
export function validToken(token: string, expectedHash: string) {
  return /^[a-f0-9]{64}$/.test(expectedHash) && timingSafeEqual(Buffer.from(digestToken(token)), Buffer.from(expectedHash));
}
export interface RestoreJob {
  id: string;
  tokenHash: string;
  state: 'running' | 'completed' | 'failed' | 'interrupted';
  phase: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  recoveryId?: string;
  result?: { email: string; categories: number; bookmarks: number; accountMode: string; sessionPreserved?: boolean };
  error?: string;
}
export type PublicRestoreJob = Omit<RestoreJob, 'tokenHash'>;
export const publicJob = ({ tokenHash: _secret, ...job }: RestoreJob): PublicRestoreJob => job;

// Control records live outside restored application tables and contain no WebDAV credentials.
export class RestoreState {
  constructor(readonly directory: string) {}
  async initialize() {
    try {
      await mkdir(join(this.directory, 'jobs'), { recursive: true, mode: 0o700 });
      await mkdir(join(this.directory, 'recovery'), { recursive: true, mode: 0o700 });
      for (const name of await readdir(join(this.directory, 'jobs'))) {
        if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
        const job = JSON.parse(await readFile(join(this.directory, 'jobs', name), 'utf8')) as RestoreJob;
        if (job.state === 'running') await this.save({ ...job, state: 'interrupted', phase: '服务在恢复期间重新启动',
          error: '恢复被中断。请先检查站点数据；需要时使用自动生成的本地恢复点。', updatedAt: new Date().toISOString() });
      }
    } catch (error) { throw stateFailure(error, this.directory); }
  }
  async save(job: RestoreJob) {
    if (!/^[a-f0-9]{32}$/.test(job.id)) throw new Error('invalid job id');
    const target = join(this.directory, 'jobs', job.id + '.json');
    const temporary = target + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(job), { mode: 0o600, flag: 'wx' });
      await rename(temporary, target);
    } catch (error) { throw stateFailure(error, this.directory); }
  }
  async read(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new ConflictException('恢复任务不存在');
    try { return JSON.parse(await readFile(join(this.directory, 'jobs', id + '.json'), 'utf8')) as RestoreJob; }
    catch { throw new ConflictException('恢复任务不存在或记录无法读取'); }
  }
}
