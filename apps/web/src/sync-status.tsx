import { useQuery } from '@tanstack/react-query';
import { Icon } from './components';
import { useApp } from './state';
import './sync-status.css';

export interface SyncStatus { configured: boolean; backupCount: number; lastBackupAt: string | null; directoryUrl?: string }

const minute = 60_000;

/** 把最近一次备份时间换算成侧栏里的相对时间。 */
export function relativeTime(value: string | null | undefined, now = Date.now()) {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return '';
  const diff = Math.max(0, now - time);
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`;
  if (diff < 30 * 24 * 60 * minute) return `${Math.floor(diff / (24 * 60 * minute))} 天前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

/** 数据版本沿用备份时间戳，格式如 2026.12.03。 */
export function dataVersion(value: string | null | undefined) {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return '—';
  const date = new Date(time), pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
}

type SyncState = 'loading' | 'error' | 'off' | 'empty' | 'ok';

const labels: Record<SyncState, string> = {
  loading: '读取同步状态', error: '同步异常 · WebDAV', off: '未连接 · WebDAV', empty: '已连接 · WebDAV', ok: '已同步 · WebDAV',
};

export function SyncStatusCard() {
  const app = useApp();
  const query = useQuery({
    queryKey: ['data', app.scope, 'sync-status'], enabled: app.ready && app.identity.authenticated,
    retry: 1, retryDelay: 2000,
    staleTime: minute, refetchInterval: 5 * minute, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => app.call<SyncStatus>('/backups/sync-status', { signal }),
  });
  if (!app.identity.authenticated) return null;
  const data = query.data;
  const state: SyncState = query.isPending ? 'loading' : query.isError ? 'error'
    : !data?.configured ? 'off' : data.lastBackupAt ? 'ok' : 'empty';
  const detail = state === 'error' ? '无法读取备份目录'
    : state === 'off' ? '点击配置 WebDAV 备份'
    : state === 'loading' ? '正在读取备份目录'
    : state === 'empty' ? '还没有可用的备份'
    : `最近同步于 ${relativeTime(data?.lastBackupAt)}`;
  const version = state === 'ok' || state === 'empty' ? dataVersion(data?.lastBackupAt) : '—';
  return <button type="button" className={`vault-control sync-${state}`} onClick={() => app.setDialog({ kind: 'settings', section: 'backups' })}
    title={data?.directoryUrl || '打开 WebDAV 备份设置'} aria-label={`${labels[state]}，${detail}，数据版本 ${version}`}>
    <span className="vault-badge"><Icon name="cloud" /></span>
    <span className="sync-lines">
      <span className="vault-label"><i className="sync-dot" aria-hidden="true" />{labels[state]}</span>
      <span className="vault-sub">{detail}</span>
      <span className="vault-sub">数据版本 {version}</span>
    </span>
    <Icon name="right" className="vault-chevron" />
  </button>;
}
