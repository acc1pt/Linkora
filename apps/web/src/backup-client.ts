import type { RequestOptions } from './api';
export type BackupCall = <T>(path: string, options?: RequestOptions) => Promise<T>;
export interface WebDavSettings { configured: boolean; directoryUrl: string; username: string; verificationWarning?: string }
export interface BackupEntry { manifestName: string; createdAt: string; includesUploads: boolean; size: number; metadata?: { appVersion: string; schemaVersion: string; counts: { categories: number; bookmarks: number; tags: number }; dataUpdatedAt?: string } }
export interface BackupList { backups: BackupEntry[]; skipped: number; limited: boolean }
export interface RecoveryPoint { id: string; createdAt: string; reason: string; email: string | null; categories: number; bookmarks: number; size: number }
export interface Preflight {
  preflightId: string; expiresAt: string; categories: number; bookmarks: number; tags: number; email: string;
  accountMode: 'preserve' | 'backup'; restoreUploads: boolean; createdAt: string;
  current: { categories: number; bookmarks: number }; warnings: string[];
  compatibility: { kind: 'same' | 'upgrade'; sourceSchema: string; targetSchema: string; conversions: string[] };
}
export interface RestoreJob {
  id: string; state: 'running' | 'completed' | 'failed' | 'interrupted'; phase: string; progress: number; updatedAt: string;
  recoveryId?: string; result?: { email: string; categories: number; bookmarks: number; accountMode: string; sessionPreserved?: boolean }; error?: string;
}
export interface RestoreReceipt extends RestoreJob { token: string }
const receiptKey = 'linkora.restore.receipt';
export function savedReceipt(): RestoreReceipt | null {
  try { const value = JSON.parse(sessionStorage.getItem(receiptKey) || 'null') as RestoreReceipt | null; return value && /^[a-f0-9]{32}$/.test(value.id) && /^[A-Za-z0-9_-]{43}$/.test(value.token) ? value : null; }
  catch { return null; }
}
export function rememberReceipt(value: RestoreReceipt | null) { try { if (value) sessionStorage.setItem(receiptKey, JSON.stringify(value)); else sessionStorage.removeItem(receiptKey); } catch { /* Progress still works when browser storage is disabled. */ } }
export const sizeLabel = (size: number) => size < 1024 * 1024 ? (size / 1024).toFixed(1) + ' KiB' : (size / 1024 / 1024).toFixed(1) + ' MiB';
