import { useEffect, useState } from 'react';
import { api } from './api';
import { Button, Icon } from './components';
import { rememberReceipt, type RestoreJob, type RestoreReceipt } from './backup-client';

export function RestoreProgress({ receipt, onDone }: { receipt: RestoreReceipt; onDone: (success: boolean, sessionPreserved?: boolean) => void }) {
  const [job, setJob] = useState<RestoreJob>(receipt), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await api<RestoreJob>('/backups/jobs/' + receipt.id, { headers: { 'X-Restore-Token': receipt.token }, signal: abort.signal });
        if (abort.signal.aborted) return;
        setJob(next); setError(''); rememberReceipt({ ...next, token: receipt.token });
        if (next.state === 'running') timer = setTimeout(() => void poll(), 1500);
      } catch (cause) {
        if (abort.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '暂时无法获取进度，任务可能仍在服务器运行');
        timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    return () => { abort.abort(); if (timer) clearTimeout(timer); };
  }, [receipt.id, receipt.token, retry]);
  const running = job.state === 'running';
  const preserved = job.result?.sessionPreserved === true;
  return <section className="restore-progress" aria-label="恢复进度">
    <div className={`backup-status ${job.state}`}><Icon name={running ? 'loading' : job.state === 'completed' ? 'check' : 'shield'} /><strong role="status">{job.phase}</strong></div>
    <progress value={job.progress} max={100} aria-label="恢复完成进度" />
    {running && <p>任务正在服务器执行。刷新此页面后可以继续查看进度；完成前请勿重启服务。</p>}
    {error && <div className="modal-error" role="alert">{error}<Button onClick={() => setRetry(value => value + 1)}>重新获取进度</Button></div>}
    {job.state === 'completed' && <div className="restore-summary"><p>已恢复 <strong>{job.result?.categories}</strong> 个分类、<strong>{job.result?.bookmarks}</strong> 个书签。</p>{preserved ? <p>当前登录状态已保留，可以直接继续使用。</p> : job.result?.email ? <p>请使用 <strong>{job.result.email}</strong> 登录。{job.result.accountMode === 'preserve' ? '密码仍为当前账号密码。' : '密码为备份时的账号密码。'}</p> : <p>站点已恢复为未初始化状态，下一步可创建账号或重新选择备份。</p>}</div>}
    {job.error && <p role="alert" className="modal-error">{job.error}</p>}
    {job.recoveryId && <p className="padded-muted">执行前的本地恢复点已保留，可在“本地恢复点”中找回。恢复点：<code>{job.recoveryId}</code></p>}
    {!running && <Button className={job.state === 'completed' ? 'primary' : ''} onClick={() => { rememberReceipt(null); onDone(job.state === 'completed', preserved); }}>{job.state === 'completed' ? preserved ? '完成' : '完成并登录' : '返回恢复页面'}</Button>}
  </section>;
}
