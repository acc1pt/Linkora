import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Button, Icon } from './components';
import { useApp } from './state';
import { defaults, workspaceLinks, type Preferences } from './types';

const appearance = (preferences: Preferences) => ({ theme: preferences.theme, bookmarkFontSize: preferences.bookmarkFontSize,
  categoryFontSize: preferences.categoryFontSize, showWorkspace: preferences.showWorkspace, workspaceItems: [...preferences.workspaceItems] });
export function DisplayPreferences({ onDirtyChange, onBusyChange }: { onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void }) {
  const app = useApp();
  const [draft, setDraft] = useState(() => appearance(app.preferences));
  const [saved, setSaved] = useState(() => appearance(app.preferences));
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  const change = (patch: Partial<typeof draft>) => { setDraft(value => ({ ...value, ...patch })); setMessage(''); };
  const save = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setMessage('');
    if (await app.updatePreferences(draft)) { setSaved(draft); setMessage('显示与外观已保存'); }
    else setMessage('保存失败，修改已保留，请重试。');
    setBusy(false);
  };
  return <form className="display-preferences" onSubmit={save}>
    <fieldset className="preference-fields settings-card" disabled={busy}><legend>主题</legend>
      <div className="settings-theme-options" role="radiogroup" aria-label="界面主题">{(['light', 'dark'] as const).map(theme => <label key={theme} className={draft.theme === theme ? 'selected' : ''}>
        <input type="radio" name="theme" value={theme} checked={draft.theme === theme} onChange={() => change({ theme })} /><span className={'theme-sample ' + theme}><i /><i /><i /></span><span><Icon name={theme === 'light' ? 'sun' : 'moon'} />{theme === 'light' ? '浅色' : '深色'}</span>
      </label>)}</div><p className="preference-note">保存后应用主题，也可以使用页面右上角的按钮快速切换。</p>
    </fieldset>
    <fieldset className="preference-fields settings-card" disabled={busy}><legend>字体大小</legend>
      {([{ key: 'bookmarkFontSize', label: '书签字号' }, { key: 'categoryFontSize', label: '分类字号' }] as const).map(({ key, label }) =>
        <div className="preference-font" key={key}><label htmlFor={key}>{label}</label><output htmlFor={key}>{draft[key]} px</output>
          <input id={key} type="range" min="12" max="20" step="1" value={draft[key]} onChange={event => change({ [key]: Number(event.target.value) })} />
        </div>)}
      <div className="preference-preview" aria-label="字号预览" style={{ '--bookmark-font-size': '' + draft.bookmarkFontSize + 'px', '--category-font-size': '' + draft.categoryFontSize + 'px' } as CSSProperties}>
        <span className="preference-preview-category"><Icon name="folder" />分类名称</span><span className="preference-preview-bookmark"><Icon name="bookmark" />值得再次打开的网站</span>
      </div>
    </fieldset>
    <fieldset className="preference-fields settings-card" disabled={busy}><legend>侧栏导航</legend>
      <label className="preference-toggle"><span>显示工作空间<small>控制侧栏中的整个导航分区</small></span><input type="checkbox" role="switch" aria-label="显示工作空间" checked={draft.showWorkspace} onChange={event => change({ showWorkspace: event.target.checked })} /></label>
      <fieldset className="preference-items" aria-label="展示的导航项" disabled={!draft.showWorkspace || busy}>
        {workspaceLinks.map(item => <label key={item.id}><input type="checkbox" checked={draft.workspaceItems.includes(item.id)} onChange={event => change({ workspaceItems: event.target.checked ? [...draft.workspaceItems, item.id] : draft.workspaceItems.filter(id => id !== item.id) })} /><Icon name={item.icon} /><span>{item.name}</span></label>)}
      </fieldset><p className="preference-note">未勾选任何项时，整个分区会隐藏。私密书签仅登录后显示。</p>
    </fieldset>
    <div className="settings-savebar"><span className="settings-save-state" role="status">{message || (dirty ? '有未保存的修改' : app.identity.authenticated ? '设置随账号保存' : '设置保存在当前浏览器')}</span>
      <div className="settings-save-actions"><Button disabled={busy} onClick={() => { setDraft(appearance(defaults)); setMessage('已恢复默认值，保存后生效'); }}>恢复默认</Button><span className="flex-spacer" /><Button disabled={busy || !dirty} onClick={() => { setDraft(saved); setMessage('已撤销未保存的修改'); }}>撤销修改</Button><Button type="submit" className="primary" disabled={busy || !dirty}><Icon name={busy ? 'loading' : 'save'} />{busy ? '保存中…' : '保存设置'}</Button></div>
    </div>
  </form>;
}
