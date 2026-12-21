import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { AppProvider } from './state';
import { moveItem } from './ordering';
import { defaults, type Bookmark, type Category, type BookmarkIconConfig, type Preferences } from './types';

const book: Bookmark = { id: 'book-1', title: '测试书签', url: 'https://example.test/one', url2: null, description: '', notes: '',
  categoryId: null, categoryPath: '未分类', tags: [], isPrivate: false, effectivePrivate: false, inheritedPrivate: false,
  isFavorite: false, visitCount: 0, createdAt: '2026-10-31', updatedAt: '2026-10-31' };
let authenticated = false;
let failPreferences = false;
let serverPreferences: Preferences;
let categories: Category[] = [];
let books = [book];
let iconConfig: BookmarkIconConfig;
let refreshJobState = 'completed';
let orderRevision = 11;
let staleOrder = false;
let syncState: 'ok' | 'off' | 'error' = 'ok';
/** 模拟「备份之后数据又改过」：非空时返回比备份更新的改动时间。 */
let syncChangedAt: string | null = null;
/** 模拟「远端比本地新」：非空时最新备份里那份数据的改动时间更新。 */
let syncRemoteAt: string | null = null;
/** 模拟旧版本写的清单：没有记录数据版本。 */
let syncLegacy = false;

function renderApp(path = '/bookmarks') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><AppProvider><App /></AppProvider></MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear(); authenticated = false; failPreferences = false; categories = []; books = [book];
  orderRevision = 11; staleOrder = false; syncState = 'ok'; syncChangedAt = null; syncRemoteAt = null; syncLegacy = false;
  serverPreferences = { ...defaults, defaultView: 'list' };
  iconConfig = { source: 'auto', version: null, dashboardId: null, iconifyId: null, uploaded: false }; refreshJobState = 'completed';
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.replace('/api/v1', '');
    const page = Number(url.searchParams.get('page') || 1), pageSize = Number(url.searchParams.get('pageSize') || 50);
    const detail = books.find(item => path === `/bookmarks/${item.id}`);
    if (path === '/backups/webdav') return Response.json({ configured: true, directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner' });
    if (path === '/backups/sync-status') {
      if (syncState === 'error') return Response.json({ message: '无法读取备份目录' }, { status: 503 });
      // 同一份数据的改动时间：远程与当前都取这个基准值，相等就代表网盘上就是当前数据。
      const base = new Date(Date.now() - 3 * 86_400_000).toISOString();
      return Response.json(syncState === 'off'
        ? { configured: false, backupCount: 0, lastBackupAt: null, remoteUpdatedAt: null, dataUpdatedAt: null, directoryUrl: '' }
        : { configured: true, backupCount: 2, lastBackupAt: new Date(Date.now() - 120_000).toISOString(),
          remoteUpdatedAt: syncLegacy ? null : syncRemoteAt || base, dataUpdatedAt: syncChangedAt || base,
          directoryUrl: 'https://cloud.example.test/dav/linkora' });
    }
    if (path === '/preferences') {
      if (init?.method === 'PATCH' && !failPreferences) Object.assign(serverPreferences, JSON.parse(init.body as string));
      return Response.json(serverPreferences, { status: init?.method === 'PATCH' && failPreferences ? 503 : 200 });
    }
    if (detail) {
      if (init?.method === 'PATCH') Object.assign(detail, JSON.parse(init.body as string));
      return Response.json(detail);
    }
    if (path.endsWith('/reorder') && init?.method === 'POST') {
      const { targetId, position, expectedRevision } = JSON.parse(init.body as string);
      if (staleOrder || expectedRevision !== orderRevision) return Response.json({ message: '书签内容已变化，请根据刷新后的列表重试' }, { status: 409 });
      books = moveItem(books, path.split('/')[2], targetId, position);
      return Response.json({ revision: ++orderRevision }, { status: 201 });
    }
    if (path === '/bookmarks' && url.searchParams.get('sort') === 'custom') {
      const id = url.searchParams.get('categoryId');
      const direct = books.filter(item => item.categoryId === id);
      const parent = categories.find(category => category.id === id);
      const descendants = url.searchParams.get('includeDescendants') === 'true' && parent
        ? books.filter(item => item.categoryId !== id && item.categoryPath.startsWith(parent.path + ' / ')) : [];
      const matches = [...direct, ...descendants];
      return Response.json({ items: matches.slice((page - 1) * pageSize, page * pageSize), total: matches.length, page, pageSize, ...(authenticated && { revision: orderRevision }) });
    }
    if (path.endsWith('/preview')) return Response.json({ revision: 0, becomingPublicBookmarks: 0, becomingPublicCategories: 0 });
    if (path === '/bookmarks' && init?.method === 'POST') {
      const created = { ...book, ...JSON.parse(init.body as string), id: 'created-book' };
      books.push(created); return Response.json(created);
    }
    if (path === `/bookmarks/${book.id}/icon-config`) {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body as string);
        iconConfig = { source: body.source, dashboardId: body.dashboardId || null, iconifyId: body.iconifyId || null, version: 'next-version', uploaded: false };
      }
      return Response.json(iconConfig);
    }
    if (path === `/bookmarks/${book.id}/icon-upload`) {
      iconConfig = { source: 'upload', dashboardId: null, iconifyId: null, version: 'uploaded-version', uploaded: true };
      return Response.json(iconConfig);
    }
    if (path === '/icon-library') {
      const items = url.searchParams.get('source') === 'iconify'
        ? [{ id: 'mdi:github', name: 'github' }]
        : [{ id: 'github', name: 'GitHub' }, { id: 'github-light', name: 'GitHub Light' }];
      return Response.json({ items, total: 2, page, pageSize: 24 });
    }
    if (path.startsWith('/icon-refresh-jobs')) return Response.json({ id: 'job-one', state: refreshJobState, total: 1, processed: 1, success: 1, failed: 0, skipped: 0,
      totalOrigins: 1, processedOrigins: 1, page: 1, pageSize: 24, results: [{ id: book.id, title: book.title, status: 'success', reason: 'success' }] });
    const data = path === '/auth/me' ? (authenticated ? { authenticated: true, owner: { id: 'owner-1', email: 'owner@example.test' } } : { authenticated: false })
      : path === '/auth/logout' ? (authenticated = false, {})
      : path === '/categories/tree' ? categories : path === '/tags' ? []
      : path === '/home' ? { favorites: books.filter(item => item.isFavorite), counts: { bookmarks: books.length, categories: 0, favorites: books.filter(item => item.isFavorite).length } }
      : { items: books.slice((page - 1) * pageSize, page * pageSize), total: books.length, page, pageSize };
    return Response.json(data);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('添加书签的默认分类', () => {
  beforeEach(() => {
    authenticated = true;
    const parent: Category = { id: 'dev', name: '开发工具', parentId: null, path: '开发工具', sortOrder: 0, count: 0,
      isPrivate: false, effectivePrivate: false, inheritedPrivate: false, manualOrder: false, children: [] };
    parent.children = [{ ...parent, id: 'frontend', name: '前端开发', parentId: parent.id, path: '开发工具 / 前端开发' }];
    categories = [parent];
  });

  it.each([
    ['父分类', '/bookmarks?categoryId=dev', 'dev'],
    ['子分类', '/bookmarks?categoryId=frontend&sort=custom', 'frontend'],
    ['导航首页', '/home', ''],
    ['全部书签', '/bookmarks', ''],
    ['分类不存在', '/bookmarks?categoryId=missing', ''],
  ])('%s打开表单时选中对应的默认值', async (_name, path, expected) => {
    renderApp(path);
    await userEvent.click(await screen.findByRole('button', { name: '添加书签' }));
    expect(await screen.findByLabelText('所在分类')).toHaveValue(expected);
  });

  it.each([['保留默认值', undefined, 'frontend'], ['手动改为未分类', '', null]])('%s后按表单选择保存', async (_name, selection, expected) => {
    renderApp('/bookmarks?categoryId=frontend');
    await userEvent.click(await screen.findByRole('button', { name: '添加书签' }));
    const category = await screen.findByLabelText('所在分类');
    if (selection !== undefined) await userEvent.selectOptions(category, selection);
    await userEvent.type(screen.getByLabelText(/书签名称/), '分类测试书签');
    await userEvent.type(screen.getByLabelText(/网站地址/), 'https://example.test/category');
    await userEvent.click(screen.getByRole('button', { name: '保存书签' }));
    await screen.findByRole('heading', { name: expected === 'frontend' ? '前端开发' : '全部书签' });
    const request = vi.mocked(fetch).mock.calls.find(([url, init]) => url === '/api/v1/bookmarks' && init?.method === 'POST');
    expect(JSON.parse(request![1]!.body as string)).toMatchObject({ categoryId: expected });
    // 保存到子分类后，侧栏要自动展开它的父分类，否则看不到书签落在哪。
    if (expected) {
      expect(await screen.findByRole('button', { name: '折叠开发工具' })).toBeInTheDocument();
      expect(serverPreferences.expandedCategories).toEqual(['dev']);
    } else {
      expect(serverPreferences.expandedCategories).toEqual([]);
      expect(screen.getByRole('button', { name: '展开开发工具' })).toBeInTheDocument();
    }
  });
  it.each([['来源分类', '/bookmarks?categoryId=frontend', '前端开发'], ['导航首页', '/home', '导航首页']])('%s打开表单后取消，回到来源页面而不是全部书签', async (_name, path, heading) => {
    renderApp(path);
    await userEvent.click(await screen.findByRole('button', { name: '添加书签' }));
    await screen.findByRole('button', { name: '保存书签' });
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '全部书签' })).not.toBeInTheDocument();
  });
});

describe('分类直属书签手动排序', () => {
  const categoryId = 'order-category';
  const url = '/bookmarks?categoryId=' + categoryId;
  beforeEach(() => {
    authenticated = true;
    categories = [{ id: categoryId, name: '排序分类', parentId: null, path: '排序分类', sortOrder: 0, count: 2,
      isPrivate: false, effectivePrivate: false, inheritedPrivate: false, manualOrder: false, children: [] }];
    books = [{ ...book, categoryId, title: '书签甲' }, { ...book, categoryId, id: 'book-2', title: '书签乙' }];
  });
  it('顶级分类可混排分支内的书签，保存时传入当前页面', async () => {
    const child = { ...categories[0], id: 'order-child', parentId: categoryId, path: '排序分类 / 子分类', name: '子分类', count: 1 };
    categories[0].children = [child];
    books.push({ ...book, id: 'book-child', categoryId: child.id, categoryPath: child.path, title: '子分类书签' });
    const user = userEvent.setup();
    renderApp(url);
    await user.selectOptions(await screen.findByLabelText('排序'), 'custom');
    const editOrder = await screen.findByRole('button', { name: '调整顺序' });
    expect(screen.getByRole('link', { name: '子分类书签' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上移 书签乙' })).not.toBeInTheDocument();
    await user.click(editOrder);
    const up = await screen.findByRole('button', { name: '上移 书签乙' });
    expect(screen.getByRole('link', { name: '子分类书签' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拖动 子分类书签' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下移 书签乙' })).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByRole('button', { name: '上移 书签甲' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(up);
    await waitFor(() => expect(screen.getByRole('button', { name: '上移 书签乙' })).toHaveAttribute('aria-disabled', 'true'));
    const calls = vi.mocked(fetch).mock.calls;
    await user.click(screen.getByRole('button', { name: '完成调整' }));
    expect(screen.queryByRole('button', { name: '上移 书签乙' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '子分类书签' })).toBeInTheDocument();
    expect(calls.some(([input]) => String(input).includes('sort=custom&includeDescendants=true'))).toBe(true);
    expect(calls.find(([input]) => input === '/api/v1/bookmarks/book-2/reorder')?.[1]).toMatchObject({
      method: 'POST', body: JSON.stringify({ categoryId, targetId: 'book-1', position: 'before', expectedRevision: 11 }),
    });
  });
  it.each(['&keyword=书签', '&pageSize=1'])('搜索或分页时只显示顺序 %s', async suffix => {
    renderApp(url + '&sort=custom' + suffix);
    expect((await screen.findAllByRole('link', { name: '书签甲' })).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '上移 书签甲' })).not.toBeInTheDocument();
  });
  it('各分类记住自己的排序，重新打开后仍可恢复', async () => {
    categories.push({ ...categories[0], id: 'other-category', name: '另一个分类', path: '另一个分类', count: 0 });
    const user = userEvent.setup();
    const app = renderApp(url);
    const sort = () => screen.getByLabelText('排序');
    const openCategory = (name: RegExp) => user.click(within(screen.getByRole('navigation', { name: '多级分类树' })).getByRole('button', { name }));
    await user.selectOptions(await screen.findByLabelText('排序'), 'custom');
    await screen.findByRole('button', { name: '调整顺序' });
    await openCategory(/^另一个分类/);
    expect(sort()).toHaveValue('newest');
    await user.selectOptions(sort(), 'title');
    await openCategory(/^排序分类/);
    expect(sort()).toHaveValue('custom');
    await screen.findByRole('button', { name: '调整顺序' });
    expect(screen.queryByRole('button', { name: '完成调整' })).not.toBeInTheDocument();
    await openCategory(/^另一个分类/);
    expect(sort()).toHaveValue('title');
    app.unmount();
    const reopened = renderApp(url);
    expect(await screen.findByLabelText('排序')).toHaveValue('custom');
    await user.selectOptions(sort(), 'newest');
    reopened.unmount();
    renderApp(url);
    expect(await screen.findByLabelText('排序')).toHaveValue('newest');
  });
  it('分类已有手动顺序时默认使用手动排序，但尊重上次选择', async () => {
    categories[0].manualOrder = true;
    const app = renderApp(url);
    await waitFor(() => expect(screen.getByLabelText('排序')).toHaveValue('custom'));
    await screen.findByRole('button', { name: '调整顺序' });
    app.unmount();
    localStorage.setItem('linkora.bookmark.categorySorts', JSON.stringify({ [categoryId]: 'newest' }));
    renderApp(url);
    await waitFor(() => expect(screen.getByLabelText('排序')).toHaveValue('newest'));
    expect(screen.queryByRole('button', { name: '调整顺序' })).not.toBeInTheDocument();
  });
  it('网址指定的排序优先，但打开链接不会覆盖已记住的排序', async () => {
    localStorage.setItem('linkora.bookmark.categorySorts', JSON.stringify({ [categoryId]: 'custom' }));
    const app = renderApp(url + '&sort=oldest');
    expect(await screen.findByLabelText('排序')).toHaveValue('oldest');
    app.unmount();
    renderApp(url);
    expect(await screen.findByLabelText('排序')).toHaveValue('custom');
  });
  it('跨页分类可完整加载后再调整顺序', async () => {
    books.push(...Array.from({ length: 99 }, (_, index) => ({ ...book, categoryId, id: 'additional-' + index, title: '额外书签 ' + index })));
    renderApp(url + '&sort=custom');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '调整顺序' }));
    await screen.findByRole('button', { name: '上移 额外书签 98' });
    await user.click(screen.getByRole('button', { name: '完成调整' }));
    expect(screen.queryByRole('button', { name: '上移 书签乙' })).not.toBeInTheDocument();
  });
  it('访客可以查看手动顺序', async () => {
    authenticated = false;
    renderApp(url + '&sort=custom');
    await screen.findByText(/登录后可调整顺序/);
    await screen.findByRole('link', { name: '书签甲' });
    expect(screen.queryByRole('button', { name: '上移 书签甲' })).not.toBeInTheDocument();
  });
  it('冲突时重载并保留已保存的顺序', async () => {
    staleOrder = true;
    const notify = vi.spyOn(toast, 'error');
    renderApp(url + '&sort=custom');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '调整顺序' }));
    await user.click(await screen.findByRole('button', { name: '上移 书签乙' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('书签内容已变化，请根据刷新后的列表重试'));
    expect(screen.getByRole('button', { name: '上移 书签甲' })).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('书签搜索中文输入', () => {
  const searchRequests = () => vi.mocked(fetch).mock.calls.map(([input]) => new URL(input as string, 'http://localhost'))
    .filter(url => url.pathname === '/api/v1/bookmarks' && url.searchParams.has('keyword'));

  it.each([
    ['全局搜索书签', '/home'],
    ['全局搜索书签', '/bookmarks?sort=title&page=2'],
    ['搜索书签', '/bookmarks?sort=title&page=2'],
  ])('%s 在 %s 组词时保留输入，选词后才搜索', async (label, path) => {
    renderApp(path);
    const input = await screen.findByRole('textbox', { name: label });
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'zhong' } });
    expect(input).toHaveValue('zhong');
    expect(input).toHaveFocus();
    expect(searchRequests()).toHaveLength(0);
    fireEvent.change(input, { target: { value: '中文' } });
    expect(input).toHaveValue('中文');
    expect(searchRequests()).toHaveLength(0);
    fireEvent.compositionEnd(input, { data: '中文' });
    fireEvent.change(input, { target: { value: '中文' } });
    await waitFor(() => expect(searchRequests().map(url => url.searchParams.get('keyword'))).toEqual(['中文']));
    expect(screen.getByRole('textbox', { name: '全局搜索书签' })).toHaveValue('中文');
    expect(screen.getByRole('textbox', { name: '搜索书签' })).toHaveValue('中文');
    expect(searchRequests()[0].searchParams.has('page')).toBe(false);
    expect(searchRequests()[0].searchParams.get('sort')).toBe(label === '搜索书签' ? 'title' : null);
    expect(input).toHaveFocus();
  });

  it.each(['全局搜索书签', '搜索书签'])('%s 保持英文、中文粘贴和清空搜索可用', async label => {
    const user = userEvent.setup();
    renderApp('/bookmarks?sort=title&page=2');
    const input = await screen.findByRole('textbox', { name: label });
    await user.type(input, 'test');
    await waitFor(() => expect(searchRequests().at(-1)?.searchParams.get('keyword')).toBe('test'));
    await user.clear(input);
    await user.paste('中文');
    await waitFor(() => expect(searchRequests().at(-1)?.searchParams.get('keyword')).toBe('中文'));
    await user.clear(input);
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: '全局搜索书签' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: '搜索书签' })).toHaveValue('');
    });
  });

  it('从网址恢复关键词，切换导航后同步重置两个输入框', async () => {
    renderApp('/bookmarks?keyword=中文');
    expect(await screen.findByRole('textbox', { name: '全局搜索书签' })).toHaveValue('中文');
    expect(screen.getByRole('textbox', { name: '搜索书签' })).toHaveValue('中文');
    await userEvent.click(screen.getByRole('button', { name: /^星标收藏/ }));
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: '全局搜索书签' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: '搜索书签' })).toHaveValue('');
    });
  });
});

describe('书签图标管理界面', () => {
  it('未保存书签和未保存 URL 暂停人工配置，不为新书签请求配置', async () => {
    authenticated = true;
    const view = renderApp('/bookmarks/new');
    await screen.findByText('保存书签后可选择或上传图标。');
    expect(vi.mocked(fetch).mock.calls.some(call => String(call[0]).includes('/icon-config'))).toBe(false);
    view.unmount(); renderApp(`/bookmarks/${book.id}/edit`);
    const input = await screen.findByLabelText('网站地址', { exact: false });
    await screen.findByRole('button', { name: '从图标库选择' });
    await userEvent.clear(input); await userEvent.type(input, 'https://other.test');
    expect(screen.getByRole('button', { name: '从图标库选择' })).toBeDisabled();
    expect(screen.getByLabelText('上传书签图标')).toBeDisabled();
    expect(screen.getByText('先保存网站地址，再修改图标。')).toBeInTheDocument();
  });

  it('明确应用 Dashboard 图标并保留其他未保存输入', async () => {
    authenticated = true; renderApp(`/bookmarks/${book.id}/edit`);
    const title = await screen.findByLabelText('书签名称', { exact: false });
    await userEvent.clear(title); await userEvent.type(title, '还未保存的名称');
    await userEvent.click(await screen.findByRole('button', { name: '从图标库选择' }));
    await userEvent.type(screen.getByLabelText('搜索图标库'), 'github');
    await userEvent.click(await screen.findByRole('button', { name: '选择图标 github-light' }));
    expect(vi.mocked(fetch).mock.calls.some(call => call[1]?.method === 'PATCH' && String(call[0]).endsWith('/icon-config'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: '应用图标' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(title).toHaveValue('还未保存的名称');
    expect(screen.getByText('Dashboard Icons', { exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '恢复自动' }));
    await screen.findByText('自动 Favicon', { exact: true });
  });

  it('切换图标来源会清除旧选择，Iconify 通过同源接口预览和应用', async () => {
    authenticated = true; renderApp(`/bookmarks/${book.id}/edit`);
    await userEvent.click(await screen.findByRole('button', { name: '从图标库选择' }));
    await userEvent.click(await screen.findByRole('button', { name: '选择图标 github-light' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '图标来源' }), 'iconify');
    expect(screen.getByRole('button', { name: '应用图标' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '选择图标 github-light' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('搜索图标库'), 'github');
    const option = await screen.findByRole('button', { name: '选择图标 mdi:github' });
    expect(option.querySelector('img')).toHaveAttribute('src', '/api/v1/icon-library/mdi%3Agithub/preview?source=iconify');
    await userEvent.click(option);
    await userEvent.click(screen.getByRole('button', { name: '应用图标' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const sent = vi.mocked(fetch).mock.calls.find(call => call[1]?.method === 'PATCH' && String(call[0]).endsWith('/icon-config'))!;
    expect(JSON.parse(sent[1]!.body as string)).toEqual({ source: 'iconify', iconifyId: 'mdi:github', expectedVersion: null });
    expect(screen.getByText('Iconify', { exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '从图标库选择' }));
    expect(screen.getByRole('combobox', { name: '图标来源' })).toHaveValue('iconify');
    expect(within(screen.getByRole('dialog')).getByText('mdi:github', { exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await userEvent.click(screen.getByRole('button', { name: '恢复自动' }));
    await screen.findByText('自动 Favicon', { exact: true });
    expect(iconConfig.iconifyId).toBeNull();
  });

  it('切换来源重置分页，迟到的 Iconify 搜索结果不污染 Dashboard 列表', async () => {
    const previous = vi.mocked(fetch).getMockImplementation()!;
    let finish!: (value: Response) => void;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/icon-library') {
        if (url.searchParams.get('source') === 'iconify') return new Promise(resolve => { finish = resolve; });
        return Promise.resolve(Response.json({ items: [{ id: 'github-light', name: 'GitHub Light' }], total: 48, page: Number(url.searchParams.get('page')), pageSize: 24 }));
      }
      return previous(input, init);
    });
    authenticated = true; renderApp(`/bookmarks/${book.id}/edit`);
    await userEvent.click(await screen.findByRole('button', { name: '从图标库选择' }));
    await userEvent.click(await screen.findByRole('button', { name: '下一页' }));
    await screen.findByText('2 / 2');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '图标来源' }), 'iconify');
    expect(screen.getByText('输入关键词，搜索 Iconify 图标。')).toBeInTheDocument();
    expect(finish).toBeUndefined();
    await userEvent.type(screen.getByLabelText('搜索图标库'), 'github');
    await waitFor(() => expect(finish).toBeDefined());
    const sent = vi.mocked(fetch).mock.calls.find(call => String(call[0]).includes('source=iconify'))!;
    expect(new URL(String(sent[0]), 'http://localhost').searchParams.get('page')).toBe('1');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '图标来源' }), 'dashboard');
    finish(Response.json({ items: [{ id: 'mdi:github', name: 'github' }], total: 1, page: 1, pageSize: 24 }));
    await screen.findByRole('button', { name: '选择图标 github-light' });
    expect(screen.queryByRole('button', { name: '选择图标 mdi:github' })).not.toBeInTheDocument();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '应用图标' })).toBeDisabled();
  });

  it('上传先本地预览，明确应用时发送 FormData', async () => {
    const BrowserURL = URL;
    vi.stubGlobal('URL', class extends BrowserURL { static createObjectURL = vi.fn(() => 'blob:icon-preview'); static revokeObjectURL = vi.fn(); });
    authenticated = true; renderApp(`/bookmarks/${book.id}/edit`);
    const input = await screen.findByLabelText('上传书签图标');
    await waitFor(() => expect(input).toBeEnabled());
    await userEvent.upload(input, new File(['test-image'], 'icon.png', { type: 'image/png' }));
    expect(screen.getByAltText('待应用的上传图标')).toHaveAttribute('src', 'blob:icon-preview');
    expect(vi.mocked(fetch).mock.calls.some(call => String(call[0]).endsWith('/icon-upload'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: '应用上传图标' }));
    await screen.findByText('自定义上传', { exact: true });
    const sent = vi.mocked(fetch).mock.calls.find(call => String(call[0]).endsWith('/icon-upload'))!;
    expect(sent[1]?.body).toBeInstanceOf(FormData);
    expect(sent[1]?.headers).not.toHaveProperty('Content-Type');
  });

  it('全库范围明确且导航后保留任务结果', async () => {
    authenticated = true; renderApp('/bookmarks?keyword=test');
    await userEvent.click(await screen.findByRole('button', { name: '刷新全库图标' }));
    await screen.findByText('自动图标刷新已完成');
    const request = vi.mocked(fetch).mock.calls.find(call => String(call[0]) === '/api/v1/icon-refresh-jobs')!;
    expect(JSON.parse(request[1]!.body as string)).toEqual({ scope: 'all' });
    await userEvent.click(screen.getByRole('button', { name: '导航首页' }));
    expect(screen.getByText('自动图标刷新已完成')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看刷新结果' }));
    await screen.findByRole('dialog', { name: '图标刷新结果' });
    expect(await screen.findByText('已刷新', { exact: true })).toBeInTheDocument();
  });

  it('退出登录停止任务并忽略延迟返回的私密结果', async () => {
    authenticated = true; refreshJobState = 'running';
    const previous = vi.mocked(fetch).getMockImplementation()!;
    let finish!: (value: Response) => void;
    vi.mocked(fetch).mockImplementation((input, init) => String(input).includes('/icon-refresh-jobs/') ? new Promise(resolve => { finish = resolve; }) : previous(input, init));
    renderApp(); await userEvent.click(await screen.findByRole('button', { name: '刷新全库图标' }));
    await screen.findByText('正在刷新自动图标'); await waitFor(() => expect(finish).toBeDefined());
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    await userEvent.click(screen.getByRole('button', { name: '退出登录' }));
    finish(Response.json({ id: 'job-one', state: 'completed', results: [{ title: '不能泄漏的私密结果' }] }));
    await waitFor(() => expect(screen.queryByLabelText('图标刷新进度')).not.toBeInTheDocument());
    expect(screen.queryByText('不能泄漏的私密结果')).not.toBeInTheDocument();
  });
});

describe('统一设置中的显示与外观', () => {
  it('分别保存书签和分类字号、导航项，并在重新打开应用后恢复', async () => {
    const view = renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('书签字号'), { target: { value: '18' } });
    fireEvent.change(within(dialog).getByLabelText('分类字号'), { target: { value: '16' } });
    await userEvent.click(within(dialog).getByRole('checkbox', { name: '星标收藏' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(document.querySelector('.shell')).toHaveStyle({ '--bookmark-font-size': '18px', '--category-font-size': '16px' });
    expect(within(screen.getByRole('navigation', { name: '工作空间' })).queryByRole('button', { name: /星标收藏/ })).not.toBeInTheDocument();
    view.unmount(); renderApp();
    await screen.findByRole('link', { name: '测试书签' });
    expect(document.querySelector('.shell')).toHaveStyle({ '--bookmark-font-size': '18px', '--category-font-size': '16px' });
    expect(within(screen.getByRole('navigation', { name: '工作空间' })).queryByRole('button', { name: /星标收藏/ })).not.toBeInTheDocument();
  });

  it('支持隐藏整个工作空间，保留分类树与设置入口，再开启时保留导航选择', async () => {
    localStorage.setItem('linkora.guest.preferences', JSON.stringify({ workspaceItems: ['all'] }));
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    await userEvent.click(screen.getByRole('switch', { name: '显示工作空间' }));
    expect(screen.getByRole('checkbox', { name: '全部书签' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('navigation', { name: '工作空间' })).not.toBeInTheDocument();
    expect(document.querySelector('.side-scroll')).not.toHaveTextContent('工作空间');
    expect(screen.getByRole('navigation', { name: '多级分类树' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '设置' }));
    await userEvent.click(screen.getByRole('switch', { name: '显示工作空间' }));
    expect(screen.getByRole('checkbox', { name: '全部书签' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '导航首页' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(within(screen.getByRole('navigation', { name: '工作空间' })).getAllByRole('button')).toHaveLength(1);
  });

  it('没有勾选导航项时不留下空白工作空间，取消修改不改变现有设置', async () => {
    localStorage.setItem('linkora.guest.preferences', JSON.stringify({ workspaceItems: [] }));
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.queryByRole('navigation', { name: '工作空间' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('书签字号'), { target: { value: '20' } });
    await userEvent.click(screen.getByRole('button', { name: '撤销修改' }));
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(document.querySelector('.shell')).toHaveStyle({ '--bookmark-font-size': '12px' });
    await userEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByLabelText('书签字号')).toHaveValue('12');
  });

  it('登录用户从账号恢复显示偏好，保存失败时回滚且允许重试', async () => {
    authenticated = true;
    serverPreferences = { ...serverPreferences, bookmarkFontSize: 16, categoryFontSize: 15, showWorkspace: false };
    renderApp();
    await waitFor(() => expect(document.querySelector('.shell')).toHaveStyle({ '--bookmark-font-size': '16px' }));
    expect(screen.queryByRole('navigation', { name: '工作空间' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByLabelText('书签字号'), { target: { value: '20' } });
    failPreferences = true;
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).toBeEnabled());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(document.querySelector('.shell')).toHaveStyle({ '--bookmark-font-size': '16px' });
    failPreferences = false;
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(serverPreferences.bookmarkFontSize).toBe(20);
    expect(serverPreferences.categoryFontSize).toBe(15);
    expect(serverPreferences.showWorkspace).toBe(false);
  });
});

describe('书签视图的浏览器记忆', () => {
  it('首次访问默认卡片，切换列表后刷新仍使用列表', async () => {
    const app = renderApp();
    await screen.findByRole('link', { name: '测试书签' });
    expect(document.querySelector('.bookmark-tile')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '紧凑列表' }));
    expect(document.querySelector('.bookmark-row')).toBeInTheDocument();
    app.unmount(); renderApp();
    await waitFor(() => expect(document.querySelector('.bookmark-row')).toBeInTheDocument());
  });

  it('沿用旧版访客的列表选择', async () => {
    localStorage.setItem('linkora.guest.preferences', JSON.stringify({ defaultView: 'list' }));
    renderApp();
    await waitFor(() => expect(document.querySelector('.bookmark-row')).toBeInTheDocument());
  });

  it.each(['{', '{"defaultView":"unknown"}'])('无效的旧偏好使用默认卡片：%s', async value => {
    localStorage.setItem('linkora.guest.preferences', value);
    renderApp();
    await waitFor(() => expect(document.querySelector('.bookmark-tile')).toBeInTheDocument());
  });

  it('已登录时也默认卡片，并在账号偏好保存失败后记住本机选择', async () => {
    authenticated = true; failPreferences = true;
    const app = renderApp();
    await waitFor(() => expect(document.querySelector('.bookmark-tile')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: '紧凑列表' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/v1/preferences', expect.objectContaining({ method: 'PATCH' })));
    app.unmount(); renderApp();
    await waitFor(() => expect(document.querySelector('.bookmark-row')).toBeInTheDocument());
  });

  it('同一浏览器登录、退出后继续使用所选视图', async () => {
    renderApp();
    await screen.findByRole('button', { name: '紧凑列表' });
    await userEvent.click(screen.getByRole('button', { name: '紧凑列表' }));
    authenticated = true; window.dispatchEvent(new Event('focus'));
    await screen.findByRole('button', { name: '账号菜单' });
    await waitFor(() => expect(document.querySelector('.bookmark-row')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: '紧凑卡片' }));
    await userEvent.click(screen.getByRole('button', { name: '账号菜单' }));
    await userEvent.click(screen.getByRole('button', { name: '退出登录' }));
    await userEvent.click(screen.getByRole('button', { name: /^全部书签/ }));
    await waitFor(() => expect(document.querySelector('.bookmark-tile')).toBeInTheDocument());
  });

  it('浏览器禁止写入本地存储时仍然能切换视图', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('禁用存储', 'SecurityError'); });
    renderApp();
    await screen.findByRole('link', { name: '测试书签' });
    await userEvent.click(screen.getByRole('button', { name: '紧凑列表' }));
    expect(document.querySelector('.bookmark-row')).toBeInTheDocument();
  });
});

describe('书签地址2与统一切换', () => {
  beforeEach(() => {
    books = [{ ...book, title: '双地址书签', url2: 'https://alternate.test/path', isFavorite: true },
      { ...book, id: 'single-book', title: '单地址书签' }];
  });

  it('列表和卡片共用模式，单地址书签反复切换都使用原地址', async () => {
    renderApp();
    const mode = await screen.findByRole('combobox', { name: '访问地址' });
    expect(mode).toHaveValue('url');
    await screen.findByRole('link', { name: '双地址书签' });
    for (const view of ['紧凑列表', '紧凑卡片']) {
      await userEvent.click(screen.getByRole('button', { name: view }));
      for (const value of ['url2', 'url', 'url2']) {
        await userEvent.selectOptions(mode, value);
        const double = screen.getByRole('link', { name: '双地址书签' });
        expect(double).toHaveAttribute('href', value === 'url2' ? 'https://alternate.test/path' : book.url);
        expect(double.closest('.bookmark-row, .bookmark-tile')).toHaveTextContent(value === 'url2' ? 'alternate.test' : 'example.test');
        expect(screen.getByRole('link', { name: '单地址书签' })).toHaveAttribute('href', book.url);
      }
    }
    await userEvent.click(screen.getByRole('link', { name: '双地址书签' }));
    expect(vi.mocked(fetch).mock.calls.some(call => call[1]?.method !== 'GET')).toBe(false);
  });

  it('切换不改变当前页、筛选、排序、多选或触发写请求', async () => {
    authenticated = true;
    renderApp('/bookmarks?keyword=保留关键词&sort=title&page=2&pageSize=1');
    await userEvent.click(await screen.findByRole('button', { name: '多选' }));
    const selection = await screen.findByRole('checkbox', { name: '选择 单地址书签' });
    await userEvent.click(selection);
    const requests = vi.mocked(fetch).mock.calls.length;
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '访问地址' }), 'url2');
    expect(selection).toBeChecked();
    expect(screen.getByLabelText('搜索书签')).toHaveValue('保留关键词');
    expect(screen.getByLabelText('排序')).toHaveValue('title');
    expect(screen.getByText(/第 2 \/ 2 页/)).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.slice(requests).some(call => call[1]?.method !== 'GET')).toBe(false);
    expect(localStorage.getItem('linkora.bookmark.addressMode')).toBe('url2');
  });

  it('导航和刷新记住模式，首页链接及域名跟随选择', async () => {
    const app = renderApp();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: '访问地址' }), 'url2');
    await userEvent.click(screen.getByRole('button', { name: '导航首页' }));
    const homeLinks = await screen.findAllByRole('link', { name: /双地址书签/ });
    expect(homeLinks).toHaveLength(1);
    for (const link of homeLinks) {
      expect(link).toHaveAttribute('href', 'https://alternate.test/path');
      expect(link).toHaveTextContent('alternate.test');
    }
    app.unmount(); renderApp();
    expect(await screen.findByRole('combobox', { name: '访问地址' })).toHaveValue('url2');
    expect(await screen.findByRole('link', { name: '双地址书签' })).toHaveAttribute('href', 'https://alternate.test/path');
  });

  it('登录和退出后保留设备的地址选择', async () => {
    renderApp();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: '访问地址' }), 'url2');
    authenticated = true; window.dispatchEvent(new Event('focus'));
    await userEvent.click(await screen.findByRole('button', { name: '账号菜单' }));
    await userEvent.click(screen.getByRole('button', { name: '退出登录' }));
    await userEvent.click(screen.getByRole('button', { name: /^全部书签/ }));
    expect(await screen.findByRole('combobox', { name: '访问地址' })).toHaveValue('url2');
  });

  it('非法的本地模式使用原地址', async () => {
    localStorage.setItem('linkora.bookmark.addressMode', 'unknown'); renderApp();
    expect(await screen.findByRole('combobox', { name: '访问地址' })).toHaveValue('url');
    expect(await screen.findByRole('link', { name: '双地址书签' })).toHaveAttribute('href', book.url);
  });

  it('浏览器禁止读写本地存储时仍可切换', async () => {
    for (const method of ['getItem', 'setItem'] as const) vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new DOMException('禁用存储', 'SecurityError'); });
    renderApp();
    await screen.findByRole('link', { name: '双地址书签' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '访问地址' }), 'url2');
    expect(screen.getByRole('link', { name: '双地址书签' })).toHaveAttribute('href', 'https://alternate.test/path');
  });

  it.each(['', 'https://new-alternate.test/path'])('新增书签的地址2可选并保存：%s', async url2 => {
    authenticated = true; renderApp('/bookmarks/new');
    await userEvent.type(await screen.findByLabelText('书签名称', { exact: false }), '新建书签');
    await userEvent.type(screen.getByLabelText('网站地址', { exact: false }), 'https://new-primary.test/');
    const input = screen.getByLabelText('地址2（可选）');
    expect(input).not.toBeRequired();
    if (url2) await userEvent.type(input, url2);
    await userEvent.click(screen.getByRole('button', { name: '保存书签' }));
    await screen.findByRole('heading', { name: '全部书签' });
    const request = vi.mocked(fetch).mock.calls.find(call => call[0] === '/api/v1/bookmarks' && call[1]?.method === 'POST')!;
    expect(JSON.parse(request[1]!.body as string)).toMatchObject({ url: 'https://new-primary.test/', url2: url2 || null });
    expect(books.find(item => item.id === 'created-book')!.url2).toBe(url2 || null);
  });

  it('编辑页使用已保存的地址2，清空保存后自动回退', async () => {
    authenticated = true; localStorage.setItem('linkora.bookmark.addressMode', 'url2');
    renderApp(`/bookmarks/${book.id}/edit`);
    const input = await screen.findByLabelText('地址2（可选）');
    expect(input).toHaveValue('https://alternate.test/path');
    expect(screen.getByRole('link', { name: '访问网站' })).toHaveAttribute('href', 'https://alternate.test/path');
    await userEvent.clear(input);
    expect(screen.getByRole('link', { name: '访问网站' })).toHaveAttribute('href', 'https://alternate.test/path');
    await userEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await screen.findByRole('heading', { name: '全部书签' });
    expect(books[0].url2).toBeNull();
    expect(localStorage.getItem('linkora.bookmark.addressMode')).toBe('url2');
    expect(await screen.findByRole('link', { name: '双地址书签' })).toHaveAttribute('href', book.url);
  });

  it('保存失败保留两个地址的输入并展示错误', async () => {
    authenticated = true;
    const previous = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => init?.method === 'PATCH' && String(input).endsWith(`/bookmarks/${book.id}`)
      ? Promise.resolve(Response.json({ message: '暂时无法保存' }, { status: 503 })) : previous(input, init));
    const success = vi.spyOn(toast, 'success');
    renderApp(`/bookmarks/${book.id}/edit`);
    const input = await screen.findByLabelText('地址2（可选）');
    await userEvent.clear(input); await userEvent.type(input, 'https://unsaved.test/');
    await userEvent.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法保存');
    expect(input).toHaveValue('https://unsaved.test/');
    expect(screen.getByLabelText('网站地址', { exact: false })).toHaveValue(book.url);
    expect(success).not.toHaveBeenCalled();
  });

  it('所有者打开地址2按原书签记录，记录失败不移除链接', async () => {
    authenticated = true; localStorage.setItem('linkora.bookmark.addressMode', 'url2');
    const previous = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => String(input).endsWith('/visits')
      ? Promise.resolve(Response.json({ message: '记录失败' }, { status: 503 })) : previous(input, init));
    renderApp();
    const link = await screen.findByRole('link', { name: '双地址书签' });
    await userEvent.click(link);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`/api/v1/bookmarks/${book.id}/visits`, expect.objectContaining({ method: 'POST' })));
    expect(link).toHaveAttribute('href', 'https://alternate.test/path');
    expect(link).toHaveAttribute('target', '_blank'); expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

describe('分类打开全部书签', () => {
  beforeEach(() => {
    categories = [{ id: 'category-1', name: '测试分类', parentId: null, isPrivate: false, effectivePrivate: false,
      inheritedPrivate: false, sortOrder: 0, path: '测试分类', count: 101, manualOrder: false, children: [] }];
    books = Array.from({ length: 101 }, (_, i) => ({ ...book, id: `book-${i}`, title: `书签 ${i}`, url: `https://example.test/${i}`, url2: i % 2 === 0 ? `https://alternate.test/${i}` : null, categoryId: 'category-1' }));
  });

  it.each(['url', 'url2'])('跨分页读取完整分类并使用当前地址模式：%s', async mode => {
    localStorage.setItem('linkora.bookmark.addressMode', mode);
    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ opener: window, location: { replace: vi.fn() } }) as unknown as Window);
    renderApp('/bookmarks?categoryId=category-1&keyword=其他&favorite=true&page=2&pageSize=20');
    const button = await screen.findByRole('button', { name: '打开全部书签' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(open).toHaveBeenCalledTimes(101);
    const calls = vi.mocked(fetch).mock.calls.map(([path]) => new URL(path as string, 'http://localhost').searchParams);
    const fullCategory = calls.filter(params => params.get('includeDescendants') === 'true');
    expect(fullCategory).toHaveLength(2);
    expect(fullCategory.map(params => params.get('page'))).toEqual(['1', '2']);
    for (const params of fullCategory) {
      expect(params.get('categoryId')).toBe('category-1');
      expect(params.has('keyword') || params.has('favorite')).toBe(false);
    }
    expect(open.mock.results[0].value.location.replace).toHaveBeenCalledWith(mode === 'url2' ? 'https://alternate.test/0' : 'https://example.test/0');
    expect(open.mock.results[1].value.location.replace).toHaveBeenCalledWith('https://example.test/1');
    expect(open.mock.results[100].value.location.replace).toHaveBeenCalledWith(mode === 'url2' ? 'https://alternate.test/100' : 'https://example.test/100');
    expect(open.mock.results[100].value.opener).toBeNull();
    open.mockRestore();
  });

  it('空分类不打开空白标签页', async () => {
    books = [];
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderApp('/bookmarks?categoryId=category-1');
    await waitFor(() => expect(screen.getByRole('button', { name: '打开全部书签' })).toBeDisabled());
    await screen.findByText('共 0 条 · 包含子分类');
    expect(open).not.toHaveBeenCalled();
  });

  it('弹窗被拦截时停止打开并提示允许本站弹窗', async () => {
    const error = vi.spyOn(toast, 'error');
    const tab = { opener: window, location: { replace: vi.fn() } } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValueOnce(tab).mockReturnValue(null);
    renderApp('/bookmarks?categoryId=category-1');
    const button = await screen.findByRole('button', { name: '打开全部书签' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(open).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('已打开 1/101'));
  });
});

describe('删除书签', () => {
  const second: Bookmark = { ...book, id: 'book-2', title: '另一书签', url: 'https://example.test/two' };
  const listRequests = () => vi.mocked(fetch).mock.calls.map(([input]) => new URL(input as string, 'http://localhost'))
    .filter(url => url.pathname === '/api/v1/bookmarks');
  const deleteRequests = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => init?.method === 'DELETE' && String(input).startsWith('/api/v1/bookmarks/'));
  const expectFilteredList = async () => {
    await screen.findByRole('heading', { name: '全部书签' });
    expect(screen.getByRole('textbox', { name: '搜索书签' })).toHaveValue('测试');
    expect(screen.getByRole('combobox', { name: '排序' })).toHaveValue('title');
    expect(listRequests().at(-1)!.searchParams.get('keyword')).toBe('测试');
    expect(listRequests().at(-1)!.searchParams.get('sort')).toBe('title');
  };

  beforeEach(() => {
    authenticated = true; books = [book, second];
    const previous = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = String(input), id = path.split('/').pop();
      if (init?.method === 'DELETE' && path.startsWith('/api/v1/bookmarks/')) { books = books.filter(item => item.id !== id); return Promise.resolve(Response.json({})); }
      if (init?.method === 'GET' && /^\/api\/v1\/bookmarks\/[^/]+$/.test(path) && !books.some(item => item.id === id)) return Promise.resolve(Response.json({ message: '书签不存在' }, { status: 404 }));
      return previous(input, init);
    });
  });

  it.each(['紧凑列表', '紧凑卡片'])('%s 行内删除后原地移除并保留筛选，取消确认不发送请求', async view => {
    const success = vi.spyOn(toast, 'success');
    renderApp('/bookmarks?keyword=测试&sort=title&pageSize=20');
    await userEvent.click(await screen.findByRole('button', { name: view }));
    await userEvent.click(await screen.findByRole('button', { name: '删除 测试书签' }));
    await userEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认永久删除' })).not.toBeInTheDocument());
    expect(deleteRequests()).toHaveLength(0);
    expect(screen.getByRole('link', { name: '测试书签' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '删除 测试书签' }));
    await userEvent.click(await screen.findByRole('button', { name: '确认永久删除' }));
    expect(deleteRequests()).toEqual([['/api/v1/bookmarks/book-1', expect.objectContaining({ method: 'DELETE' })]]);
    await waitFor(() => expect(screen.queryByRole('button', { name: '删除 测试书签' })).not.toBeInTheDocument());
    expect(screen.queryByRole('link', { name: '测试书签' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '另一书签' })).toBeInTheDocument();
    expect(success).toHaveBeenCalledWith('书签已删除');
    await expectFilteredList();
  });

  it.each(['删除', '取消', '返回书签库'])('编辑页%s后回到来源筛选页', async action => {
    renderApp('/bookmarks?keyword=测试&sort=title');
    await userEvent.click(await screen.findByRole('link', { name: '编辑 测试书签' }));
    await screen.findByRole('button', { name: '保存修改' });
    if (action === '删除') {
      await userEvent.click(screen.getByRole('button', { name: '删除' }));
      await userEvent.click(await screen.findByRole('button', { name: '确认永久删除' }));
    } else await userEvent.click(screen.getByRole('button', { name: action }));
    await expectFilteredList();
    expect(deleteRequests()).toHaveLength(action === '删除' ? 1 : 0);
    expect(books.map(item => item.id)).toEqual(action === '删除' ? ['book-2'] : ['book-1', 'book-2']);
  });

  it('编辑页保存后回到书签列表', async () => {
    renderApp('/bookmarks?keyword=测试&sort=title');
    await userEvent.click(await screen.findByRole('link', { name: '编辑 测试书签' }));
    await userEvent.click(await screen.findByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input, init]) => init?.method === 'PATCH' && String(input) === `/api/v1/bookmarks/${book.id}`)).toBe(true));
    await screen.findByRole('heading', { name: '全部书签' });
  });

  it('删掉末页最后一条后回到上一页', async () => {
    books = Array.from({ length: 21 }, (_, i) => ({ ...book, id: `book-${i}`, title: `书签 ${i}`, url: `https://example.test/${i}` }));
    renderApp('/bookmarks?pageSize=20&page=2');
    await userEvent.click(await screen.findByRole('button', { name: '删除 书签 20' }));
    await userEvent.click(await screen.findByRole('button', { name: '确认永久删除' }));
    await screen.findByText('共 20 条 · 第 1 / 1 页');
    expect(listRequests().at(-1)!.searchParams.get('page')).toBe('1');
  });
});


describe('设置导航与操作保护', () => {
  it('访客可调整外观，备份区提示登录且不读取私有连接', async () => {
    renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    expect(screen.getByRole('button', { name: '登录 Linkora' })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/backups/webdav'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: /显示与外观/ }));
    expect(screen.getByLabelText('书签字号')).toBeVisible();
  });

  it('设置分区切换保留外观草稿，离开时可以继续编辑或放弃', async () => {
    authenticated = true; renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    fireEvent.change(await screen.findByLabelText('书签字号'), { target: { value: '19' } });
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    await screen.findByRole('tab', { name: '连接设置' });
    await userEvent.click(screen.getByRole('button', { name: /显示与外观/ }));
    expect(screen.getByLabelText('书签字号')).toHaveValue('19');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('alertdialog', { name: '离开前确认' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByLabelText('书签字号')).toHaveValue('19');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(serverPreferences.bookmarkFontSize).toBe(defaults.bookmarkFontSize);
  });

  it('主题和恢复默认值都在保存后应用，保存后保留设置窗口', async () => {
    renderApp(); await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    await userEvent.click(screen.getByRole('radio', { name: '深色' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    await userEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('显示与外观已保存');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByRole('button', { name: '保存设置' })).toBeDisabled();
  });

  it('连接草稿切换后保留，关闭设置也会提醒，账号弹窗不再提供备份入口', async () => {
    authenticated = true; renderApp();
    await userEvent.click(await screen.findByRole('button', { name: '账号菜单' }));
    expect(screen.queryByRole('button', { name: 'WebDAV 备份与恢复' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    await userEvent.click(screen.getByRole('button', { name: '设置' }));
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    await userEvent.click(await screen.findByRole('tab', { name: '连接设置' }));
    await userEvent.clear(screen.getByLabelText('WebDAV 账号'));
    await userEvent.type(screen.getByLabelText('WebDAV 账号'), 'draft-owner');
    await userEvent.click(screen.getByRole('tab', { name: '创建备份' }));
    await userEvent.click(screen.getByRole('button', { name: /显示与外观/ }));
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    await userEvent.click(screen.getByRole('tab', { name: '连接设置' }));
    expect(screen.getByLabelText('WebDAV 账号')).toHaveValue('draft-owner');
    await userEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('还有未保存的修改');
    await userEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('外观读取失败时仍可打开备份分区', async () => {
    authenticated = true;
    const original = fetch;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => input.includes('/preferences') ? Promise.resolve(Response.json({ message: '读取失败' }, { status: 503 })) : original(input, init)));
    renderApp(); await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    await screen.findByRole('button', { name: '重新加载' });
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    expect(await screen.findByRole('button', { name: '立即备份' })).toBeEnabled();
  });

  it('备份执行期间锁定分区和关闭，完成后恢复操作', async () => {
    authenticated = true;
    const original = fetch;
    let complete!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => input.endsWith('/backups') && init?.method === 'POST' ? new Promise<Response>(resolve => { complete = resolve; }) : original(input, init)));
    renderApp(); await userEvent.click(await screen.findByRole('button', { name: '设置' }));
    await userEvent.click(screen.getByRole('button', { name: /备份与恢复/ }));
    await userEvent.click(await screen.findByRole('button', { name: '立即备份' }));
    expect(screen.getByRole('button', { name: '关闭弹窗' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /显示与外观/ })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    complete(Response.json({ createdAt: new Date().toISOString(), includesUploads: false }));
    await screen.findByText('备份完成');
    await waitFor(() => expect(screen.getByRole('button', { name: '关闭弹窗' })).toBeEnabled());
  });
});

describe('导航首页与 WebDAV 同步状态', () => {
  const quickTitles = () => [...document.querySelectorAll('.quick-grid .quick-item strong')].map(node => node.textContent?.trim());
  beforeEach(() => {
    authenticated = true;
    books = [
      { ...book, id: 'a', title: '甲站', isFavorite: true },
      { ...book, id: 'b', title: '乙站', isFavorite: true },
      { ...book, id: 'c', title: '丙站', isFavorite: true },
    ];
  });

  it('只保留常用书签，收藏概览收成一行，并显示 WebDAV 同步状态', async () => {
    renderApp('/home');
    expect(await screen.findByRole('heading', { name: '常用书签' })).toBeInTheDocument();
    expect(screen.queryByText('最近收藏')).not.toBeInTheDocument();
    expect(screen.queryByText(/数字空间/)).not.toBeInTheDocument();
    const stats = screen.getByRole('region', { name: '收藏概览' });
    expect(stats.querySelectorAll('strong')).toHaveLength(4);
    expect(stats).toHaveTextContent('全部书签');
    const sync = await screen.findByRole('button', { name: /已备份 · WebDAV/ });
    // 两行版本都精确到分钟：远程是网盘上那份备份里的数据，当前是本地数据，相同才算已备份。
    const remote = /远程版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    const current = /当前版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    expect(remote && current).toBeTruthy();
    expect(remote![1]).toBe(current![1]);
    expect(sync.className).toContain('sync-ok');
    expect(sync).not.toHaveTextContent('可从备份恢复');
    await userEvent.click(sync);
    expect(await screen.findByRole('button', { name: '立即备份' })).toBeEnabled();
  });

  it('备份之后数据又改过时提示待备份，并同时给出两个版本', async () => {
    authenticated = true; syncChangedAt = new Date(Date.now() - 60_000).toISOString();
    renderApp('/home');
    const sync = await screen.findByRole('button', { name: /待备份 · WebDAV/ });
    const remote = /远程版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    const current = /当前版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    expect(remote && current).toBeTruthy();
    // 当前版本比远程版本新，才说明备份之后又改过。
    expect(current![1] > remote![1]).toBe(true);
    expect(sync.className).toContain('sync-pending');
  });

  it('远端比本地新时提示远程更新，并给出下一步', async () => {
    authenticated = true; syncRemoteAt = new Date(Date.now() - 60_000).toISOString();
    renderApp('/home');
    const sync = await screen.findByRole('button', { name: /远程更新 · WebDAV/ });
    const remote = /远程版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    const current = /当前版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    expect(remote && current).toBeTruthy();
    // 远程版本比当前版本新：本地落后于网盘，可以从备份恢复。
    expect(remote![1] > current![1]).toBe(true);
    expect(sync.className).toContain('sync-ahead');
    expect(sync).toHaveTextContent('可从备份恢复');
  });

  it('旧版本清单没有记录数据版本时如实显示未知，并提示重新备份', async () => {
    authenticated = true; syncLegacy = true;
    renderApp('/home');
    const sync = await screen.findByRole('button', { name: /已备份 · WebDAV/ });
    // 不能拿备份文件时间冒充远程版本：那样会和「当前版本」摆成两个不同的尺子。
    expect(sync).toHaveTextContent('远程版本 未知');
    expect(sync).not.toHaveTextContent(/远程版本 \d{4}/);
    expect(sync).toHaveTextContent(/当前版本 \d{4}\.\d{2}\.\d{2} \d{2}:\d{2}/);
    expect(sync).toHaveTextContent('重新备份可显示远程版本');
  });

  it('同一分钟内的改动也判成待备份：比较精确到秒，页面只显示到分钟', async () => {
    authenticated = true;
    // 备份里的数据改动于 11:20:05，本地 11:20:55 又改过：两行都显示 11:20，但状态必须说清谁更新。
    const snapshot = new Date(); snapshot.setSeconds(5, 0);
    syncRemoteAt = snapshot.toISOString();
    syncChangedAt = new Date(snapshot.getTime() + 50_000).toISOString();
    renderApp('/home');
    const sync = await screen.findByRole('button', { name: /待备份 · WebDAV/ });
    const remote = /远程版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    const current = /当前版本 (\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})/.exec(sync.textContent || '');
    expect(remote![1]).toBe(current![1]);
    expect(sync.className).toContain('sync-pending');
  });

  it('常用书签支持手动排序，顺序写入账号偏好', async () => {
    const app = renderApp('/home');
    await screen.findByRole('heading', { name: '常用书签' });
    expect(quickTitles()).toEqual(['甲站', '乙站', '丙站']);
    await userEvent.click(screen.getByRole('button', { name: '排序' }));
    screen.getByRole('button', { name: '拖动 甲站' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(quickTitles()).toEqual(['乙站', '甲站', '丙站']);
    await waitFor(() => expect(serverPreferences.quickOrder).toEqual(['b', 'a', 'c']));
    const patch = vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).endsWith('/preferences') && init?.method === 'PATCH').at(-1);
    expect(JSON.parse(patch![1]!.body as string)).toEqual({ quickOrder: ['b', 'a', 'c'] });
    app.unmount(); renderApp('/home');
    await screen.findByRole('heading', { name: '常用书签' });
    await waitFor(() => expect(quickTitles()).toEqual(['乙站', '甲站', '丙站']));
    await userEvent.click(screen.getByRole('button', { name: '排序' }));
    await userEvent.click(screen.getByRole('button', { name: '恢复默认顺序' }));
    await waitFor(() => expect(serverPreferences.quickOrder).toEqual([]));
    expect(quickTitles()).toEqual(['甲站', '乙站', '丙站']);
  });

  it('连续移动按顺序保存，最终顺序以最后一次为准', async () => {
    renderApp('/home');
    await screen.findByRole('heading', { name: '常用书签' });
    await userEvent.click(screen.getByRole('button', { name: '排序' }));
    screen.getByRole('button', { name: '拖动 甲站' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(quickTitles()).toEqual(['乙站', '甲站', '丙站']);
    screen.getByRole('button', { name: '拖动 甲站' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(quickTitles()).toEqual(['乙站', '丙站', '甲站']);
    await waitFor(() => expect(serverPreferences.quickOrder).toEqual(['b', 'c', 'a']));
  });

  it('排序保存失败时恢复原顺序', async () => {
    renderApp('/home');
    await screen.findByRole('heading', { name: '常用书签' });
    await userEvent.click(screen.getByRole('button', { name: '排序' }));
    failPreferences = true;
    screen.getByRole('button', { name: '拖动 甲站' }).focus();
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(quickTitles()).toEqual(['甲站', '乙站', '丙站']));
    expect(serverPreferences.quickOrder).toEqual([]);
  });

  it('访客首页只显示三项统计，没有排序入口', async () => {
    authenticated = false;
    renderApp('/home');
    await screen.findByRole('heading', { name: '常用书签' });
    const stats = screen.getByRole('region', { name: '收藏概览' });
    expect(stats.querySelectorAll('strong')).toHaveLength(3);
    expect(stats).not.toHaveTextContent('私密书签');
    expect(screen.queryByRole('button', { name: '排序' })).not.toBeInTheDocument();
  });

  it('未连接与读取失败时同步卡给出对应状态', async () => {
    authenticated = true; syncState = 'off';
    const view = renderApp('/home');
    expect(await screen.findByRole('button', { name: /未连接 · WebDAV/ })).toBeInTheDocument();
    view.unmount();
    syncState = 'error';
    renderApp('/home');
    expect(await screen.findByRole('button', { name: /备份异常 · WebDAV/ }, { timeout: 4000 })).toBeInTheDocument();
  });
});
