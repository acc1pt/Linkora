import { useQuery } from '@tanstack/react-query';
import { Icon } from './components';
import { useApp } from './state';
import './sync-status.css';

export interface SyncStatus {
  configured: boolean; backupCount: number; lastBackupAt: string | null;
  /** 本地数据最后改动时间；旧备份恢复后可能为空，表示未知。 */
  dataUpdatedAt?: string | null;
  /** 最新一份备份里数据的改动时间；旧版本写的清单没有这个字段。 */
  remoteUpdatedAt?: string | null; directoryUrl?: string;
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

/** 备份与数据的版本号，取时间戳到分钟，格式如 2026.12.03 09:41。 */
export function dataVersion(value: string | null | undefined) {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return '—';
  const date = new Date(time), pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 备份之后是否还有内容改动。任一时间缺失（旧备份、老库）时按未知处理，不提示待备份。 */
export function hasUnbackedChanges(lastBackupAt?: string | null, dataUpdatedAt?: string | null) {
  const backedUp = lastBackupAt ? Date.parse(lastBackupAt) : NaN;
  const changed = dataUpdatedAt ? Date.parse(dataUpdatedAt) : NaN;
  return Number.isFinite(backedUp) && Number.isFinite(changed) && changed > backedUp;
}

export type VersionOrder = 'same' | 'local' | 'remote' | 'unknown';

/** 比的是两份数据各自的改动时间：相等说明是同一份数据，谁更大就是谁更新。 */
export function compareVersions(remote?: string | null, current?: string | null): VersionOrder {
  const left = remote ? Date.parse(remote) : NaN, right = current ? Date.parse(current) : NaN;
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 'unknown';
  return right === left ? 'same' : right > left ? 'local' : 'remote';
}

type SyncState = 'loading' | 'error' | 'off' | 'empty' | 'ok' | 'pending' | 'ahead';

const labels: Record<SyncState, string> = {
  loading: '读取备份状态', error: '备份异常 · WebDAV', off: '未连接 · WebDAV',
  empty: '已连接 · WebDAV', ok: '已备份 · WebDAV', pending: '待备份 · WebDAV', ahead: '远程更新 · WebDAV',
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
  // 远程版本优先取清单里记下的数据改动时间，旧清单没有时才退回备份时间（此时只能做两态判断）。
  const order = compareVersions(data?.remoteUpdatedAt, data?.dataUpdatedAt);
  const pending = order === 'unknown' ? hasUnbackedChanges(data?.lastBackupAt, data?.dataUpdatedAt) : order === 'local';
  // 旧版本写的清单不记录数据版本：这时不能拿备份时间去冒充远程版本，两个数根本不是一个尺子。
  const legacy = Boolean(data?.lastBackupAt) && !data?.remoteUpdatedAt;
  const state: SyncState = query.isPending ? 'loading' : query.isError ? 'error'
    : !data?.configured ? 'off' : !data.lastBackupAt ? 'empty' : order === 'remote' ? 'ahead' : pending ? 'pending' : 'ok';
  // 两行版本对同一把尺子：远程是网盘上最新那份备份里的数据，当前是本地数据，谁更新一眼就能看出来。
  const remote = state === 'error' ? '无法读取备份目录'
    : state === 'off' ? '点击配置 WebDAV 备份'
    : state === 'loading' ? '正在读取备份目录'
    : state === 'empty' ? '还没有可用的备份'
    : legacy ? '远程版本 未知' : `远程版本 ${dataVersion(data?.remoteUpdatedAt)}`;
  const current = `当前版本 ${dataVersion(data?.dataUpdatedAt)}`;
  // 需要下一步时多一行：远端更新指向恢复入口，旧清单指向重新备份。
  const hint = state === 'ahead' ? '可从备份恢复'
    : legacy && (state === 'ok' || state === 'pending') ? '重新备份可显示远程版本' : '';
  const stale = state === 'ok' || state === 'pending' || state === 'ahead' ? relativeTime(data?.lastBackupAt) : '';
  const description = [labels[state], remote, current, hint, stale && `最近备份于 ${stale}`].filter(Boolean).join('，');
  return <button type="button" className={`vault-control sync-${state}`} onClick={() => app.setDialog({ kind: 'settings', section: 'backups' })}
    title={data?.directoryUrl ? `${data.directoryUrl}${stale ? ` · 最近备份于 ${stale}` : ''}` : '打开 WebDAV 备份设置'} aria-label={description}>
    <span className="sync-lines">
      <span className="vault-label"><i className="sync-dot" aria-hidden="true" />{labels[state]}</span>
      <span className="vault-sub">{remote}</span>
      <span className="vault-sub">{current}</span>
      {hint && <span className="vault-sub sync-hint">{hint}</span>}
    </span>
    <Icon name="right" className="vault-chevron" />
  </button>;
}
