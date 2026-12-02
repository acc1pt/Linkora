import { useEffect, useId, useState, type FormEvent } from 'react';
import { Button, Icon } from './components';
import type { BackupCall, WebDavSettings } from './backup-client';

export function WebDavConnection({ call, settings, fresh = false, onSaved, onBusyChange, onDirtyChange }: { call: BackupCall; settings?: WebDavSettings | null; fresh?: boolean; onSaved: (settings: WebDavSettings) => void; onBusyChange?: (busy: boolean) => void; onDirtyChange?: (dirty: boolean) => void }) {
  const uid = useId(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget, fields = new FormData(form); setBusy(true); setError('');
    try {
      const value = await call<WebDavSettings>(fresh ? '/setup/webdav' : '/backups/webdav', { method: fresh ? 'POST' : 'PUT', body: {
        directoryUrl: String(fields.get('directoryUrl')), username: String(fields.get('username')), password: String(fields.get('webdavPassword') || ''),
        ...(fresh ? {} : { currentPassword: String(fields.get('currentPassword')) }),
      } });
      form.reset(); onDirtyChange?.(false); onSaved(value);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '连接失败，请检查地址与应用密码'); }
    finally { setBusy(false); }
  };
  return <form onSubmit={save} onChange={() => onDirtyChange?.(true)} className="webdav-connection">
    <p className="modal-info">填写你已创建的完整备份目录。坚果云地址通常以 <code>https://dav.jianguoyun.com/dav/xxx</code> 开头，请将 xxx 替换为你自己的目录路径。目录名称区分大小写。</p>
    {error && <p role="alert" className="modal-error">{error}</p>}
    <fieldset className="backup-fields" disabled={busy}>
      <div className="field"><label htmlFor={uid + '-directory'}>WebDAV 目录地址</label><input id={uid + '-directory'} name="directoryUrl" type="url" defaultValue={settings?.directoryUrl} required maxLength={2048} placeholder="https://dav.jianguoyun.com/dav/xxx" autoComplete="url" /></div>
      <div className="field"><label htmlFor={uid + '-username'}>WebDAV 账号</label><input id={uid + '-username'} name="username" defaultValue={settings?.username} required maxLength={254} autoComplete="username" /></div>
      <div className="field"><label htmlFor={uid + '-webdav-password'}>WebDAV 应用密码</label><input id={uid + '-webdav-password'} name="webdavPassword" type="password" required={fresh || !settings?.configured} maxLength={1024} autoComplete="new-password" placeholder={settings?.configured ? '留空保留已保存的密码' : ''} /><small>坚果云使用第三方应用密码。服务器会加密保存此密码；更换目录或账号时需要重新填写。</small></div>
      {!fresh && <div className="field"><label htmlFor={uid + '-current-password'}>重新输入 Linkora 密码</label><input id={uid + '-current-password'} name="currentPassword" type="password" required maxLength={1024} autoComplete="current-password" /><small>保存连接前再次验证当前登录账号。</small></div>}
    </fieldset>
    <div className="modal-footer"><Button className="primary" type="submit" disabled={busy}><Icon name={busy ? 'loading' : 'check'} />{busy ? '正在验证连接…' : fresh ? '连接并读取备份' : '验证并保存'}</Button></div>
  </form>;
}
