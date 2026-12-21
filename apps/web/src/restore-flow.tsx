import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button, Icon } from './components';
import { StaleSessionError } from './api';
import { rememberReceipt, sizeLabel, type BackupCall, type BackupList, type Preflight, type RecoveryPoint, type RestoreReceipt } from './backup-client';
import { RestoreProgress } from './restore-progress';

export function RestoreFlow({ call, fresh = false, local = false, onDone, onBusyChange }: { call: BackupCall; fresh?: boolean; local?: boolean; onDone: (success: boolean, sessionPreserved?: boolean) => void; onBusyChange?: (busy: boolean) => void }) {
  const prefix = fresh ? '/setup' : '/backups', uid = useId();
  const [list, setList] = useState<BackupList | null>(null), [points, setPoints] = useState<RecoveryPoint[] | null>(null);
  const [selected, setSelected] = useState(''), [icons, setIcons] = useState(false), [account, setAccount] = useState<'preserve' | 'backup'>(fresh ? 'backup' : 'preserve');
  const [preview, setPreview] = useState<Preflight | null>(null), [receipt, setReceipt] = useState<RestoreReceipt | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const confirmRef = useRef<HTMLFormElement>(null);
  useEffect(() => { onBusyChange?.(busy || !!receipt); }, [busy, receipt, onBusyChange]);
  // 检查结果出现在弹窗底部：把焦点交给结果区，浏览器会把它滚进视野，同时读屏也能直接读到结论。
  useEffect(() => { if (preview) confirmRef.current?.focus(); }, [preview]);
  const current = list?.backups.find(item => item.manifestName === selected), point = points?.find(item => item.id === selected);
  const fail = (cause: unknown) => { if (!(cause instanceof StaleSessionError)) setError(cause instanceof Error ? cause.message : '请求失败，请稍后重试'); };
  const load = async () => {
    setBusy(true); setError(''); setPreview(null); setSelected('');
    try {
      if (local) {
        const values = await call<RecoveryPoint[]>(prefix + '/recovery-points', fresh ? { method: 'POST' } : {});
        setPoints(values); setSelected(values[0]?.id || '');
      } else {
        const values = await call<BackupList>(fresh ? '/setup/backups' : '/backups', fresh ? { method: 'POST' } : {});
        setList(values); setSelected(values.backups[0]?.manifestName || ''); setIcons(values.backups[0]?.includesUploads || false);
      }
    } catch (cause) { fail(cause); }
    finally { setBusy(false); }
  };
  const check = async () => {
    setBusy(true); setError(''); setPreview(null);
    try {
      setPreview(await call<Preflight>(prefix + (local ? '/recovery-points/preflight' : '/preflight'), { method: 'POST', body: local ? { recoveryId: selected } : { manifestName: selected, restoreUploads: icons, accountMode: account } }));
    } catch (cause) { fail(cause); }
    finally { setBusy(false); }
  };
  const restore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!preview) return;
    const fields = new FormData(event.currentTarget); setBusy(true); setError('');
    try {
      // 确认状态来自勾选框本身，而不是硬编码 true；服务端仍会校验该字段。
      const confirmed = fields.get('confirmed') === 'on';
      const next = await call<RestoreReceipt>(prefix + '/restore-jobs', { method: 'POST', body: { preflightId: preview.preflightId, confirmed, ...(fresh ? {} : { currentPassword: String(fields.get('currentPassword')) }) } });
      rememberReceipt(next); setReceipt(next);
    } catch (cause) { fail(cause); }
    finally { setBusy(false); }
  };
  if (receipt) return <RestoreProgress receipt={receipt} onDone={(success, sessionPreserved) => { setReceipt(null); setPreview(null); onDone(success, sessionPreserved); }} />;
  return <section className="restore-flow">
    <p className="modal-info">{local ? '本地恢复点在每次恢复前自动保存，包含当时的账号、数据和上传图标。还原前也会生成新的恢复点。' : fresh ? '连接原来的 WebDAV 目录，检查备份后即可恢复，无需手动操作数据库。' : '使用已保存的 WebDAV 连接。先检查备份及版本，再确认覆盖；执行前自动保存本地恢复点。'}</p>
    {error && <p role="alert" className="modal-error">{error}</p>}
    <Button onClick={() => void load()} disabled={busy}><Icon name={busy ? 'loading' : 'download'} />{busy ? '正在处理…' : list || points ? '刷新备份列表' : local ? '读取本地恢复点' : '读取备份列表'}</Button>
    {(list || points) && <>
      {!!list?.skipped && <p className="padded-muted">已忽略 {list.skipped} 个损坏或不兼容的清单。</p>}
      {list?.limited && <p className="padded-muted">显示最近 100 份备份。</p>}
      {(!local && !list?.backups.length || local && !points?.length) ? <p role="status" className="padded-muted">{local ? '尚未生成本地恢复点。' : '该目录没有可恢复的完整备份。请确认数据库文件与清单均已上传完成。'}</p> : <>
        <fieldset disabled={busy} className="backup-fields">
          <div className="field"><label htmlFor={uid + '-backup'}>{local ? '选择本地恢复点' : '选择云端备份'}</label><select id={uid + '-backup'} value={selected} onChange={event => { setSelected(event.target.value); setPreview(null); setIcons(list?.backups.find(item => item.manifestName === event.target.value)?.includesUploads || false); }}>
            {local ? points?.map(item => <option key={item.id} value={item.id}>{new Date(item.createdAt).toLocaleString()} · {item.bookmarks} 个书签 · {sizeLabel(item.size)}</option>) : list?.backups.map(item => <option key={item.manifestName} value={item.manifestName}>{new Date(item.createdAt).toLocaleString()} · {sizeLabel(item.size)} · {item.includesUploads ? '包含上传图标' : '仅数据库'}</option>)}
          </select></div>
          {(current?.metadata || point) && <p className="backup-meta">{current?.metadata ? `来源版本 ${current.metadata.appVersion} · ${current.metadata.counts.bookmarks} 个书签` : `恢复点账号：${point?.email || '尚未初始化'}`}</p>}
          {!local && <label className="check-card"><input type="checkbox" checked={icons} disabled={!current?.includesUploads} onChange={event => { setIcons(event.target.checked); setPreview(null); }} /><span><strong>同时恢复自定义上传图标</strong><small>{current?.includesUploads ? '不勾选时，上传图标改为自动获取。' : '此备份没有上传图标，恢复后自动获取。'}</small></span></label>}
          {!fresh && !local && <div className="field"><label htmlFor={uid + '-account'}>恢复后的登录账号</label><select id={uid + '-account'} value={account} onChange={event => { setAccount(event.target.value as typeof account); setPreview(null); }}><option value="preserve">保留当前账号和密码（推荐）</option><option value="backup">使用备份中的账号和密码</option></select></div>}
        </fieldset>
        <div className="modal-footer"><Button onClick={() => void check()} disabled={busy || !selected}><Icon name={busy ? 'loading' : 'shield'} />{preview ? '重新检查备份' : '检查备份与版本'}</Button></div>
        {preview && <form onSubmit={restore} className="restore-confirm" ref={confirmRef} tabIndex={-1} aria-label="恢复确认">
          <div className="restore-summary" aria-label="恢复检查结果"><strong><Icon name="check" />{preview.compatibility.kind === 'upgrade' ? '检查通过，恢复时自动转换旧版数据' : '检查通过，可以恢复'}</strong>
            <div className="backup-stats"><span><b>{preview.categories}</b>分类</span><span><b>{preview.bookmarks}</b>书签</span><span><b>{preview.tags}</b>标签</span></div>
            <p>当前站点有 {preview.current.categories} 个分类、{preview.current.bookmarks} 个书签，将被所选备份覆盖。</p>
            <p>恢复后的账号：<strong>{preview.email || '尚未初始化'}</strong></p>
            {preview.compatibility.conversions.length > 0 && <p>{preview.compatibility.conversions.join('；')}。</p>}
            <details><summary>查看数据版本</summary><p>备份：{preview.compatibility.sourceSchema}<br />当前：{preview.compatibility.targetSchema}</p></details>
          </div>
          <ul className="backup-notes">{preview.warnings.map(message => <li key={message}>{message}</li>)}</ul>
          <fieldset disabled={busy} className="backup-fields">
            {!fresh && <div className="field"><label htmlFor={uid + '-password'}>验证当前 Linkora 密码</label><input id={uid + '-password'} name="currentPassword" type="password" required maxLength={1024} autoComplete="current-password" /></div>}
            <label className="check-card"><input type="checkbox" name="confirmed" required aria-label="我已了解恢复会覆盖当前数据" /><span><strong>我已了解恢复会覆盖当前数据</strong><small>检查结果 15 分钟内有效；期间若修改了数据，需要重新检查。</small></span></label>
          </fieldset>
          <div className="modal-footer"><Button className="danger" type="submit" disabled={busy}>{busy ? '正在提交…' : '确认恢复并覆盖'}</Button></div>
        </form>}
      </>}
    </>}
  </section>;
}
