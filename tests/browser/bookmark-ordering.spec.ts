import { expect, test } from '@playwright/test';
import { loginPage, ownerApi } from './helpers';

test('分类手动排序可拖动或点击移动，刷新后仍按保存顺序显示', async ({ page, request, isMobile }) => {
  const api = await ownerApi(request);
  const { defaultView } = await (await api('GET', '/preferences')).json();
  const category = await api('POST', '/categories', { name: '手动排序验证-' + Date.now() });
  expect(category.ok()).toBeTruthy();
  const { id: categoryId } = await category.json();
  const bookmarkIds: string[] = [];
  try {
    for (const title of ['排序甲', '排序乙', '排序丙']) {
      const response = await api('POST', '/bookmarks', { title, categoryId, url: 'https://example.test/' });
      expect(response.ok()).toBeTruthy();
      bookmarkIds.push((await response.json()).id);
    }
    await page.goto('/bookmarks?categoryId=' + categoryId);
    await loginPage(page);
    const sort = page.getByRole('combobox', { name: '排序' });
    const edit = page.getByRole('button', { name: '调整顺序', exact: true });
    const done = page.getByRole('button', { name: '完成调整', exact: true });
    const expectBesideSort = async (button: typeof edit) => {
      await expect(button).toBeVisible();
      const sortBox = (await sort.boundingBox())!;
      const buttonBox = (await button.boundingBox())!;
      expect(buttonBox.x - (sortBox.x + sortBox.width)).toBeGreaterThanOrEqual(0);
      expect(buttonBox.x - (sortBox.x + sortBox.width)).toBeLessThanOrEqual(12);
      expect(Math.abs((buttonBox.y + buttonBox.height / 2) - (sortBox.y + sortBox.height / 2))).toBeLessThan(2);
    };
    await expect(edit).toHaveCount(0);
    await sort.selectOption('custom');
    await page.getByRole('button', { name: '紧凑卡片' }).click();
    await expectBesideSort(edit);
    await expect(page.getByRole('button', { name: '拖动 排序乙' })).toHaveCount(0);
    await edit.click();
    await expectBesideSort(done);
    const rows = page.locator('[data-order-id]');
    await expect(rows).toHaveCount(3);
    if (isMobile) {
      await page.getByRole('button', { name: '上移 排序乙' }).tap();
    } else {
      const handle = page.getByRole('button', { name: '拖动 排序乙' });
      const first = rows.first();
      await handle.scrollIntoViewIfNeeded();
      await first.scrollIntoViewIfNeeded();
      const grip = (await handle.boundingBox())!;
      const target = (await first.boundingBox())!;
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(target.x + target.width * 3 / 4, target.y + target.height / 4, { steps: 8 });
      await expect(first).toHaveAttribute('data-drop', 'after');
      await expect(first).toHaveAttribute('data-drop-axis', 'inline');
      expect(await first.evaluate(el => getComputedStyle(el, '::before').right)).toBe('0px');
      await page.mouse.move(target.x + target.width / 4, target.y + target.height * 3 / 4, { steps: 8 });
      await expect(first).toHaveAttribute('data-drop', 'before');
      expect(await first.evaluate(el => getComputedStyle(el, '::before').left)).toBe('0px');
      await page.mouse.up();
    }
    await expect(rows.first()).toHaveAttribute('data-order-id', bookmarkIds[1]);
    await done.click();
    await expect(page.locator('.order-controls')).toHaveCount(0);
    if (isMobile) await page.getByRole('button', { name: '打开分类导航' }).click();
    await page.locator('.brand').click();
    if (isMobile) await page.getByRole('button', { name: '打开分类导航' }).click();
    await page.locator(`[data-category-id="${categoryId}"] .tree-main`).click();
    await expect(sort).toHaveValue('custom');
    await expect(page.locator('.bookmark-tile').first()).toContainText('排序乙');
    await expect(page.locator('.order-controls')).toHaveCount(0);
    await page.reload();
    await expect(sort).toHaveValue('custom');
    await expect(page.locator('.bookmark-tile').first()).toContainText('排序乙');
    await expect(page.locator('.order-controls')).toHaveCount(0);
    await edit.click();
    await expect(rows.nth(1)).toHaveAttribute('data-order-id', bookmarkIds[0]);
    await page.getByRole('button', { name: '紧凑列表' }).click();
    await expect(page.locator('.bookmark-row[data-order-id]')).toHaveCount(3);
    const down = page.getByRole('button', { name: '下移 排序乙' });
    await down.focus();
    await down.press('Enter');
    await expect(rows.first()).toHaveAttribute('data-order-id', bookmarkIds[0]);
    await sort.selectOption('oldest');
    await expect(edit).toHaveCount(0);
    await expect(done).toHaveCount(0);
  } finally {
    for (const id of bookmarkIds) await api('DELETE', '/bookmarks/' + id);
    await api('DELETE', '/categories/' + categoryId);
    await api('PATCH', '/preferences', { defaultView });
  }
});


test('父分类可混排书签，子分类在自己的页面独立排序', async ({ page, request }) => {
  const api = await ownerApi(request);
  const categoryIds: string[] = [];
  const bookmarkIds: string[] = [];
  const createCategory = async (name: string, parentId?: string) => {
    const response = await api('POST', '/categories', { name, parentId });
    expect(response.ok()).toBeTruthy();
    const { id } = await response.json();
    categoryIds.unshift(id);
    return id as string;
  };
  const createBookmark = async (title: string, categoryId: string) => {
    const response = await api('POST', '/bookmarks', { title, categoryId, url: 'https://example.test/' });
    expect(response.ok()).toBeTruthy();
    bookmarkIds.push((await response.json()).id);
  };
  try {
    const parentId = await createCategory('页面排序验证-' + Date.now());
    const childId = await createCategory('子页面', parentId);
    const grandchild = await createCategory('下一级', childId);
    await createBookmark('父级书签', parentId);
    await createBookmark('子级书签甲', childId);
    await createBookmark('子级书签乙', childId);
    await createBookmark('下级书签', grandchild);

    const parentUrl = '/bookmarks?categoryId=' + parentId + '&sort=custom';
    const childUrl = '/bookmarks?categoryId=' + childId + '&sort=custom';
    await page.goto(parentUrl);
    await loginPage(page);
    const rows = page.locator('.bookmark-tile .bookmark-surface-link, .bookmark-row .bookmark-surface-link');
    const edit = page.getByRole('button', { name: '调整顺序', exact: true });
    const done = page.getByRole('button', { name: '完成调整', exact: true });
    await expect(rows).toHaveText(['父级书签', '子级书签甲', '子级书签乙', '下级书签']);
    await edit.click();
    await page.getByRole('button', { name: '上移 子级书签甲' }).click();
    const parentOrder = ['子级书签甲', '父级书签', '子级书签乙', '下级书签'];
    await expect(rows).toHaveText(parentOrder);
    await done.click();
    await page.reload();
    await expect(rows).toHaveText(parentOrder);

    await page.goto(childUrl);
    await expect(rows).toHaveText(['子级书签甲', '子级书签乙']);
    await edit.click();
    await page.getByRole('button', { name: '上移 子级书签乙' }).click();
    await expect(rows).toHaveText(['子级书签乙', '子级书签甲']);
    await done.click();
    await page.reload();
    await expect(rows).toHaveText(['子级书签乙', '子级书签甲']);
    await page.goto(parentUrl);
    await expect(rows).toHaveText(parentOrder);
  } finally {
    for (const id of bookmarkIds) await api('DELETE', '/bookmarks/' + id);
    for (const id of categoryIds) await api('DELETE', '/categories/' + id);
  }
});
