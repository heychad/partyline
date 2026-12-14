'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type Backup = { meeting_id: string; status: string; combined_verified?: boolean; local_audio_retained?: boolean; audio_filenames?: string[]; progress: number; error: string | null };

function backupLabel(backup: Backup | null) {
  switch (backup?.status) {
    case 'queued': return 'Drive backup queued';
    case 'copying': return `Copying to Drive ${backup.progress}%`;
    case 'uploading': return 'Saving MP3s to Drive';
    case 'verifying': return 'Verifying Drive audio';
    case 'verified':
      if (backup.local_audio_retained) return 'On Drive · local audio kept';
      return backup.combined_verified ? 'On Drive · 3 MP3s' : 'On Drive · MP3';
    case 'copied': return 'Copied to Drive folder';
    case 'failed': return 'Drive backup failed';
    case 'interrupted': return 'Drive backup interrupted';
    default: return '';
  }
}

export function useBackup(id: string, enabled: boolean) {
  const [backup, setBackup] = useState<Backup | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let received = false;
    let unsubscribe: (() => void) | undefined;
    async function start() {
      const off = await listen<Backup>('cloud-backup', ({payload}) => {
        if (!disposed && payload.meeting_id === id) {
          received = true;
          setBackup(payload);
        }
      });
      if (disposed) { off(); return; }
      unsubscribe = off;
      const {items} = await invoke<{items: Backup[]}>('cloud_backup_status');
      if (!disposed && !received) setBackup(items.find(item => item.meeting_id === id) ?? null);
    }
    void start().catch(() => {});
    return () => { disposed = true; unsubscribe?.(); };
  }, [id, enabled]);
  return enabled && backup?.meeting_id === id ? backup : null;
}

type BackupProps = { backup: Backup | null };

export function DriveBackupStatus({backup}: BackupProps) {
  const label = backupLabel(backup);
  return label ? <span role="status" title={backup?.audio_filenames?.join('\n') || undefined}>{label}</span> : null;
}

export function DriveBackupAction({backup, busy, start}: BackupProps & {busy: boolean; start: () => void}) {
  const pending = !!backup && ['queued', 'copying', 'uploading', 'verifying'].includes(backup.status);
  const label = backup?.error ? 'Retry Drive backup' : backup?.status === 'verified' ? 'Verify Drive audio' : 'Back up to Drive';
  return <>
    <button type="button" className="cl-button cl-quiet" disabled={pending || busy} onClick={start}>{label}</button>
    {backup?.error && <p className="cl-error" role="alert">{backup.error}</p>}
  </>;
}
