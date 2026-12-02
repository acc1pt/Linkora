import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api';
import { Button, Icon } from './components';
import { savedReceipt } from './backup-client';
import { RestoreProgress } from './restore-progress';
import { RestoreFlow } from './restore-flow';
import { WebDavConnection } from './webdav-connection';

function reloadForLogin() { try { sessionStorage.setItem('linkora.setup.login', '1'); } catch { /* Login is also available from the navigation. */ } window.location.reload(); }

export function InitializationGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<{ required: boolean; restoring: boolean } | null>(null), [error, setError] = useState('');
  const [retry, setRetry] = useState(0), [receipt] = useState(savedReceipt);
  useEffect(() => {
    if (receipt) return;
    const abort = new AbortController();
    void api<{ required: boolean; restoring: boolean }>('/setup/status', { signal: abort.signal }).then(setStatus).catch(cause => { if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取初始化状态'); });
    return () => abort.abort();
  }, [retry, receipt]);
  if (receipt) return <main className="setup-page"><div className="setup-card"><h1>Linkora 数据恢复</h1><RestoreProgress receipt={receipt} onDone={success => { if (success) reloadForLogin(); else window.location.reload(); }} /></div></main>;
  if (!status || status.restoring) return <main className="setup-page"><div className="setup-card"><h1>Linkora</h1><p role="status">{status?.restoring ? '数据正在恢复，请稍后刷新页面。' : '正在检查站点状态…'}</p>{error && <p role="alert">{error}</p>}<Button onClick={() => { setError(''); setRetry(value => value + 1); }}>重新检查</Button></div></main>;
  return status.required ? <SetupWizard /> : children;
}

function SetupWizard() {
  const uid = useId();
  const [token, setToken] = useState(''), [mode, setMode] = useState<'restore' | 'new' | 'recovery'>('restore');
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [connected, setConnected] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const call = useCallback(<T,>(url: string, options: Parameters<typeof api<T>>[1] = {}) => api<T>(url, { ...options, headers: { ...options.headers, 'X-Setup-Token': token } }), [token]);
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const fields = new FormData(event.currentTarget); setBusy(true); setError('');
    try { await call('/setup/owner', { method: 'POST', body: { email: String(fields.get('email')), password: String(fields.get('password')) } }); reloadForLogin(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '创建账号失败，请重试'); }
    finally { setBusy(false); }
  };
  return <main className="setup-page"><div className="setup-card">
    <div className="setup-heading"><Icon name="bookmark" /><span>LINKORA</span></div>
    <h1>欢迎，开始设置你的书签库</h1><p>可以从已有备份恢复，也可以创建一个新的书签库。数据库结构已经自动准备好。</p>
    <div className="field"><label htmlFor={uid + '-token'}>服务器初始化口令</label><input id={uid + '-token'} type="password" disabled={restoreBusy} value={token} autoComplete="off" maxLength={200} onChange={event => setToken(event.target.value)} /><small>在服务器项目目录执行下方命令获取。口令用于保护尚未初始化的站点，创建账号或恢复成功后，初始化入口自动关闭。</small><code className="setup-command">docker compose exec api node dist/setup-token.js</code></div>
    <div className="backup-tabs" role="tablist" aria-label="初始化方式">{(['restore', 'new', 'recovery'] as const).map(value => <button type="button" role="tab" aria-selected={mode === value} key={value} disabled={busy || restoreBusy} onClick={() => { setMode(value); setError(''); }}>{({ restore: '从 WebDAV 恢复', new: '创建新的书签库', recovery: '本地恢复点' })[value]}</button>)}</div>
    {error && <p role="alert" className="modal-error">{error}</p>}
    <fieldset disabled={!token || busy} className="setup-content">
      {mode === 'restore' && (connected ? <><div className="backup-status"><Icon name="check" />WebDAV 已连接<Button disabled={restoreBusy} onClick={() => setConnected(false)}>更换连接</Button></div><RestoreFlow call={call} fresh onBusyChange={setRestoreBusy} onDone={success => { if (success) reloadForLogin(); }} /></> : <WebDavConnection call={call} fresh onSaved={() => setConnected(true)} />)}
      {mode === 'new' && <form onSubmit={create}><div className="field"><label htmlFor={uid + '-email'}>登录邮箱</label><input id={uid + '-email'} name="email" type="email" required autoComplete="username" maxLength={254} /></div><div className="field"><label htmlFor={uid + '-password'}>登录密码</label><input id={uid + '-password'} name="password" type="password" required minLength={8} maxLength={1024} autoComplete="new-password" /><small>至少 8 位。</small></div><div className="modal-footer"><Button className="primary" type="submit" disabled={busy}>{busy ? '正在创建…' : '创建并进入登录'}</Button></div></form>}
      {mode === 'recovery' && <RestoreFlow key="setup-local" call={call} fresh local onBusyChange={setRestoreBusy} onDone={success => { if (success) window.location.reload(); }} />}
    </fieldset>
  </div></main>;
}
