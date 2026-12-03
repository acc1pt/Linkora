import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { StaleSessionError } from './api';
import { useOrderDrag } from './bookmark-ordering';
import { Button, Icon, Loading, PrivateMark, QueryError, SearchInput, SiteIcon } from './components';
import { APP_NAME, REPOSITORY_URL } from './constants';
import { Dialogs } from './dialogs';
import { IconRefreshNotice } from './icon-refresh';
import { EditorPage } from './editor';
import { LibraryPage, VisitLink } from './library';
import { arrangeQuick, moveQuick } from './quick-order';
import { errorMessage, useApp } from './state';
import { SyncStatusCard } from './sync-status';
import { moveItem } from './ordering';
import { domain, engines, engineUrl, resolveBookmarkUrl, workspaceLinks, type Category } from './types';

type DropTarget = { id: string; position: 'before' | 'after' } | null;
type PointerDrag = { category: Category; pointerId: number; startX: number; startY: number; timer: number | null; longPressed: boolean; dragging: boolean };

function moveCategoryInTree(nodes: Category[], id: string, targetId: string, position: 'before' | 'after'): Category[] {
  if (nodes.some(category => category.id === id)) return moveItem(nodes, id, targetId, position);
  return nodes.map(category => ({ ...category, children: moveCategoryInTree(category.children, id, targetId, position) }));
}

function CategoryNodes({ nodes, depth = 0, close, dragEnabled, dragBusy, selectedId, draggingId, dropTarget, onDragHandleDown, onDragHandleClick, clearSelection, announce }: {
  nodes: Category[]; depth?: number; close: () => void; dragEnabled: boolean; dragBusy: boolean; selectedId: string | null; draggingId: string | null;
  dropTarget: DropTarget; onDragHandleDown: (category: Category, event: ReactPointerEvent<HTMLButtonElement>) => void;
  onDragHandleClick: (category: Category, event: React.MouseEvent<HTMLButtonElement>) => void; clearSelection: () => void; announce: (message: string) => void;
}) {
  const app = useApp(), navigate = useNavigate(); const [params] = useSearchParams();
  return nodes.map(category => {
    const expanded = app.preferences.expandedCategories.includes(category.id);
    const dropClass = dropTarget?.id === category.id ? `drop-target-${dropTarget.position}` : '';
    return <div className="tree-node" key={category.id}><div className={`tree-line ${params.get('categoryId') === category.id ? 'selected' : ''} ${selectedId === category.id ? 'reorder-selected' : ''} ${draggingId === category.id ? 'reorder-dragging' : ''} ${dropClass}`} style={{ paddingLeft: Math.min(depth, 9) * 12 + 5 }} data-category-id={category.id} data-category-parent-id={category.parentId || ''}>
      <button className={`tree-toggle ${category.children.length ? 'has-children' : ''}`} aria-label={`${expanded ? '折叠' : '展开'}${category.name}`} aria-expanded={expanded} onClick={() => void app.updatePreferences({ expandedCategories: expanded ? app.preferences.expandedCategories.filter(id => id !== category.id) : [...app.preferences.expandedCategories, category.id] })}><Icon name={expanded ? 'down' : 'right'} /></button>
      <button className="tree-main" title={category.path} onClick={() => { clearSelection(); navigate('/bookmarks?categoryId=' + category.id); close(); }}><Icon name="folder" className="folder-icon" /><strong>{category.name}</strong>{category.effectivePrivate && <Icon name="lock" className="tree-lock" />}<span className="count">{category.count || ''}</span></button>
      {dragEnabled && <button type="button" className="tree-drag-handle" title={`长按选中并拖动${category.name}`} aria-label={`长按选中并拖动${category.name}`} aria-pressed={selectedId === category.id} disabled={dragBusy} onPointerDown={event => onDragHandleDown(category, event)} onClick={event => onDragHandleClick(category, event)} onContextMenu={event => event.preventDefault()}><Icon name="drag" /></button>}
    </div>{expanded && <CategoryNodes nodes={category.children} depth={depth + 1} close={close} dragEnabled={dragEnabled} dragBusy={dragBusy} selectedId={selectedId} draggingId={draggingId} dropTarget={dropTarget} onDragHandleDown={onDragHandleDown} onDragHandleClick={onDragHandleClick} clearSelection={clearSelection} announce={announce} />}</div>;
  });
}

function CategoryTree({ nodes, close, announce }: { nodes: Category[]; close: () => void; announce: (message: string) => void }) {
  const app = useApp(), queryClient = useQueryClient();
  // exhaustive-deps 对 app.call(...) 这类成员方法调用会要求把接收者 app 本身作为依赖，
  // 但 app 是每次渲染新建的对象，加进依赖会让 persistReorder 每次都变、连带下面的
  // useEffect 反复重挂全局指针事件。call/refresh 是 useCallback、scope 是字符串，解构后即稳定。
  const { call, refresh, scope } = app;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const pointer = useRef<PointerDrag | null>(null);
  const suppressClick = useRef(false);

  const persistReorder = useCallback(async (category: Category, targetId: string, position: 'before' | 'after') => {
    const queryKey = ['data', scope, 'categories'];
    const previous = queryClient.getQueryData<Category[]>(queryKey);
    if (previous) queryClient.setQueryData<Category[]>(queryKey, moveCategoryInTree(previous, category.id, targetId, position));
    setMovingId(category.id);
    announce(`正在保存${category.name}的分组顺序`);
    try {
      await call(`/categories/${category.id}/reorder`, { method: 'POST', body: { targetId, position } });
      await refresh();
      announce(`${category.name}已移动，顺序已保存`);
    } catch (error) {
      if (previous) queryClient.setQueryData(queryKey, previous);
      if (!(error instanceof StaleSessionError)) toast.error(errorMessage(error));
      announce(`${category.name}的顺序保存失败`);
    } finally { setMovingId(null); setDropTarget(null); }
  }, [call, refresh, scope, announce, queryClient]);

  const onDragHandleDown = (category: Category, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (movingId || event.button !== 0) return;
    event.preventDefault();
    const state: PointerDrag = { category, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, timer: null, longPressed: false, dragging: selectedId === category.id };
    pointer.current = state;
    if (state.dragging) { setDraggingId(category.id); setDropTarget(null); announce(`正在拖动${category.name}`); }
    else state.timer = window.setTimeout(() => {
      if (pointer.current !== state) return;
      state.timer = null;
      state.longPressed = true;
      state.dragging = true;
      suppressClick.current = true;
      setSelectedId(category.id);
      setDraggingId(category.id);
      announce(`已选中${category.name}，拖到同级分组位置后松开`);
    }, 500);
  };

  const onDragHandleClick = (category: Category, event: React.MouseEvent<HTMLButtonElement>) => {
    if (suppressClick.current) {
      event.preventDefault(); event.stopPropagation(); suppressClick.current = false; return;
    }
    if (selectedId) setSelectedId(null);
  };

  useEffect(() => {
    const targetAt = (x: number, y: number, moving: Category): DropTarget => {
      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('.tree-line[data-category-id]');
      if (!row || row.dataset.categoryParentId !== (moving.parentId || '') || row.dataset.categoryId === moving.id) return null;
      const bounds = row.getBoundingClientRect();
      return { id: row.dataset.categoryId!, position: y < bounds.top + bounds.height / 2 ? 'before' : 'after' };
    };
    const onMove = (event: PointerEvent) => {
      const state = pointer.current;
      if (!state || event.pointerId !== state.pointerId) return;
      if (!state.dragging) {
        if (!state.longPressed && Math.hypot(event.clientX - state.startX, event.clientY - state.startY) > 8) {
          if (state.timer !== null) window.clearTimeout(state.timer);
          pointer.current = null;
        }
        return;
      }
      event.preventDefault();
      setDropTarget(targetAt(event.clientX, event.clientY, state.category));
    };
    const onUp = (event: PointerEvent) => {
      const state = pointer.current;
      if (!state || event.pointerId !== state.pointerId) return;
      if (state.timer !== null) window.clearTimeout(state.timer);
      pointer.current = null;
      if (!state.dragging) return;
      setDraggingId(null);
      const target = targetAt(event.clientX, event.clientY, state.category);
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
      if (target) {
        setSelectedId(null);
        void persistReorder(state.category, target.id, target.position);
      } else {
        setSelectedId(state.category.id);
        setDropTarget(null);
      }
    };
    const onCancel = (event: PointerEvent) => {
      const state = pointer.current;
      if (!state || event.pointerId !== state.pointerId) return;
      if (state.timer !== null) window.clearTimeout(state.timer);
      pointer.current = null;
      setDraggingId(null);
      setDropTarget(null);
      suppressClick.current = false;
      if (state.longPressed) setSelectedId(state.category.id);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && selectedId) {
        setSelectedId(null); setDraggingId(null); setDropTarget(null); announce('已取消分组排序');
      }
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown);
      if (pointer.current?.timer !== null && pointer.current?.timer !== undefined) window.clearTimeout(pointer.current.timer);
    };
  }, [announce, persistReorder, selectedId]);

  const clearSelection = () => { setSelectedId(null); setDraggingId(null); setDropTarget(null); announce(''); };
  return <div className="category-tree-root" aria-busy={movingId !== null}><CategoryNodes nodes={nodes} close={close} dragEnabled={app.identity.authenticated} dragBusy={movingId !== null}
    selectedId={selectedId} draggingId={draggingId} dropTarget={dropTarget} onDragHandleDown={onDragHandleDown} onDragHandleClick={onDragHandleClick} clearSelection={clearSelection} announce={announce} /></div>;
}

const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const greetingAt = (hour: number) => hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
const pad2 = (value: number) => String(value).padStart(2, '0');

/** 首页 Hero 的实时时钟：单独成组件，秒级刷新只重渲染这一小块，不惊动整页卡片；后台标签页暂停计时。 */
function HeroClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer = 0;
    const tick = () => setNow(new Date());
    const start = () => { window.clearInterval(timer); timer = window.setInterval(tick, 1000); };
    const onVisibility = () => { if (document.hidden) window.clearInterval(timer); else { tick(); start(); } };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, []);
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  return <>
    {/* 秒数只是视觉细节：整块用 aria-label 报时，避免读屏念成「20:04 32」。 */}
    <time className="hero-clock" dateTime={`${date}T${time}:${pad2(now.getSeconds())}`} aria-label={`现在时间 ${time}`}>
      <span className="hero-time" aria-hidden="true">{time}</span>
      <span className="hero-seconds" aria-hidden="true">{pad2(now.getSeconds())}</span>
    </time>
    <div className="hero-meta"><span className="hero-date">{now.getMonth() + 1}月{now.getDate()}日 · {weekdays[now.getDay()]}</span><span className="hero-greet">{greetingAt(now.getHours())}</span></div>
  </>;
}

function HomePage() {
  const app = useApp(); const [keyword, setKeyword] = useState(''), [sorting, setSorting] = useState(false);
  const home = app.homeQuery.data;
  const { quickOrder } = app.preferences;
  const quick = useMemo(() => arrangeQuick(home?.favorites ?? [], quickOrder), [home?.favorites, quickOrder]);
  // 键盘连续移动时，事件可能落在同一帧里，用 ref 取最新顺序避免基于过期数组计算。
  const quickRef = useRef(quick);
  useLayoutEffect(() => { quickRef.current = quick; }, [quick]);
  const saveQuickOrder = (next: string[]) => void app.updatePreferences({ quickOrder: next });
  const reorder = (id: string, targetId: string, position: 'before' | 'after') => {
    const list = quickRef.current;
    saveQuickOrder(moveQuick(list, list.map(book => book.id), id, targetId, position));
  };
  const canSort = app.identity.authenticated && quick.length > 1;
  const drag = useOrderDrag(`${app.scope}:home-quick`, sorting && canSort, (id, target) => reorder(id, target.id, target.position));
  useEffect(() => { if (!canSort) setSorting(false); }, [canSort]);
  const submit = (event: FormEvent) => {
    event.preventDefault(); const url = engineUrl(app.preferences.defaultEngine, keyword);
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };
  const counts = home?.counts;
  return <main className="page home-page"><h1 className="sr-only">导航首页</h1>
    <section className="search-panel">
      <HeroClock />
      <div className="engine-tabs" role="group" aria-label="搜索引擎">{engines.map(engine => <button type="button" key={engine.id} aria-pressed={engine.id === app.preferences.defaultEngine} className={`engine-tab ${engine.id === app.preferences.defaultEngine ? 'selected' : ''}`} onClick={() => { if (engine.id !== app.preferences.defaultEngine) void app.updatePreferences({ defaultEngine: engine.id }); }}><span className="engine-dot" style={{ '--engine-color': engine.color } as CSSProperties} />{engine.name}</button>)}</div>
      <form className="engine-search" onSubmit={submit}><Icon name="search" /><input aria-label="外部搜索关键词" placeholder={app.preferences.defaultEngine === 'github' ? '搜索 GitHub 仓库…' : `使用 ${engines.find(engine => engine.id === app.preferences.defaultEngine)?.name || 'Google'} 搜索网页或关键词…`} value={keyword} onChange={event => setKeyword(event.target.value)} required /><button type="submit">搜索 <Icon name="arrow" /></button></form></section>
    {app.homeQuery.isPending ? <Loading /> : app.homeQuery.isError ? <QueryError retry={() => void app.homeQuery.refetch()} /> : <>
      <section className="home-block"><div className="home-section-head"><h2>常用书签</h2><div className="home-section-ops">
        {canSort && <Button className={sorting ? 'soft' : ''} aria-pressed={sorting} onClick={() => setSorting(!sorting)}><Icon name={sorting ? 'check' : 'move'} />{sorting ? '完成排序' : '排序'}</Button>}
        {app.identity.authenticated ? <><Button onClick={() => app.openCategory()}><Icon name="folderPlus" />新建分类</Button><Button className="primary" onClick={app.addBookmark}><Icon name="plus" />添加书签</Button></> : <Button onClick={app.openLogin}><Icon name="unlock" />登录查看全部</Button>}</div></div>
        {sorting && <div className="home-sort-bar"><p className="home-sort-note" role="status">拖动卡片调整顺序，也可以聚焦手柄后按方向键移动，顺序会保存到账号，只影响首页展示。</p><button type="button" className="home-sort-reset" onClick={() => { saveQuickOrder([]); setSorting(false); }}>恢复默认顺序</button></div>}
        <div className={`quick-grid ${sorting ? 'is-sorting' : ''}`} data-order-list={sorting ? '' : undefined}>{quick.length ? quick.map(book => {
          const body = <><SiteIcon title={book.title} url={book.url} bookmarkId={book.id} /><span className="wrap"><strong title={book.title}>{book.title} <PrivateMark value={book.effectivePrivate} /></strong><small>{domain(resolveBookmarkUrl(book, app.addressMode))}</small></span></>;
          if (!sorting) return <VisitLink book={book} className="quick-item" key={book.id}>{body}</VisitLink>;
          const handle = drag.handleProps(book.id);
          const step = (offset: number) => {
            const list = quickRef.current;
            const from = list.findIndex(item => item.id === book.id);
            const target = list[from + offset];
            if (target) reorder(book.id, target.id, offset < 0 ? 'before' : 'after');
          };
          return <div className="quick-item is-sorting" key={book.id} {...drag.rowProps(book.id)}>{body}
            <button type="button" className="quick-handle" title="拖动调整顺序，或按方向键移动" aria-label={`拖动 ${book.title}`} {...handle}
              onKeyDown={event => { handle.onKeyDown(event); if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); step(-1); } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); step(1); } }}><Icon name="drag" /></button>
          </div>;
        }) : <div className="home-empty"><Icon name="star" /><span>{app.identity.authenticated ? '把书签设为星标，就会全部出现在这里。' : '登录后查看你的星标书签。'}</span></div>}</div>
        {counts && quick.length < counts.favorites && <p className="home-note">共 {counts.favorites} 个星标书签，首页显示前 {quick.length} 个，可在「全部书签」中查看其余内容。</p>}</section>
      <section className={`home-stats ${app.identity.authenticated ? '' : 'is-guest'}`} aria-label="收藏概览"><span><strong>{counts?.bookmarks ?? '—'}</strong><small>全部书签</small></span><span><strong>{counts?.categories ?? '—'}</strong><small>分类与子分类</small></span><span><strong>{counts?.favorites ?? '—'}</strong><small>星标收藏</small></span>{app.identity.authenticated && <span><strong>{counts?.private ?? '—'}</strong><small>私密书签</small></span>}</section>
    </>}
  </main>;
}

export default function App() {
  const app = useApp(); const navigate = useNavigate(), location = useLocation(); const [params] = useSearchParams();
  const [mobile, setMobile] = useState(false);
  const [categoryAnnouncement, setCategoryAnnouncement] = useState('');
  const pendingSearchFocus = useRef(false);
  const searchTimer = useRef<number | null>(null);
  const home = location.pathname === '/home';
  const editor = location.pathname.includes('/edit') || location.pathname === '/bookmarks/new';
  const pageName = home ? '导航首页' : editor ? '书签编辑' : '书签管理';
  // 顶栏搜索：输入停顿后再跳转，已在书签页时替换历史项，避免逐字产生大量返回记录。
  const queueSearch = (value: string) => {
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      searchTimer.current = null;
      navigate('/bookmarks?keyword=' + encodeURIComponent(value), { replace: window.location.pathname === '/bookmarks' });
    }, 250);
  };
  useEffect(() => () => { if (searchTimer.current !== null) window.clearTimeout(searchTimer.current); }, []);
  useEffect(() => { document.title = `${pageName} · ${APP_NAME}`; }, [pageName]);
  useEffect(() => { setMobile(false); }, [location.pathname, app.scope]);
  useEffect(() => {
    if (pendingSearchFocus.current && location.pathname === '/bookmarks') {
      document.querySelector<HTMLInputElement>('#library-search')?.focus();
      pendingSearchFocus.current = false;
    }
  }, [location.key, location.pathname]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        const input = document.querySelector<HTMLInputElement>('#library-search');
        if (input) input.focus();
        else { pendingSearchFocus.current = true; navigate('/bookmarks'); }
      }
      if (event.key === 'Escape') setMobile(false);
    };
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, [navigate]);
  const go = (path: string) => { navigate(path); setMobile(false); };
  const workspace = workspaceLinks.filter(item => app.preferences.workspaceItems.includes(item.id) && (item.id !== 'private' || app.identity.authenticated));
  const activeWorkspace = { home, all: !home && !params.get('categoryId') && !params.get('filter') && !params.get('privacy'),
    starred: params.get('filter') === 'starred', private: params.get('privacy') === 'private' };
  const workspaceCounts = { all: app.homeQuery.data?.counts.bookmarks, starred: app.homeQuery.data?.counts.favorites, private: app.homeQuery.data?.counts.private };
  if (app.identityQuery.isPending) return <Loading />;
  if (app.identityQuery.isError) return <main className="page"><QueryError retry={() => void app.identityQuery.refetch()} /></main>;
  return <><div className="shell" style={{ '--bookmark-font-size': `${app.preferences.bookmarkFontSize}px`, '--category-font-size': `${app.preferences.categoryFontSize}px` } as CSSProperties}><button className={`mobile-overlay ${mobile ? 'show' : ''}`} aria-label="关闭分类导航" onClick={() => setMobile(false)} /><aside className={`sidebar ${mobile ? 'open' : ''}`}>
    <Link className="brand" to="/home" onClick={() => setMobile(false)}><span className="brand-icon"><Icon name="bookmark" /></span><span><div className="brand-name">Link<em>ora</em></div><div className="brand-caption">YOUR DIGITAL LIBRARY</div></span></Link>
    <div className="side-scroll">{app.preferences.showWorkspace && workspace.length > 0 && <><div className="side-caption">工作空间</div><nav aria-label="工作空间">{workspace.map(item => <button key={item.id} className={`side-link ${activeWorkspace[item.id] ? 'active' : ''}`} onClick={() => go(item.path)}><Icon name={item.icon} />{item.name}{item.id !== 'home' && <span className="count">{workspaceCounts[item.id] ?? ''}</span>}</button>)}</nav></>}
      <div className="side-caption"><span>多级分类</span><span><button title="新增分类" aria-label="新增分类" onClick={() => app.openCategory()}><Icon name="plus" /></button><button title="管理分类" aria-label="管理分类" onClick={app.openManager}><Icon name="settings" /></button></span></div>
      <nav aria-label="多级分类树">{app.categoriesQuery.isPending ? <p className="sidebar-hint">正在加载分类…</p> : app.categoriesQuery.isError ? <button className="side-link" onClick={() => void app.categoriesQuery.refetch()}>重新加载分类</button> : app.categories.length ? <CategoryTree nodes={app.categories} close={() => setMobile(false)} announce={setCategoryAnnouncement} /> : <p className="sidebar-hint">还没有公开分类</p>}</nav><span className="sr-only" aria-live="polite">{categoryAnnouncement}</span></div>
    {app.identity.authenticated && <div className="side-bottom"><SyncStatusCard /></div>}
  </aside><div className="content"><header className="topbar"><div className="breadcrumb"><button className="icon-btn mobile-menu" aria-label="打开分类导航" onClick={() => setMobile(true)}><Icon name="menu" /></button><span>工作空间</span><Icon name="right" /><strong>{pageName}</strong></div><div className="top-actions"><label className="top-search"><Icon name="search" /><SearchInput id="top-search" aria-label="全局搜索书签" placeholder="搜索书签…" value={params.get('keyword') || ''} onValueChange={queueSearch} /><kbd>⌘ K</kbd></label><a className="icon-btn" href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" aria-label="项目源码（GitHub）" title={`查看 ${APP_NAME} 源码`}><Icon name="github" /></a><button className="icon-btn settings-trigger" aria-label="设置" title="设置" onClick={() => app.setDialog({ kind: 'settings' })}><Icon name="settings" /></button><button className="icon-btn" aria-label="切换主题" title={app.preferences.theme === 'light' ? '切换到深色模式' : '切换到浅色模式'} onClick={() => void app.updatePreferences({ theme: app.preferences.theme === 'light' ? 'dark' : 'light' })}><Icon name={app.preferences.theme === 'light' ? 'moon' : 'sun'} /></button><span className="top-divider" aria-hidden="true" />{app.identity.authenticated ? <button className="top-account" aria-label="账号菜单" title={app.identity.owner?.email || '账号'} onClick={() => app.setDialog({ kind: 'account' })}><span className="top-avatar" aria-hidden="true">{APP_NAME[0]}</span><span className="top-account-text"><strong>{app.identity.owner?.email}</strong></span><Icon name="down" className="top-account-more" /></button> : <button className="top-add" onClick={app.openLogin}><Icon name="unlock" />登录</button>}</div></header>
    <IconRefreshNotice /><div key={app.scope}><Routes><Route path="/home" element={<HomePage />} /><Route path="/bookmarks" element={<LibraryPage />} /><Route path="/bookmarks/new" element={<EditorPage />} /><Route path="/bookmarks/:id/edit" element={<EditorPage />} /><Route path="*" element={<Navigate to="/home" replace />} /></Routes></div>
  </div></div><Dialogs /></>;
}
