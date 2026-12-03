import { useCallback, useEffect, useId, useState, type KeyboardEvent } from 'react';
import { Button, Icon } from './components';
import { errorMessage, useApp } from './state';
import { StaleSessionError } from './api';
import type { WebDavSettings } from './backup-client';
import { RestoreFlow } from './restore-flow';
import { WebDavConnection } from './webdav-connection';

const modes = [{ id: 'backup', label: '创建备份' }, { id: 'restore', label: '从 WebDAV 恢复' }, { id: 'recovery', label: '本地恢复点' }, { id: 'settings', label: '连接设置' }] as const;
type Mode = typeof modes[number]['id'];
export function BackupSettings({ onBusyChange, onDirtyChange }: { onBusyChange?: (busy: boolean) => void; onDirtyChange?: (dirty: boolean) => void }) {
  const app = useApp(), call = app.call, uid = useId();
  const [settings, setSettings] = useState<WebDavSettings | null>(null), [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false), [connectionBusy, setConnectionBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false), [recoveryBusy, setRecoveryBusy] = useState(false);
  const [mode, setMode] = useState<Mode>('backup'), [visited, setVisited] = useState<Mode[]>(['backup']);
  const [connectionRevision, setConnectionRevision] = useState(0), [loadRevision, setLoadRevision] = useState(0);
  const [includeUploads, setIncludeUploads] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [result, setResult] = useState<{ createdAt: string; includesUploads: boolean } | null>(null);
  const busy = creating || connectionBusy || restoreBusy || recoveryBusy;
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  const selectMode = (value: Mode) => { setMode(value); setVisited(current => current.includes(value) ? current : [...current, value]); setMessage(''); };
  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true); setError('');
    try {
      const value = await call<WebDavSettings>('/backups/webdav', { signal });
      if (!signal.aborted) { setSettings(value); if (!value.configured) setMode('settings'); }
    } catch (cause) { if (!signal.aborted && !(cause instanceof StaleSessionError)) setError(errorMessage(cause)); }
    finally { if (!signal.aborted) setLoading(false); }
  }, [call]);
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [load, loadRevision]);
  const backup = async () => {
    setCreating(true); setError(''); setResult(null); setMessage('');
    try { setResult(await call('/backups', { method: 'POST', body: { includeUploads } })); app.refreshSyncStatus(); }
    catch (cause) { if (!(cause instanceof StaleSessionError)) setError(errorMessage(cause)); }
    finally { setCreating(false); }
  };
  const done = (success: boolean, sessionPreserved = false) => { if (success) app.finishRestore(sessionPreserved); };
  const tabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowRight' ? (index + 1) % modes.length : event.key === 'ArrowLeft' ? (index + modes.length - 1) % modes.length : event.key === 'Home' ? 0 : event.key === 'End' ? modes.length - 1 : null;
    if (next === null || busy) return;
    event.preventDefault(); selectMode(modes[next].id); document.getElementById(uid + '-tab-' + modes[next].id)?.focus();
  };
  return <div className="backup-settings">
    {loading ? <p className="padded-muted" role="status">正在读取备份设置…</p> : <>
      <div className="backup-connection-status"><span className="settings-feature-icon"><Icon name={settings?.configured ? 'check' : 'settings'} /></span><span><strong>{settings ? settings.configured ? '已配置 WebDAV' : '尚未连接 WebDAV' : '连接信息暂不可用'}</strong><small>{settings?.configured ? '连接已验证，可用于备份与恢复' : '使用自己的网盘，保存和恢复 Linkora 数据'}</small></span><Button disabled={busy || !settings} onClick={() => selectMode('settings')}>{settings?.configured ? '管理连接' : '配置连接'}</Button></div>
      {error && <div className="settings-request-error"><p className="modal-error" role="alert">{error}</p>{!settings && <Button onClick={() => setLoadRevision(value => value + 1)}>重新读取连接</Button>}</div>}
      {message && <p className="modal-info" role="status">{message}</p>}
      <div className="backup-tabs" role="tablist" aria-label="备份操作">{modes.map((item, index) => <button key={item.id} id={uid + '-tab-' + item.id} role="tab" type="button" aria-selected={mode === item.id} aria-controls={uid + '-panel-' + item.id} tabIndex={mode === item.id ? 0 : -1} disabled={busy} onKeyDown={event => tabKey(event, index)} onClick={() => selectMode(item.id)}>{item.label}</button>)}</div>
      <div role="tabpanel" id={uid + '-panel-settings'} aria-labelledby={uid + '-tab-settings'} hidden={mode !== 'settings'}>
        {settings && <WebDavConnection key={connectionRevision} call={call} settings={settings} onBusyChange={setConnectionBusy} onDirtyChange={onDirtyChange} onSaved={value => { setSettings(value); setConnectionRevision(value => value + 1); setMode('backup'); setMessage('WebDAV 配置已保存，目录可写。' + (value.verificationWarning || '')); }} />}
      </div>
      <div role="tabpanel" id={uid + '-panel-backup'} aria-labelledby={uid + '-tab-backup'} hidden={mode !== 'backup'}>
        <section className="backup-action"><h4>创建一份云端备份</h4><p className="settings-description">数据库包含账号、分类、书签、标签和偏好设置。</p>
          <label className="check-card"><input type="checkbox" checked={includeUploads} disabled={busy} onChange={event => setIncludeUploads(event.target.checked)} /><span><strong>同时备份自定义上传图标</strong><small>默认仅备份数据库。自动获取的图标缓存无需备份。</small></span></label>
          <p className="preference-note"><Icon name="shield" />云端备份文件本身不加密，请保管好网盘的访问权限。</p>
          {!settings?.configured && <p className="modal-info">先在“连接设置”中连接 WebDAV，即可创建云端备份。本地恢复点可独立使用。</p>}
          <div className="modal-footer"><Button className="primary" onClick={() => void backup()} disabled={busy || !settings?.configured}><Icon name={creating ? 'loading' : 'save'} />{creating ? '正在备份…' : '立即备份'}</Button></div>
          {result && <div className="restore-summary" role="status"><strong><Icon name="check" />备份完成</strong><p>{new Date(result.createdAt).toLocaleString()} · {result.includesUploads ? '包含上传图标' : '仅数据库'}</p><Button onClick={() => selectMode('restore')}>查看云端备份</Button></div>}
        </section>
      </div>
      <div role="tabpanel" id={uid + '-panel-restore'} aria-labelledby={uid + '-tab-restore'} hidden={mode !== 'restore'}>
        {visited.includes('restore') && (settings?.configured ? <RestoreFlow key={connectionRevision} call={call} onBusyChange={setRestoreBusy} onDone={done} /> : <div className="settings-empty"><Icon name="save" /><h4>先连接保存备份的网盘</h4><p>填写原来的 WebDAV 备份目录，连接后即可检查和恢复。</p><Button disabled={busy || !settings} onClick={() => selectMode('settings')}>前往连接设置</Button></div>)}
      </div>
      <div role="tabpanel" id={uid + '-panel-recovery'} aria-labelledby={uid + '-tab-recovery'} hidden={mode !== 'recovery'}>
        {visited.includes('recovery') && <RestoreFlow call={call} local onBusyChange={setRecoveryBusy} onDone={done} />}
      </div>
    </>}
  </div>;
}
