import { BadRequestException } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { ICON_MAX_BYTES, validateIcon } from './site-icons';

export const RESTORE_TABLES = ['users', 'categories', 'bookmarks', 'tags', 'bookmark_tags', 'bookmark_icons', 'bookmark_view_orders', 'user_preferences'] as const;
export const ARCHIVE_TABLES = [...RESTORE_TABLES, '_prisma_migrations'];
export const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
export const MAX_SQL_BYTES = 128 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
export const BACKUP_NAME = /^linkora-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{24}\.manifest\.json$/;
export interface BackupFile { name: string; size: number; sha256: string }
export interface BackupMetadata {
  appVersion: string; schemaVersion: string; counts: { categories: number; bookmarks: number; tags: number }; databaseVersion: string;
  /** 这份备份里数据的改动时间（users.content_updated_at）。侧栏据此判断远程与当前谁更新，旧清单没有这个字段。 */
  dataUpdatedAt?: string;
}
export interface BackupManifest { formatVersion: 1; application: 'Linkora'; createdAt: string; includesUploads: boolean; files: BackupFile[]; metadata?: BackupMetadata }
export type ArchiveRow = Record<string, string | null>;
export interface ArchiveTable { columns: string[]; rows: ArchiveRow[] }

export function validateManifest(name: string, input: unknown): BackupManifest {
  if (!BACKUP_NAME.test(name) || !input || typeof input !== 'object') throw new BadRequestException('备份清单格式无效');
  const value = input as BackupManifest;
  if (value.formatVersion !== 1 || value.application !== 'Linkora' || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.includesUploads !== 'boolean' || !Array.isArray(value.files) || value.files.length !== (value.includesUploads ? 2 : 1)) throw new BadRequestException('备份清单格式不兼容');
  const base = name.replace(/\.manifest\.json$/, '');
  const expected = [base + '.dump', ...(value.includesUploads ? [base + '.uploads.tar.gz'] : [])];
  for (const [index, file] of value.files.entries()) {
    if (!file || file.name !== expected[index] || !Number.isSafeInteger(file.size) || file.size < 1
      || file.size > (index === 0 ? MAX_DATABASE_BYTES : MAX_UPLOAD_BYTES) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new BadRequestException('备份文件名、大小或校验码无效');
  }
  if (value.metadata) {
    const meta = value.metadata;
    if (!meta || typeof meta.appVersion !== 'string' || meta.appVersion.length > 100 || typeof meta.schemaVersion !== 'string' || meta.schemaVersion.length > 100
      || typeof meta.databaseVersion !== 'string' || meta.databaseVersion.length > 100 || !meta.counts
      || [meta.counts.categories, meta.counts.bookmarks, meta.counts.tags].some(count => !Number.isSafeInteger(count) || count < 0 || count > 250_000)
      || meta.dataUpdatedAt !== undefined && (typeof meta.dataUpdatedAt !== 'string' || !Number.isFinite(Date.parse(meta.dataUpdatedAt)))) throw new BadRequestException('备份版本元数据无效');
  }
  return { formatVersion: 1, application: 'Linkora', createdAt: value.createdAt, includesUploads: value.includesUploads, ...(value.metadata ? { metadata: value.metadata } : {}),
    files: value.files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256 })) };
}

function xmlText(value: string) {
  return value.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (entity[0] !== '#') return named[entity.toLowerCase()];
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// Listing is untrusted: accept only direct children with application-generated names.
export function manifestNames(xml: string, directoryUrl: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || !/<(?:[\w.-]+:)?multistatus\b/i.test(xml)) throw new BadRequestException('WebDAV 目录响应不是有效的备份列表');
  const directory = new URL(directoryUrl);
  const directoryPath = decodeURIComponent(directory.pathname).replace(/\/+$/, '') + '/';
  const names = new Set<string>();
  for (const item of xml.matchAll(/<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi)) {
    const href = item[1].match(/<(?:[\w.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href\s*>/i)?.[1];
    if (!href || !/HTTP\/\d(?:\.\d)?\s+200\b/i.test(item[1])) continue;
    try {
      const url = new URL(xmlText(href), directoryUrl.replace(/\/+$/, '') + '/');
      const decoded = decodeURIComponent(url.pathname);
      const name = decoded.slice(directoryPath.length);
      if (url.origin === directory.origin && !url.search && !url.hash && decoded.startsWith(directoryPath) && BACKUP_NAME.test(name)) names.add(name);
    } catch { /* Ignore malformed or foreign hrefs. */ }
  }
  return [...names].sort().reverse();
}

export function decodeCopyValue(value: string): string | null {
  if (value === '\\N') return null;
  return value.replace(/\\([0-7]{1,3}|x[\da-f]{1,2}|[\s\S])/gi, (_, escape: string) => {
    const controls: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
    return /^[0-7]/.test(escape) ? String.fromCharCode(parseInt(escape, 8)) : /^x[\da-f]/i.test(escape) ? String.fromCharCode(parseInt(escape.slice(1), 16)) : controls[escape] ?? escape;
  });
}

/** 归档里的时间列是 COPY 文本（`2026-12-03 08:00:00.123+00`），统一成 ISO 才能和接口返回的值直接比大小。
 *  这种写法 V8 只在宽松解析下才认（`T` 分隔 + 两位偏移会直接 NaN），所以先补全成标准 ISO 再解析。 */
export function archiveTime(value: string | null | undefined) {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/);
  if (!match) return undefined;
  const fraction = (match[3] || '').padEnd(3, '0').slice(0, 3);
  const zone = !match[4] || match[4] === 'Z' ? 'Z' : match[4].replace(/^([+-]\d{2}):?(\d{2})?$/, (_, hours: string, minutes?: string) => `${hours}:${minutes || '00'}`);
  const time = Date.parse(`${match[1]}T${match[2]}.${fraction}${zone}`);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** 清单里记录的「这份备份中数据的改动时间」。升级后还没写过数据时 content_updated_at 为空，
 *  退化为账号创建时间——必须和 sync-status 给「当前版本」的退化规则一致，否则两边永远对不上。 */
export function backupDataVersion(owner: ArchiveRow | undefined) {
  return archiveTime(owner?.content_updated_at) ?? archiveTime(owner?.created_at);
}

// Read COPY data as values. Never execute SQL or psql commands from a remote archive.
export async function readArchiveData(filename: string, options: { allowEmptyOwner?: boolean } = {}) {
  const result = new Map<string, ArchiveTable>();
  const stream = createReadStream(filename, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let active: ArchiveTable | undefined;
  let bytes = 0, count = 0;
  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_SQL_BYTES || line.length > 8 * 1024 * 1024) throw new BadRequestException('备份展开后过大，无法在网页恢复');
      if (active) {
        if (line === '\\.') { active = undefined; continue; }
        const fields = line.split('\t');
        if (fields.length !== active.columns.length || ++count > 250_000) throw new BadRequestException('备份行格式错误或记录数量过大');
        active.rows.push(Object.fromEntries(active.columns.map((column, index) => [column, decodeCopyValue(fields[index])])));
      } else if (line.startsWith('COPY ')) {
        const match = line.match(/^COPY "?([a-z_][a-z0-9_]*)"?\."?([a-z_][a-z0-9_]*)"? \(([^)]+)\) FROM stdin;$/);
        if (!match || !ARCHIVE_TABLES.includes(match[2] as typeof ARCHIVE_TABLES[number]) || result.has(match[2])) throw new BadRequestException('备份包含不支持的数据表');
        const columns = match[3].split(', ').map(column => column.replace(/^"([a-z_][a-z0-9_]*)"$/, '$1'));
        if (new Set(columns).size !== columns.length || columns.some(column => !/^[a-z_][a-z0-9_]*$/.test(column))) throw new BadRequestException('备份列格式无效');
        active = { columns, rows: [] }; result.set(match[2], active);
      }
    }
  } finally { lines.close(); stream.destroy(); }
  if (active || ['users', 'categories', 'bookmarks', 'tags', 'bookmark_tags', 'user_preferences', '_prisma_migrations'].some(table => !result.has(table)) || (options.allowEmptyOwner ? result.get('users')!.rows.length > 1 : result.get('users')!.rows.length !== 1)) throw new BadRequestException('备份缺少必要数据或所有者账号');
  return result;
}

export function readUploadArchive(compressed: Buffer) {
  let bytes: Buffer;
  try { bytes = gunzipSync(compressed, { maxOutputLength: MAX_UPLOAD_BYTES }); } catch { throw new BadRequestException('图标归档损坏或展开后过大'); }
  const files = new Map<string, Buffer>();
  let ended = false;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) { ended = true; break; }
    const text = (start: number, length: number) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '');
    const rawSize = text(124, 12).trim(), rawChecksum = text(148, 8).trim();
    if (!/^[0-7]+$/.test(rawSize) || !/^[0-7]+$/.test(rawChecksum)) throw new BadRequestException('图标归档头无效');
    const size = parseInt(rawSize, 8);
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    const name = text(0, 100).replace(/^\.\//, '');
    const prefix = text(345, 155), type = text(156, 1);
    if (checksum !== parseInt(rawChecksum, 8) || prefix || size > ICON_MAX_BYTES || offset + 512 + size > bytes.length) throw new BadRequestException('图标归档校验失败');
    if (type === '5') {
      if (size || (name !== '' && !/^[a-f0-9-]{36}\/$/.test(name))) throw new BadRequestException('图标归档目录无效');
    } else if (type === '' || type === '0') {
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.webp$/.test(name) || files.has(name)) throw new BadRequestException('图标归档包含不安全路径或重复文件');
      const content = bytes.subarray(offset + 512, offset + 512 + size);
      if (!validateIcon(content, 'image/webp')) throw new BadRequestException('图标归档包含无效图片');
      files.set(name, content);
    } else throw new BadRequestException('图标归档包含链接或不支持的文件类型');
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended) throw new BadRequestException('图标归档不完整');
  return files;
}
