import { useId, useState } from 'react';
import { Button, Icon, Loading, Modal, QueryError } from './components';
import { DisplayPreferences } from './display-preferences';
import { BackupSettings } from './backup-dialog';
import { useApp, type SettingsSection } from './state';
import './settings.css';

export function SettingsDialog({ initialSection = 'appearance' }: { initialSection?: SettingsSection }) {
  const app = useApp(), uid = useId();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [visitedBackups, setVisitedBackups] = useState(initialSection === 'backups');
  const [appearanceDirty, setAppearanceDirty] = useState(false), [connectionDirty, setConnectionDirty] = useState(false);
  const [appearanceBusy, setAppearanceBusy] = useState(false), [backupBusy, setBackupBusy] = useState(false);
  const [exit, setExit] = useState<{ action: () => void } | null>(null);
  const busy = appearanceBusy || backupBusy;
  const requestExit = (action: () => void) => {
    if (busy) return;
    if (appearanceDirty || connectionDirty) setExit({ action });
    else action();
  };
  return <Modal title="设置" description="调整显示与外观，管理数据备份和恢复。" onClose={() => exit ? setExit(null) : requestExit(app.closeDialog)} className="settings-modal" closeDisabled={busy} restoreFocus>
    {exit && <div className="settings-discard" role="alertdialog" aria-label="离开前确认" aria-describedby={uid + '-discard'}>
      <div><strong>还有未保存的修改</strong><p id={uid + '-discard'}>离开会丢弃尚未保存的外观或连接信息。</p></div>
      <div className="settings-discard-actions"><Button autoFocus onClick={() => setExit(null)}>继续编辑</Button><Button className="danger" onClick={() => { const action = exit.action; setExit(null); action(); }}>放弃修改并离开</Button></div>
    </div>}
    <div className="settings-layout" inert={exit ? true : undefined}>
      <nav className="settings-nav" aria-label="设置分类">
        <span className="settings-nav-caption">偏好与数据</span>
        {([{ id: 'appearance', label: '显示与外观', detail: '主题、字号与侧栏', icon: 'sun' }, { id: 'backups', label: '备份与恢复', detail: 'WebDAV 与本地恢复点', icon: 'save' }] as const).map(item =>
          <button type="button" key={item.id} disabled={busy} aria-current={section === item.id ? 'page' : undefined} aria-controls={uid + '-' + item.id} onClick={() => { setSection(item.id); if (item.id === 'backups') setVisitedBackups(true); }}>
            <Icon name={item.icon} /><span><strong>{item.label}</strong><small>{item.detail}</small></span>{((item.id === 'appearance' && appearanceDirty) || (item.id === 'backups' && connectionDirty)) && <span className="settings-dirty-dot" aria-label="有未保存的修改" />}
          </button>)}
        <p className="settings-nav-note"><Icon name={app.identity.authenticated ? 'shield' : 'lock'} />{app.identity.authenticated ? '已登录，设置随账号保存' : '访客的外观保存在此浏览器'}</p>
      </nav>
      <div className="settings-content">
        <section id={uid + '-appearance'} hidden={section !== 'appearance'} aria-labelledby={uid + '-appearance-title'}>
          <div className="settings-section-heading"><h3 id={uid + '-appearance-title'}>显示与外观</h3><p>让书签空间更适合你的阅读习惯。</p></div>
          {app.identity.authenticated && !app.preferencesQuery.isSuccess ? app.preferencesQuery.isError ? <QueryError retry={() => void app.preferencesQuery.refetch()} /> : <Loading /> : <DisplayPreferences onDirtyChange={setAppearanceDirty} onBusyChange={setAppearanceBusy} />}
        </section>
        <section id={uid + '-backups'} hidden={section !== 'backups'} aria-labelledby={uid + '-backups-title'}>
          <div className="settings-section-heading"><h3 id={uid + '-backups-title'}>备份与恢复</h3><p>将数据保存到自己的网盘，或从已有备份恢复。</p></div>
          {app.identity.authenticated ? visitedBackups && <BackupSettings onBusyChange={setBackupBusy} onDirtyChange={setConnectionDirty} /> : <div className="settings-locked"><span className="settings-feature-icon"><Icon name="lock" /></span><h4>登录后管理备份</h4><p>WebDAV 连接、云端备份和本地恢复点仅对站点账号开放。</p><Button className="primary" onClick={() => requestExit(app.openLogin)}><Icon name="unlock" />登录 Linkora</Button></div>}
        </section>
      </div>
    </div>
  </Modal>;
}
