import { useQuery } from '@tanstack/react-query';
import { Icon } from './components';
import { useApp } from './state';
import './sync-status.css';

export interface SyncStatus {
  configured: boolean; backupCount: number; lastBackupAt: string | null;
  /** 本地数据最后改动时间；旧备份恢复后可能为空，表示未知。 */
  dataUpdatedAt?: string | null; directoryUrl?: string;
}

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

/** 备份之后是否还有内容改动。任一时间缺失（旧备份、老库）时按未知处理，不提示待备份。 */
export function hasUnbackedChanges(lastBackupAt?: string | null, dataUpdatedAt?: string | null) {
  const backedUp = lastBackupAt ? Date.parse(lastBackupAt) : NaN;
  const changed = dataUpdatedAt ? Date.parse(dataUpdatedAt) : NaN;
  return Number.isFinite(backedUp) && Number.isFinite(changed) && changed > backedUp;
}

type SyncState = 'loading' | 'error' | 'off' | 'empty' | 'ok' | 'pending';

const labels: Record<SyncState, string> = {
  loading: '读取备份状态', error: '备份异常 · WebDAV', off: '未连接 · WebDAV',
  empty: '已连接 · WebDAV', ok: '已备份 · WebDAV', pending: '待备份 · WebDAV',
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
  const pending = hasUnbackedChanges(data?.lastBackupAt, data?.dataUpdatedAt);
  const state: SyncState = query.isPending ? 'loading' : query.isError ? 'error'
    : !data?.configured ? 'off' : data.lastBackupAt ? (pending ? 'pending' : 'ok') : 'empty';
  const backupDetail = `最近备份于 ${relativeTime(data?.lastBackupAt)}`;
  const detail = state === 'error' ? '无法读取备份目录'
    : state === 'off' ? '点击配置 WebDAV 备份'
    : state === 'loading' ? '正在读取备份目录'
    : state === 'empty' ? '还没有可用的备份'
    : state === 'pending' ? `数据改动于 ${relativeTime(data?.dataUpdatedAt)}`
    : backupDetail;
  const version = state === 'ok' || state === 'empty' || state === 'pending' ? dataVersion(data?.lastBackupAt) : '—';
  const description = [labels[state], detail, state === 'pending' ? backupDetail : '', version === '—' ? '' : `数据版本 ${version}`]
    .filter(Boolean).join('，');
  return <button type="button" className={`vault-control sync-${state}`} onClick={() => app.setDialog({ kind: 'settings', section: 'backups' })}
    title={data?.directoryUrl || '打开 WebDAV 备份设置'} aria-label={description}>
    <span className="sync-lines">
      <span className="vault-label"><i className="sync-dot" aria-hidden="true" />{labels[state]}</span>
      <span className="vault-sub">{detail}</span>
      {state === 'pending' && <span className="vault-sub">{backupDetail}</span>}
      <span className="vault-sub">数据版本 {version}</span>
    </span>
    <Icon name="right" className="vault-chevron" />
  </button>;
}
