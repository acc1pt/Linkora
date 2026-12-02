import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { relative, resolve, sep } from 'node:path';
import { persistentSecret } from './backup-state';

@Injectable()
export class AppConfig {
  readonly siteUrl = new URL(process.env.SITE_URL || 'http://127.0.0.1:5173');
  readonly allowedOrigins = [this.siteUrl, ...(process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean).map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname.includes('*') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('ALLOWED_ORIGINS 必须是逗号分隔的 HTTP/HTTPS 来源，不能包含通配符、凭据、路径、查询或片段');
    }
    return url;
  })];
  readonly sessionDays = Number(process.env.SESSION_DAYS || 7);
  readonly loginLimit = Number(process.env.LOGIN_LIMIT || 10);
  readonly loginWindowMs = 60_000;
  readonly stateDir = process.env.APP_STATE_DIR || resolve(process.cwd(), '.data/backup-control');
  readonly appVersion = process.env.APP_VERSION || 'development';
  get webdavCredentialKey() { return persistentSecret(this.stateDir, 'webdav.key', process.env.WEBDAV_CREDENTIAL_KEY); }
  get setupToken() { return persistentSecret(this.stateDir, 'setup.token', process.env.LINKORA_SETUP_TOKEN); }
  readonly pgDumpPath = process.env.PG_DUMP_PATH || 'pg_dump';
  readonly pgRestorePath = process.env.PG_RESTORE_PATH || 'pg_restore';
  readonly iconCacheDir = process.env.ICON_CACHE_DIR || resolve(process.cwd(), '.cache/site-icons');
  readonly iconUploadDir = process.env.ICON_UPLOAD_DIR || resolve(process.cwd(), '.data/icon-uploads');
  readonly cookieName = 'linkora_session';
  readonly cookieOptions = { httpOnly: true, secure: this.siteUrl.protocol === 'https:', sameSite: 'lax' as const, path: '/api' };

  cookieOptionsFor(request: Request) {
    const host = request.get('host')?.toLowerCase(), origin = request.get('origin');
    const site = this.allowedOrigins.find(url => url.host === host && url.origin === origin)
      || this.allowedOrigins.find(url => url.host === host) || this.siteUrl;
    return { ...this.cookieOptions, secure: site.protocol === 'https:' };
  }

  constructor() {
    const cache = resolve(this.iconCacheDir), uploads = resolve(this.iconUploadDir);
    const nested = (parent: string, child: string) => { const path = relative(parent, child); return !path || !path.startsWith(`..${sep}`) && path !== '..'; };
    if (nested(cache, uploads) || nested(uploads, cache)) throw new Error('上传目录必须与图标缓存目录分开且不能嵌套');
    if (!['http:', 'https:'].includes(this.siteUrl.protocol)) throw new Error('SITE_URL 必须为 HTTP/HTTPS 地址');
    if (!Number.isFinite(this.sessionDays) || this.sessionDays <= 0) throw new Error('SESSION_DAYS 必须为正数');
    if (!Number.isInteger(this.loginLimit) || this.loginLimit < 1) throw new Error('LOGIN_LIMIT 必须为正整数');
    if (process.env.LINKORA_SETUP_TOKEN && !/^[A-Za-z0-9_-]{32,200}$/.test(process.env.LINKORA_SETUP_TOKEN)) throw new Error('LINKORA_SETUP_TOKEN 需要 32 至 200 位随机字母、数字、下划线或连字符');
    if (process.env.WEBDAV_CREDENTIAL_KEY && Buffer.from(process.env.WEBDAV_CREDENTIAL_KEY, 'base64url').length !== 32) throw new Error('WEBDAV_CREDENTIAL_KEY 必须是 32 字节的 base64url 密钥');
    if (process.env.NODE_ENV === 'production' && this.allowedOrigins.some(url => url.protocol === 'http:') && process.env.ALLOW_INSECURE_HTTP !== 'true') {
      throw new Error('生产环境的 HTTP 登录来源须显式设置 ALLOW_INSECURE_HTTP=true');
    }
  }
}
