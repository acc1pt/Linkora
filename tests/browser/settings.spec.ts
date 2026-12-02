import { expect, test, type Page } from '@playwright/test';
import { defaults } from '../../apps/web/src/types';

async function mockSettings(page: Page, authenticated = false) {
  const preferences = { ...defaults };
  await page.route('**/api/v1/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v1', '');
    if (path === '/preferences' && request.method() === 'PATCH') Object.assign(preferences, request.postDataJSON());
    const data = path === '/setup/status' ? { required: false, restoring: false }
      : path === '/auth/me' ? authenticated ? { authenticated: true, owner: { id: 'owner-settings', email: 'owner@example.test' } } : { authenticated: false }
      : path === '/preferences' ? preferences
      : path === '/home' ? { frequent: [], recent: [], counts: { bookmarks: 0, categories: 0, favorites: 0 } }
      : path === '/backups/webdav' ? { configured: true, directoryUrl: 'https://dav.example.test/dav/test-backups', username: 'owner@example.test' }
      : path === '/bookmarks' ? { items: [], total: 0, page: 1, pageSize: 50 } : [];
    return route.fulfill({ json: data });
  });
}

async function expectFits(page: Page) {
  expect(await page.getByRole('dialog', { name: '设置', exact: true }).evaluate(element => {
    const box = element.getBoundingClientRect();
    const content = element.querySelector('.settings-content')!;
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && content.scrollWidth <= content.clientWidth;
  })).toBe(true);
}

test('设置外观、主题与未保存提醒在桌面和手机上可用', async ({ page }) => {
  await mockSettings(page); await page.goto('/home');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(dialog.getByRole('heading', { name: '显示与外观' })).toBeVisible();
  await expectFits(page);
  await page.screenshot({ path: test.info().outputPath('settings-appearance-light.png') });
  await dialog.getByRole('radio', { name: '深色' }).check();
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect(dialog.locator('.settings-save-state')).toHaveText('显示与外观已保存');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: test.info().outputPath('settings-appearance-dark.png') });
  await dialog.getByLabel('书签字号').focus(); await page.keyboard.press('End');
  await dialog.getByRole('button', { name: /备份与恢复/ }).click();
  await expect(dialog.getByRole('button', { name: '登录 Linkora' })).toBeVisible();
  await dialog.getByRole('button', { name: /显示与外观/ }).click();
  await expect(dialog.getByLabel('书签字号')).toHaveValue('20');
  await dialog.getByRole('button', { name: '关闭弹窗' }).click();
  await expect(dialog.getByRole('alertdialog')).toBeVisible();
  await dialog.getByRole('button', { name: '继续编辑' }).click();
  await expect(dialog.getByLabel('书签字号')).toHaveValue('20');
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: '放弃修改并离开' }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: '设置', exact: true })).toBeFocused();
});

test('备份与连接集中在设置中，切换保留连接草稿且布局不溢出', async ({ page }) => {
  await mockSettings(page, true); await page.goto('/home');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  await dialog.getByRole('button', { name: /备份与恢复/ }).click();
  await expect(dialog.getByRole('button', { name: '立即备份' })).toBeEnabled();
  await expectFits(page);
  await page.screenshot({ path: test.info().outputPath('settings-backup.png') });
  await dialog.getByRole('tab', { name: '连接设置' }).click();
  await expect(dialog.getByLabel('重新输入 Linkora 密码')).toBeVisible();
  await dialog.getByLabel('WebDAV 账号').fill('draft@example.test');
  await page.screenshot({ path: test.info().outputPath('settings-connection.png') });
  await expectFits(page);
  await dialog.getByRole('button', { name: /显示与外观/ }).click();
  await dialog.getByRole('button', { name: /备份与恢复/ }).click();
  await expect(dialog.getByLabel('WebDAV 账号')).toHaveValue('draft@example.test');
  await dialog.getByRole('tab', { name: '本地恢复点' }).click();
  await expect(dialog.getByRole('button', { name: '读取本地恢复点' })).toBeEnabled();
  await dialog.getByRole('tab', { name: '创建备份' }).focus(); await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: '从 WebDAV 恢复' })).toBeFocused();
});
