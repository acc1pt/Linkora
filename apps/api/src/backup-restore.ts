import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database, Transaction } from './database';
import { ARCHIVE_TABLES, MAX_SQL_BYTES, RESTORE_TABLES, type ArchiveTable } from './backup-format';
import { categoryLayers, convertArchive } from './backup-compatibility';
export { migrationHistoriesMatch } from './backup-compatibility';

export async function extractArchive(command: string, input: string, output: string) {
  const child = spawn(command, ['--file=-', '--data-only', '--no-owner', '--no-acl', ...ARCHIVE_TABLES.map(table => '--table=' + table), input], { stdio: ['ignore', 'pipe', 'ignore'] });
  let tooLarge = false, size = 0;
  const timer = setTimeout(() => child.kill('SIGKILL'), 5 * 60_000);
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', () => reject(new ServiceUnavailableException('pg_restore 未安装或无法启动')));
    child.on('close', code => code === 0 ? resolve() : reject(new BadRequestException('数据库归档无法读取，请检查归档格式和 PostgreSQL 客户端版本')));
  });
  const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length;
    if (size > MAX_SQL_BYTES) { tooLarge = true; child.kill('SIGKILL'); callback(new Error('archive too large')); }
    else callback(null, chunk);
  } });
  try {
    const results = await Promise.allSettled([done, pipeline(child.stdout, bounded, createWriteStream(output, { mode: 0o600 }))]);
    if (tooLarge) throw new BadRequestException('备份展开后过大，无法在网页恢复');
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally { clearTimeout(timer); child.kill('SIGKILL'); }
}

export async function stageUploads(directory: string, files: Map<string, Buffer>) {
  for (const [name, content] of files) {
    const target = join(directory, name);
    await mkdir(join(directory, name.split('/')[0]), { recursive: true });
    try { await writeFile(target, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await readFile(target)).equals(content)) throw new BadRequestException('当前上传目录存在内容不同的同名图标，恢复已取消');
    }
  }
}

async function insertRows(tx: Transaction, schema: string, table: string, data: ArchiveTable) {
  const columns = data.columns.map(column => '"' + column + '"').join(', ');
  for (let offset = 0; offset < data.rows.length; offset += 500) {
    // Identifiers are checked against the live schema; every archive value is a bound parameter.
    await tx.$executeRawUnsafe('INSERT INTO "' + schema + '"."' + table + '" (' + columns + ') SELECT ' + columns + ' FROM json_populate_recordset(NULL::"' + schema + '"."' + table + '", $1::json)', JSON.stringify(data.rows.slice(offset, offset + 500)));
  }
}

export interface RestoreOptions {
  accountMode?: 'preserve' | 'backup'; expectedRevision?: number; expectedOwnerId?: string | null;
  // 恢复会清空会话表，保留发起恢复的这条会话可避免恢复后重新登录。
  keepSessionTokenHash?: string;
}
export async function replaceDatabase(db: Database, tables: Map<string, ArchiveTable>, restoreUploads: boolean, options: RestoreOptions = {}) {
  return db.$transaction(async tx => {
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(1279872594, 1) AS acquired`;
    if (!lock.acquired) throw new ConflictException('另一个实例正在恢复，请稍后重试');
    const [current] = await tx.$queryRaw<{ schema: string }[]>`SELECT current_schema() AS schema`;
    const schema = current.schema;
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new BadRequestException('当前数据库 schema 不支持网页恢复');
    const qualified = [...RESTORE_TABLES, 'sessions'].map(table => '"' + schema + '"."' + table + '"').join(', ');
    await tx.$executeRawUnsafe('LOCK TABLE ' + qualified + ' IN ACCESS EXCLUSIVE MODE');
    const kept = options.keepSessionTokenHash ? (await tx.$queryRawUnsafe<Record<string, string | null>[]>(
      'SELECT token_hash, user_id::text AS user_id, csrf_token, expires_at::text AS expires_at FROM "' + schema + '"."sessions" WHERE token_hash = $1',
      options.keepSessionTokenHash))[0] : undefined;
    const migrations = await tx.$queryRawUnsafe<Record<string, string | null>[]>('SELECT migration_name, checksum, finished_at::text, rolled_back_at::text FROM "' + schema + '"."_prisma_migrations"');
    tables = (await convertArchive(tables, migrations)).tables;
    const [owner] = await tx.$queryRawUnsafe<Record<string, string | null>[]>('SELECT id::text, singleton::text, email, password_hash, content_revision::text, created_at::text, content_updated_at::text FROM "' + schema + '"."users"');
    if (options.expectedOwnerId !== undefined && (owner?.id || null) !== options.expectedOwnerId || options.expectedRevision !== undefined && Number(owner?.content_revision || 0) !== options.expectedRevision) throw new ConflictException('检查后站点数据已改变，请重新检查备份');
    if (options.accountMode === 'preserve') {
      if (!owner) throw new BadRequestException('当前没有可保留的账号');
      const source = tables.get('users')!.rows[0], sourceId = source.id;
      const revision = Math.max(Number(owner.content_revision), Number(source.content_revision)) + 1;
      // 恢复后数据就是这份备份的内容，改动时间必须跟着数据走：保留恢复前的旧时间，
      // 侧栏会拿它和远端比较，得出「备份之后又改过」的错误结论。老备份没有这个字段时记成现在。
      const contentUpdatedAt = source.content_updated_at || new Date().toISOString();
      tables.set('users', { ...tables.get('users')!, rows: [{ ...owner, content_revision: String(revision), content_updated_at: contentUpdatedAt }] });
      for (const [name, data] of tables) if (!['users', '_prisma_migrations'].includes(name)) {
        data.rows = data.rows.map(row => ({ ...row, ...(row.owner_id === sourceId ? { owner_id: owner.id } : {}), ...(row.user_id === sourceId ? { user_id: owner.id } : {}) }));
      }
    }
    const layers = categoryLayers(tables.get('categories')!);
    const columns = await tx.$queryRaw<{ table_name: string; column_name: string }[]>`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = ${schema} ORDER BY ordinal_position`;
    for (const table of ARCHIVE_TABLES) {
      const expected = columns.filter(column => column.table_name === table).map(column => column.column_name).sort();
      if (!expected.length || expected.join(',') !== [...tables.get(table)!.columns].sort().join(',')) throw new BadRequestException('备份数据结构与当前版本不兼容，请使用与备份一致的 Linkora 版本');
    }
    await tx.$executeRawUnsafe('TRUNCATE TABLE ' + qualified);
    for (const table of RESTORE_TABLES) {
      const original = tables.get(table)!;
      if (table === 'categories') {
        for (const rows of layers) await insertRows(tx, schema, table, { ...original, rows });
      } else {
        const data = table === 'bookmark_icons' && !restoreUploads ? { ...original, rows: original.rows.filter(row => row.source !== 'UPLOAD') } : original;
        await insertRows(tx, schema, table, data);
      }
    }
    const restoredOwnerId = tables.get('users')!.rows[0]?.id;
    // 只有恢复后仍是同一个账号时才保留会话；跨账号恢复必须重新登录。
    const sessionPreserved = Boolean(kept && restoredOwnerId && kept.user_id === restoredOwnerId);
    if (sessionPreserved) {
      await tx.$executeRawUnsafe('INSERT INTO "' + schema + '"."sessions" (token_hash, user_id, csrf_token, expires_at) VALUES ($1, $2::uuid, $3, $4::timestamptz)',
        kept!.token_hash, restoredOwnerId, kept!.csrf_token, kept!.expires_at);
    }
    return { categories: tables.get('categories')!.rows.length, bookmarks: tables.get('bookmarks')!.rows.length, sessionPreserved };
  }, { timeout: 120_000, maxWait: 15_000 });
}
