import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { api, ApiError, resetRequests, StaleSessionError, type RequestOptions } from './api';
import { defaults, flattenCategories, isBookmarkSort, normalizePreferences, type AddressMode, type BookmarkSort, type Category, type Home, type Identity, type Impact, type Preferences, type IconRefreshJob } from './types';
import { IconGeneration } from './icon-generation';

export interface ConfirmOptions { title: string; description: string; impact?: Impact; label?: string; danger?: boolean }
export type SettingsSection = 'appearance' | 'backups';
export type ActiveDialog = null | { kind: 'login' | 'account' | 'manager' } | { kind: 'settings'; section?: SettingsSection }
  | { kind: 'category'; category?: Category; parentId?: string | null };
const addressModeKey = 'linkora.bookmark.addressMode';
const categorySortsKey = 'linkora.bookmark.categorySorts';

function storedCategorySorts(): Map<string, BookmarkSort> {
  const sorts = new Map<string, BookmarkSort>();
  try {
    const stored = JSON.parse(localStorage.getItem(categorySortsKey) || '{}') as Record<string, unknown>;
    for (const [id, sort] of Object.entries(stored)) {
      if (isBookmarkSort(sort)) sorts.set(id, sort);
    }
  } catch { /* 存储不可用时使用默认排序。 */ }
  return sorts;
}

function storedAddressMode(): AddressMode {
  try { return localStorage.getItem(addressModeKey) === 'url2' ? 'url2' : 'url'; }
  catch { return 'url'; }
}

function guestPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem('linkora.guest.preferences') || '{}') as Partial<Preferences>;
    return normalizePreferences(value);
  } catch { return defaults; }
}

function useAppState() {
  const [addressMode, setAddressMode] = useState(storedAddressMode);
  const [categorySorts, setCategorySorts] = useState(storedCategorySorts);
  const rememberCategorySort = (categoryId: string, sort: BookmarkSort) => {
    if (categorySorts.get(categoryId) === sort) return;
    const next = new Map(categorySorts).set(categoryId, sort);
    setCategorySorts(next);
    try { localStorage.setItem(categorySortsKey, JSON.stringify(Object.fromEntries(next))); }
    catch { /* 存储不可用时，本次打开期间仍会记住排序。 */ }
  };
  const updateAddressMode = (mode: AddressMode) => {
    setAddressMode(mode);
    try { localStorage.setItem(addressModeKey, mode); } catch { /* 禁用存储时仍允许切换访问地址。 */ }
  };
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const previousScope = useRef<string | null>(null);
  const pendingRestoreLogin = useRef(false);
  const identityQuery = useQuery({ queryKey: ['identity'], staleTime: 0, retry: false, queryFn: async ({ signal }) => {
    const next = await api<Identity>('/auth/me', { signal });
    const nextScope = next.owner?.id || 'guest';
    if (previousScope.current !== null && previousScope.current !== nextScope) resetRequests();
    previousScope.current = nextScope;
    return next;
  } });
  const identity = identityQuery.data || { authenticated: false };
  const refetchIdentity = identityQuery.refetch;
  const scope = identity.owner?.id || 'guest';
  const ready = identityQuery.isSuccess;
  const call = useCallback(<T,>(path: string, options: RequestOptions = {}) => api<T>(path, { ...options, csrf: identity.csrfToken }), [identity.csrfToken]);
  const [iconGeneration, setIconGeneration] = useState(0);
  const reloadIcons = useCallback(() => setIconGeneration(value => value + 1), []);
  const [iconTask, setIconTask] = useState<{ scope: string; id: string } | null>(null);
  const [startingIcons, setStartingIcons] = useState(false);
  const iconJobId = identity.authenticated && iconTask?.scope === scope ? iconTask.id : null;
  const iconJobQuery = useQuery({ queryKey: ['data', scope, 'icon-refresh', iconJobId], enabled: ready && !!iconJobId,
    queryFn: ({ signal }) => call<IconRefreshJob>(`/icon-refresh-jobs/${iconJobId}`, { signal }), retry: false,
    refetchInterval: query => query.state.data?.state === 'completed' || query.state.error ? false : 1500 });
  const progress = useRef('');
  useEffect(() => {
    const job = iconJobQuery.data;
    if (!job || !iconJobId) return;
    const next = `${scope}:${job.id}:${job.processed}:${job.state}`;
    if (progress.current !== next) { progress.current = next; reloadIcons(); }
  }, [iconJobQuery.data, iconJobId, scope, reloadIcons]);
  useEffect(() => {
    if (iconJobQuery.error && !(iconJobQuery.error instanceof StaleSessionError)) {
      toast.error(errorMessage(iconJobQuery.error)); setIconTask(null);
    }
  }, [iconJobQuery.error]);
  const startIconRefresh = async (bookmarkIds?: string[]) => {
    setStartingIcons(true);
    try {
      const job = await call<IconRefreshJob>('/icon-refresh-jobs', { method: 'POST', body: bookmarkIds ? { scope: 'selected', bookmarkIds } : { scope: 'all' } });
      setIconTask({ scope, id: job.id });
      client.setQueryData(['data', scope, 'icon-refresh', job.id], job);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.jobId) setIconTask({ scope, id: error.jobId });
      else if (!(error instanceof StaleSessionError)) toast.error(errorMessage(error));
    } finally { setStartingIcons(false); }
  };
  const [dialog, setDialog] = useState<ActiveDialog>(null);
  const [confirmation, setConfirmation] = useState<ConfirmOptions | null>(null);
  const pendingConfirmation = useRef<((result: boolean) => void) | null>(null);
  const closeDialog = useCallback((accepted = false) => {
    if (pendingConfirmation.current) {
      pendingConfirmation.current(accepted); pendingConfirmation.current = null; setConfirmation(null);
    } else setDialog(null);
  }, []);
  const closeAllDialogs = useCallback(() => {
    pendingConfirmation.current?.(false); pendingConfirmation.current = null; setConfirmation(null); setDialog(null);
  }, []);
  const confirm = useCallback((options: ConfirmOptions) => {
    pendingConfirmation.current?.(false);
    return new Promise<boolean>(resolve => { pendingConfirmation.current = resolve; setConfirmation(options); });
  }, []);
  const removeOldData = useCallback((currentScope: string) => {
    const filter = { predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === 'data' && query.queryKey[1] !== currentScope };
    void client.cancelQueries(filter); client.removeQueries(filter);
  }, [client]);

  useEffect(() => {
    removeOldData(scope); closeAllDialogs(); setIconTask(null);
    if (scope === 'guest' && pendingRestoreLogin.current) { pendingRestoreLogin.current = false; setDialog({ kind: 'login' }); }
  }, [scope, removeOldData, closeAllDialogs]);
  const expire = useCallback(() => {
    resetRequests(); previousScope.current = 'guest';
    void client.cancelQueries();
    client.setQueryData<Identity>(['identity'], { authenticated: false });
    removeOldData('guest'); closeAllDialogs();
  }, [client, closeAllDialogs, removeOldData]);
  useEffect(() => {
    window.addEventListener('session-expired', expire);
    const focus = () => { void refetchIdentity(); };
    window.addEventListener('focus', focus);
    return () => { window.removeEventListener('session-expired', expire); window.removeEventListener('focus', focus); };
  }, [expire, refetchIdentity]);

  const categoriesQuery = useQuery({ queryKey: ['data', scope, 'categories'], enabled: ready,
    queryFn: ({ signal }) => call<Category[]>('/categories/tree', { signal }) });
  const homeQuery = useQuery({ queryKey: ['data', scope, 'home'], enabled: ready,
    queryFn: ({ signal }) => call<Home>('/home', { signal }) });
  const tagsQuery = useQuery({ queryKey: ['data', scope, 'tags'], enabled: ready,
    queryFn: ({ signal }) => call<{ id: string; name: string; count: number }[]>('/tags', { signal }) });
  const preferencesQuery = useQuery({ queryKey: ['data', scope, 'preferences'], enabled: ready && identity.authenticated,
    queryFn: ({ signal }) => call<Preferences>('/preferences', { signal }) });
  const [guest, setGuest] = useState(guestPreferences);
  // 缓存归一化结果：否则每次渲染都会生成新对象与新数组，导致全树重渲染、首页顺序每次重算。
  const preferences = useMemo(() => ({ ...normalizePreferences(identity.authenticated ? preferencesQuery.data || defaults : guest), defaultView: guest.defaultView }),
    [identity.authenticated, preferencesQuery.data, guest]);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
    // 浏览器地址栏配色跟随应用主题，而不是只看系统深浅：收起 index.html 的两条 media meta，只留一条。
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    if (!metas.length) return;
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    const [first] = metas;
    first.removeAttribute('media');
    if (bg) first.content = bg;
    metas.slice(1).forEach(meta => meta.remove());
  }, [preferences.theme]);
  const preferencesWrites = useRef<Promise<unknown>>(Promise.resolve());
  const preferencesRevision = useRef(0);
  const updatePreferences = async (patch: Partial<Preferences>) => {
    if (!identity.authenticated || patch.defaultView) {
      const next = { ...guest, ...(identity.authenticated ? { defaultView: patch.defaultView! } : patch) };
      setGuest(next);
      try { localStorage.setItem('linkora.guest.preferences', JSON.stringify(next)); } catch { /* 禁用存储时仍允许切换视图。 */ }
    }
    if (!identity.authenticated) return true;
    const key = ['data', scope, 'preferences'];
    // 乐观更新必须立即生效：键盘连续移动时若等上一笔请求返回再改缓存，下一次移动会基于旧顺序计算而丢步。
    // 请求仍然串行，只有最后一次写入的响应才会覆盖缓存，避免中间响应把后续改动回退。
    const revision = ++preferencesRevision.current;
    const before = client.getQueryData<Preferences>(key) ?? preferences;
    client.setQueryData(key, { ...before, ...patch });
    const write = async () => {
      try {
        const saved = await call<Preferences>('/preferences', { method: 'PATCH', body: patch });
        if (revision === preferencesRevision.current) client.setQueryData(key, saved);
        return true;
      } catch (error) {
        if (!(error instanceof StaleSessionError)) {
          if (revision === preferencesRevision.current) client.setQueryData(key, before);
          else void client.invalidateQueries({ queryKey: key });
          toast.error(errorMessage(error));
        }
        return false;
      }
    };
    const result = preferencesWrites.current.then(write, write);
    preferencesWrites.current = result.catch(() => undefined);
    return result;
  };
  const refresh = useCallback(() => client.invalidateQueries({ queryKey: ['data', scope] }), [client, scope]);
  const refreshSyncStatus = useCallback(() => client.invalidateQueries({ queryKey: ['data', scope, 'sync-status'] }), [client, scope]);
  const login = async (email: string, password: string, sessionDays: number | null) => {
    const next = await call<Identity>('/auth/login', { method: 'POST', body: { email, password, sessionDays } });
    resetRequests(); await client.cancelQueries(); previousScope.current = next.owner!.id;
    removeOldData(next.owner!.id); client.setQueryData(['identity'], next); closeDialog(); toast.success('登录成功，全部收藏已就绪');
  };
  const logout = async () => {
    try { await call('/auth/logout', { method: 'POST' }); expire(); navigate('/home'); toast.success('已退出登录'); }
    catch (error) { if (!(error instanceof StaleSessionError)) toast.error(errorMessage(error)); }
  };
  const finishRestore = (sessionPreserved: boolean) => {
    resetRequests();
    if (!sessionPreserved) {
      pendingRestoreLogin.current = scope !== 'guest';
      expire(); navigate('/home');
      if (scope === 'guest') setDialog({ kind: 'login' });
      toast.success('数据已恢复，请使用恢复结果中的账号重新登录');
      return;
    }
    setDialog(null);
    void client.invalidateQueries();
    void refetchIdentity();
    navigate('/bookmarks');
    toast.success('数据已恢复');
  };
  useEffect(() => {
    if (!ready || identity.authenticated) return;
    try { if (sessionStorage.getItem('linkora.setup.login') === '1') { sessionStorage.removeItem('linkora.setup.login'); setDialog({ kind: 'login' }); } }
    catch { /* Login remains available when session storage is disabled. */ }
  }, [ready, identity.authenticated]);
  const openLogin = () => setDialog({ kind: 'login' });
  const openCategory = (category?: Category, parentId?: string | null) => {
    if (!identity.authenticated) return openLogin();
    setDialog({ kind: 'category', category, parentId });
  };
  const openManager = () => identity.authenticated ? setDialog({ kind: 'manager' }) : openLogin();
  const addBookmark = () => {
    if (!identity.authenticated) return openLogin();
    const onLibrary = matchPath('/bookmarks', location.pathname);
    const search = onLibrary ? location.search : '';
    const defaultCategoryId = new URLSearchParams(search).get('categoryId');
    // 带上来源地址（含当前分类与筛选），取消或返回时回到原处，而不是总回到全部书签。
    navigate('/bookmarks/new', { state: { defaultCategoryId, from: `${location.pathname}${search}` } });
  };
  const saveWithPreview = async <T,>(resource: 'categories' | 'bookmarks', id: string, payload: unknown) => {
    const impact = await call<Impact>(`/${resource}/${id}/preview`, { method: 'POST', body: payload });
    if ((impact.becomingPublicBookmarks || impact.becomingPublicCategories) && !await confirm({ title: '确认公开这些内容？',
      description: '此修改会让部分内容对访客可见，请核对影响范围。', impact, label: '确认修改并公开', danger: true })) return null;
    return call<T>(`/${resource}/${id}`, { method: 'PATCH', body: { ...(payload as object), expectedRevision: impact.revision, confirmedPublic: true } });
  };
  return { identity, identityQuery, scope, ready, call, addressMode, updateAddressMode, categorySorts, rememberCategorySort, iconGeneration, reloadIcons, iconJob: iconJobId ? iconJobQuery.data : undefined,
    iconJobId, startingIcons, startIconRefresh, dismissIconJob: () => setIconTask(null), categoriesQuery, categories: categoriesQuery.data || [],
    flatCategories: flattenCategories(categoriesQuery.data || []), homeQuery, tagsQuery, preferences, preferencesQuery,
    updatePreferences, refresh, refreshSyncStatus, login, logout, finishRestore, dialog, confirmation, setDialog, closeDialog, confirm, openLogin, openCategory, openManager, addBookmark, saveWithPreview };
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试';
type AppState = ReturnType<typeof useAppState>;
const Context = createContext<AppState | null>(null);
export function AppProvider({ children }: { children: ReactNode }) {
  const state = useAppState();
  return <Context.Provider value={state}><IconGeneration.Provider value={state.iconGeneration}>{children}</IconGeneration.Provider></Context.Provider>;
}
export function useApp() { const value = useContext(Context); if (!value) throw new Error('缺少 AppProvider'); return value; }
