'use client';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import AgentAccess from '../agent-control/AgentAccess';
import WorkspaceDialog from './WorkspaceDialog';
import { X } from 'lucide-react';
type Settings={automatic:boolean;folder:string|null;drive_account?:string|null;drive_path?:string};
type Backup={meeting_id:string;local_audio_retained?:boolean;title?:string;status:string;progress:number;destination:string|null;error:string|null};
export default function LibrarySettings({close, connections, connected}:{close:()=>void;connections:()=>void;connected:boolean}) {
  const [settings,setSettings]=useState<Settings>({automatic:true,folder:null});const [backups,setBackups]=useState<Backup[]>([]);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');
  const [account,setAccount]=useState('');
  useEffect(()=>{let disposed=false;const removers:(()=>void)[]=[];async function init(){const connectedOff=await listen<{account:string}>('cloud-drive-connected',e=>setAccount(e.payload.account));if(disposed)connectedOff();else removers.push(connectedOff);setSettings(await invoke('cloud_backup_settings'));setBackups((await invoke<{items:Backup[]}>('cloud_backup_status')).items);for(const event of ['cloud-backup','cloud-backup-settings']){const off=await listen(event,()=>{void invoke<Settings>('cloud_backup_settings').then(setSettings);void invoke<{items:Backup[]}>('cloud_backup_status').then(r=>setBackups(r.items));});if(disposed)off();else removers.push(off);}}void init().catch(e=>setError(String(e)));return()=>{disposed=true;removers.forEach(f=>f());};},[]);
  async function run(work:()=>Promise<void>){setBusy(true);setError('');setNotice('');try{await work();}catch(e){setError(typeof e==='string'?e:'Could not update settings. Try again.');}finally{setBusy(false);}}
  function connectDrive(){void run(async()=>{const result=await invoke<{account:string}>('cloud_backup_connect');setAccount(result.account);if(settings.drive_account)setNotice(result.account===settings.drive_account?'Drive connected.':'Reconnect the original Drive account.');});}
  return <WorkspaceDialog label="PartyLine settings" className="cl-settings" close={close} busy={busy}><div className="cl-heading"><h2>Settings</h2><button className="cl-icon" aria-label="Close settings" disabled={busy} onClick={close}><X size={18}/></button></div>
    <div className="cl-setting-row"><div><h3>Transcription &amp; notes</h3><p>{connected ? 'API keys saved' : 'Connection setup needed'}</p></div><button className="cl-button" onClick={connections}>Connections</button></div>
    <h3>Google Drive backup</h3>
    {settings.drive_account ? <>
      <p className="cl-folder">{settings.drive_account} · {settings.drive_path || 'My Drive/PartyLine'}</p>
      <p className="cl-field-hint">Each folder contains both unedited tracks and a combined MP3. Trims and redactions apply during playback and export. If recording or transcription is interrupted, PartyLine also keeps the local audio for recovery.</p>
      <label className="cl-check"><input type="checkbox" disabled={busy} checked={settings.automatic} onChange={e=>void run(async()=>{setSettings(await invoke('cloud_backup_configure',{automatic:e.target.checked,folder:null}));})}/> Back up recordings to Drive automatically</label>
      <div className="cl-actions"><button className="cl-text-button" disabled={busy} onClick={connectDrive}>Reconnect Drive</button>
      <button className="cl-text-button" disabled={busy} onClick={()=>void run(async()=>{setSettings(await invoke('cloud_backup_configure',{automatic:false,folder:null,driveAccount:''}));setAccount('');})}>Keep new recordings on this Mac</button></div>
    </> : <>
      <p className="cl-field-hint">Store a combined MP3 and both unedited tracks in {settings.drive_path || 'My Drive/PartyLine'}. PartyLine verifies all three MP3s before removing local WAVs. Interrupted recordings keep their WAVs for recovery. MP3 compression is lossy. Drive playback needs internet.</p>
      {account ? <button className="cl-button" disabled={busy} onClick={()=>void run(async()=>{setSettings(await invoke('cloud_backup_configure',{automatic:true,folder:null,driveAccount:account}));})}>Use Drive for new recordings · {account}</button> :
      <button className="cl-button" disabled={busy} onClick={connectDrive}>Connect Google Drive</button>}
      <details open={!!settings.folder}><summary>Keep local WAVs and back up edited copies</summary>
    <p className="cl-folder">{settings.folder || 'No destination selected'}</p><div className="cl-actions"><button className="cl-button" disabled={busy} onClick={()=>void run(async()=>{const result=await invoke<{cancelled:boolean;settings?:Settings}>('cloud_backup_choose_folder');if(result.settings)setSettings(result.settings);})}>Choose folder…</button>{settings.folder && <button className="cl-text-button" disabled={busy} onClick={()=>void run(async()=>{setSettings(await invoke('cloud_backup_configure',{automatic:settings.automatic,folder:null}));})}>Disconnect folder</button>}</div>
    <label className="cl-check"><input type="checkbox" checked={settings.automatic} disabled={busy} onChange={e=>void run(async()=>{setSettings(await invoke('cloud_backup_configure',{automatic:e.target.checked,folder:settings.folder}));})}/> Automatically back up finished recordings and edits</label>
    {!settings.folder && <p className="cl-field-hint">Backup starts only after you choose a folder.</p>}
    <p className="cl-field-hint">“Copied” means the files reached your Drive folder. Google Drive handles the cloud upload.</p>
      </details>
    </>}
    {busy && <p role="status">Checking Google Drive…</p>}
    <div className="cl-backup-list">{backups.map(b=><div key={b.meeting_id}><strong>{b.title || 'Recording'}</strong><br/><span>{b.status==='verified'?(b.local_audio_retained?'Verified on Drive · local audio kept for recovery':'Verified on Drive'):b.status==='copied'?'Copied to Drive folder':b.status} {['copying','uploading','verifying'].includes(b.status)?`${b.progress}%`:''}</span>{b.error && <p className="cl-error">{b.error}</p>}{['failed','interrupted'].includes(b.status) && <button className="cl-text-button" onClick={()=>void run(async()=>{await invoke('cloud_backup_start',{id:b.meeting_id});})}>Retry backup</button>}</div>)}</div>
    <h3>Agent connections</h3><AgentAccess/><p className="cl-field-hint">Connect a client, then start a new chat there. PartyLine must be open; its saved agent access setting applies.</p>
    <div className="cl-client-buttons">{[['codex','Connect Codex'],['claude-code','Connect Claude Code'],['claude-desktop','Connect Claude Desktop']].map(([client,label])=><button key={client} className="cl-button" disabled={busy} onClick={()=>void run(async()=>{await invoke('cloud_client_setup',{client});setNotice(`${label.replace('Connect ','')} configured. Restart that client or start a new chat to load PartyLine.`);})}>{label}</button>)}</div>
    {error && <p className="cl-error" role="alert">{error}</p>}{notice && <p className="cl-success" role="status">{notice}</p>}
  </WorkspaceDialog>;
}
