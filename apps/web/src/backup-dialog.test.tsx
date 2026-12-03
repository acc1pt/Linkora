import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupSettings } from './backup-dialog';
import { api } from './api';
import { RestoreFlow } from './restore-flow';
import { savedReceipt } from './backup-client';

const { callMock, closeMock, finishMock } = vi.hoisted(() => ({ callMock: vi.fn(), closeMock: vi.fn(), finishMock: vi.fn() }));
vi.mock('./state', () => ({ useApp: () => ({ call: callMock, closeDialog: closeMock, finishRestore: finishMock }), errorMessage: (error: unknown) => String(error) }));
const configured = { configured: true, directoryUrl: 'https://cloud.example.test/dav/linkora', username: 'owner' };
const backup = { manifestName: 'linkora-2026-12-01T15-29-35-449Z-3beb9bf18cd5157cf6ab7dfc.manifest.json', createdAt: '2026-12-01T15:29:35.449Z', includesUploads: false, size: 1024 };
const list = { backups: [backup], skipped: 0, limited: false };
const preview = { preflightId: 'p'.repeat(48), expiresAt: new Date(Date.now() + 900000).toISOString(), email: 'current@example.test', categories: 10, bookmarks: 50, tags: 2,
  accountMode: 'preserve', restoreUploads: false, createdAt: backup.createdAt, current: { categories: 1, bookmarks: 3 }, warnings: ['执行前生成本地恢复点。'],
  compatibility: { kind: 'same', sourceSchema: 'v1', targetSchema: 'v1', conversions: [] } };
const receipt = { id: 'a'.repeat(32), token: 't'.repeat(43), state: 'running', phase: '正在创建本地恢复点', progress: 15 };
beforeEach(() => { callMock.mockReset(); closeMock.mockReset(); finishMock.mockReset(); sessionStorage.clear(); });
async function openRestore() {
  await userEvent.click(await screen.findByRole('tab', { name: '从 WebDAV 恢复' }));
  await userEvent.click(screen.getByRole('button', { name: '读取备份列表' }));
  await screen.findByLabelText('选择云端备份');
}
async function confirm() {
  await userEvent.type(screen.getByLabelText('验证当前 Linkora 密码'), 'current-password');
  await userEvent.click(screen.getByLabelText('我已了解恢复会覆盖当前数据'));
  await userEvent.click(screen.getByRole('button', { name: '确认恢复并覆盖' }));
}

describe('WebDAV 连接与备份', () => {
  it('保存连接需要再次输入 Linkora 密码，成功后返回备份页', async () => {
    callMock.mockResolvedValueOnce({ configured: false, directoryUrl: '', username: '' }).mockResolvedValueOnce(configured);
    render(<BackupSettings />);
    await userEvent.type(await screen.findByLabelText('WebDAV 目录地址'), configured.directoryUrl);
    await userEvent.type(screen.getByLabelText('WebDAV 账号'), 'owner');
    await userEvent.type(screen.getByLabelText('WebDAV 应用密码'), 'app-secret');
    await userEvent.type(screen.getByLabelText('重新输入 Linkora 密码'), 'current-password');
    await userEvent.click(screen.getByRole('button', { name: '验证并保存' }));
    expect(callMock).toHaveBeenLastCalledWith('/backups/webdav', { method: 'PUT', body: { directoryUrl: configured.directoryUrl, username: 'owner', password: 'app-secret', currentPassword: 'current-password' } });
    expect(await screen.findByText('连接已验证，可用于备份与恢复')).toBeInTheDocument();
    expect(screen.queryByText(configured.directoryUrl)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '立即备份' })).toBeInTheDocument();
  });
  it('默认仅备份数据库，并显示失败清理提示', async () => {
    callMock.mockResolvedValueOnce(configured).mockResolvedValueOnce({ ...configured, verificationWarning: '测试文件清理失败' }).mockResolvedValueOnce({ createdAt: backup.createdAt, includesUploads: false });
    render(<BackupSettings />);
    await userEvent.click(await screen.findByRole('tab', { name: '连接设置' }));
    await userEvent.type(screen.getByLabelText('重新输入 Linkora 密码'), 'current-password');
    await userEvent.click(screen.getByRole('button', { name: '验证并保存' }));
    expect(await screen.findByRole('status')).toHaveTextContent('测试文件清理失败');
    await userEvent.click(screen.getByRole('button', { name: '立即备份' }));
    expect(callMock).toHaveBeenLastCalledWith('/backups', { method: 'POST', body: { includeUploads: false } });
    expect(await screen.findByText('备份完成')).toBeInTheDocument();
  });
});

describe('恢复前检查', () => {
  it('先检查再确认，默认保留当前账号；切换选项会清除旧检查结果', async () => {
    callMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(list).mockResolvedValueOnce(preview);
    render(<BackupSettings />); await openRestore();
    expect(screen.queryByLabelText('验证当前 Linkora 密码')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/同时恢复自定义上传图标/)).toBeDisabled();
    expect(screen.getByLabelText('恢复后的登录账号')).toHaveValue('preserve');
    await userEvent.click(screen.getByRole('button', { name: '检查备份与版本' }));
    expect(callMock).toHaveBeenLastCalledWith('/backups/preflight', { method: 'POST', body: { manifestName: backup.manifestName, restoreUploads: false, accountMode: 'preserve' } });
    expect(await screen.findByLabelText('恢复检查结果')).toHaveTextContent('50');
    await userEvent.selectOptions(screen.getByLabelText('恢复后的登录账号'), 'backup');
    expect(screen.queryByLabelText('验证当前 Linkora 密码')).not.toBeInTheDocument();
  });
  it('旧版转换步骤显示在确认页，新版不兼容时保留选择供重试', async () => {
    callMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(list).mockRejectedValueOnce(new Error('请先升级当前 Linkora')).mockResolvedValueOnce({ ...preview, compatibility: { ...preview.compatibility, kind: 'upgrade', conversions: ['补充显示偏好默认值'] } });
    render(<BackupSettings />); await openRestore();
    await userEvent.click(screen.getByRole('button', { name: '检查备份与版本' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请先升级');
    expect(screen.queryByRole('button', { name: '确认恢复并覆盖' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '检查备份与版本' }));
    expect(await screen.findByText('检查通过，恢复时自动转换旧版数据')).toBeInTheDocument();
    expect(screen.getByText('补充显示偏好默认值。')).toBeInTheDocument();
  });
  it('空列表提示完整备份尚不存在', async () => {
    callMock.mockResolvedValueOnce(configured).mockResolvedValueOnce({ backups: [], skipped: 0, limited: false });
    render(<BackupSettings />);
    await userEvent.click(await screen.findByRole('tab', { name: '从 WebDAV 恢复' })); await userEvent.click(screen.getByRole('button', { name: '读取备份列表' }));
    expect(await screen.findByRole('status')).toHaveTextContent('没有可恢复的完整备份');
  });
  it('全新站点检查和恢复使用初始化入口，无需当前账号密码', async () => {
    callMock.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...preview, accountMode: 'backup' });
    render(<RestoreFlow call={callMock} fresh onDone={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: '读取备份列表' }));
    await userEvent.click(await screen.findByRole('button', { name: '检查备份与版本' }));
    expect(await screen.findByLabelText('我已了解恢复会覆盖当前数据')).toBeInTheDocument();
    expect(screen.queryByLabelText('验证当前 Linkora 密码')).not.toBeInTheDocument();
    expect(callMock).toHaveBeenLastCalledWith('/setup/preflight', expect.objectContaining({ body: expect.objectContaining({ accountMode: 'backup' }) }));
  });
  it('提交的 confirmed 来自勾选框而不是硬编码', async () => {
    callMock.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...preview, accountMode: 'backup' }).mockResolvedValueOnce(receipt);
    render(<RestoreFlow call={callMock} fresh onDone={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: '读取备份列表' }));
    await userEvent.click(await screen.findByRole('button', { name: '检查备份与版本' }));
    const box = await screen.findByLabelText('我已了解恢复会覆盖当前数据');
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: '确认恢复并覆盖' }));
    await waitFor(() => expect(callMock).toHaveBeenLastCalledWith('/setup/restore-jobs', expect.objectContaining({ body: expect.objectContaining({ confirmed: true }) })));
  });
  it('本地恢复点可以独立读取，不需要连接 WebDAV', async () => {
    callMock.mockResolvedValueOnce({ configured: false, directoryUrl: '', username: '' }).mockResolvedValueOnce([{ id: 'b'.repeat(32), createdAt: backup.createdAt, email: 'old@example.test', categories: 5, bookmarks: 20, size: 1234 }]);
    render(<BackupSettings />); await userEvent.click(await screen.findByRole('tab', { name: '本地恢复点' }));
    await userEvent.click(screen.getByRole('button', { name: '读取本地恢复点' }));
    expect(await screen.findByLabelText('选择本地恢复点')).toBeInTheDocument();
    expect(callMock).toHaveBeenLastCalledWith('/backups/recovery-points', {});
  });
});

it('密码错误保持登录和检查结果，正确重试后通过独立凭证读取完成进度', async () => {
  const expired = vi.fn(); window.addEventListener('session-expired', expired);
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => configured })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => list })
    .mockResolvedValueOnce({ ok: true, status: 201, json: async () => preview })
    .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: 'REAUTHENTICATION_FAILED', message: '当前 Linkora 密码不正确，请重新输入' }) })
    .mockResolvedValueOnce({ ok: true, status: 201, json: async () => receipt })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...receipt, token: undefined, state: 'completed', phase: '恢复完成', progress: 100, result: { email: preview.email, categories: 10, bookmarks: 50, accountMode: 'preserve', sessionPreserved: true } }) }));
  callMock.mockImplementation(api);
  try {
    render(<BackupSettings />); await openRestore(); await userEvent.click(screen.getByRole('button', { name: '检查备份与版本' })); await screen.findByLabelText('验证当前 Linkora 密码');
    await confirm(); expect(await screen.findByRole('alert')).toHaveTextContent('当前 Linkora 密码不正确');
    expect(expired).not.toHaveBeenCalled(); expect(closeMock).not.toHaveBeenCalled(); expect(finishMock).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText('验证当前 Linkora 密码')); await userEvent.type(screen.getByLabelText('验证当前 Linkora 密码'), 'correct-password');
    await userEvent.click(screen.getByRole('button', { name: '确认恢复并覆盖' }));
    expect(await screen.findByRole('status')).toHaveTextContent('恢复完成'); expect(savedReceipt()?.id).toBe(receipt.id);
    expect(fetch).toHaveBeenLastCalledWith('/api/v1/backups/jobs/' + receipt.id, expect.objectContaining({ headers: expect.objectContaining({ 'X-Restore-Token': receipt.token }) }));
    await userEvent.click(screen.getByRole('button', { name: '完成' })); await waitFor(() => expect(finishMock).toHaveBeenCalledWith(true));
    expect(savedReceipt()).toBeNull(); expect(expired).not.toHaveBeenCalled();
  } finally { window.removeEventListener('session-expired', expired); vi.unstubAllGlobals(); }
});


it('备份标签支持方向键，并在切换后保留恢复检查结果', async () => {
  callMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(list).mockResolvedValueOnce(preview);
  render(<BackupSettings />); await openRestore();
  await userEvent.click(screen.getByRole('button', { name: '检查备份与版本' }));
  await screen.findByLabelText('恢复检查结果');
  await userEvent.click(screen.getByRole('tab', { name: '创建备份' }));
  const tab = screen.getByRole('tab', { name: '创建备份' }); tab.focus();
  await userEvent.keyboard('{ArrowRight}');
  expect(screen.getByRole('tab', { name: '从 WebDAV 恢复' })).toHaveFocus();
  expect(screen.getByRole('tab', { name: '从 WebDAV 恢复' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByLabelText('恢复检查结果')).toBeVisible();
  expect(callMock.mock.calls.filter(([url]) => url === '/backups/preflight')).toHaveLength(1);
});

it('连接读取失败后可以重试，失败时仍可使用本地恢复点', async () => {
  callMock.mockRejectedValueOnce(new Error('连接读取失败')).mockResolvedValueOnce({ backups: [], skipped: 0, limited: false }).mockResolvedValueOnce(configured);
  render(<BackupSettings />);
  expect(await screen.findByRole('alert')).toHaveTextContent('连接读取失败');
  await userEvent.click(screen.getByRole('tab', { name: '本地恢复点' }));
  expect(screen.getByRole('button', { name: '读取本地恢复点' })).toBeEnabled();
  callMock.mockReset(); callMock.mockResolvedValueOnce(configured);
  await userEvent.click(screen.getByRole('button', { name: '重新读取连接' }));
  await userEvent.click(await screen.findByRole('tab', { name: '创建备份' }));
  expect(screen.getByRole('button', { name: '立即备份' })).toBeEnabled();
});
