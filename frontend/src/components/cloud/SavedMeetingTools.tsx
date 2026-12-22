'use client';
import { useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import WorkspaceDialog from './WorkspaceDialog';
import { Copy, Download, X } from 'lucide-react';
import { stamp, type Meeting } from './types';
import type { paragraphSelection } from './transcript';
export type Edit = { kind: string; [key: string]: unknown };
export async function editMeeting(meeting: Meeting, edit: Edit) {
  return invoke<Meeting>('cloud_edit', { id: meeting.id, expectedVersion: meeting.edit_version ?? 0, edit });
}
export function EditDialog({ meeting, edit, close, saved }: { meeting: Meeting; edit: Edit; close: () => void; saved: (meeting: Meeting) => void }) {
  const baseline=useRef(meeting);
  const [draft,setDraft]=useState(edit); const [busy,setBusy]=useState(false); const [error,setError]=useState('');
  const paragraphs = edit.kind === 'speaker_turn' ? edit.paragraphs as ReturnType<typeof paragraphSelection>[] : [];
  const [texts,setTexts] = useState(() => paragraphs.map(p => p.text));
  const changed = paragraphs.flatMap((p,i) => texts[i] === p.text ? [] : [{parts:p.parts,text:texts[i]}]);
  const patch=(key:string,value:unknown)=>setDraft(s=>({...s,[key]:value}));
  const label=({details:'Edit meeting',notes:'Edit notes',transcript:'Edit transcript turn',paragraph:'Edit paragraph',speaker_turn:'Edit speaker turn',trim:'Trim recording',redact:'Redact time range',trash:'Move to Trash'} as Record<string,string>)[edit.kind] || 'Edit recording';
  async function save() {setBusy(true);setError('');try {const update=draft.kind==='speaker_turn'?{kind:'speaker_turn',changes:changed}:draft.kind==='details'?{...draft,participants:(draft.participants as string[]).map(p=>p.trim()).filter(Boolean)}:draft;saved(await editMeeting(baseline.current,update));close();}catch(e){setError(typeof e==='string'?e:'Could not save. Try again.');}finally{setBusy(false);}}
  return <WorkspaceDialog label={label} className="cl-editor" busy={busy} close={close}><div className="cl-heading"><h2>{label}</h2><button className="cl-icon" aria-label="Close editor" disabled={busy} onClick={close}><X size={18}/></button></div>
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      {edit.kind==='details' && <><label>Title<input data-initial-focus value={String(draft.title)} maxLength={200} onChange={e=>patch('title',e.target.value)}/></label><label>Participants<textarea value={(draft.participants as string[]).join('\n')} onChange={e=>patch('participants',e.target.value.split('\n'))}/></label></>}
      {edit.kind==='speaker_turn' && paragraphs.map((paragraph,i) => <label key={i}>
        {stamp(paragraph.start)}
        <textarea data-initial-focus={i===0 || undefined} aria-label={`Transcript at ${stamp(paragraph.start)}`}
          rows={Math.max(2,Math.min(8,Math.ceil(paragraph.text.length/70)))} maxLength={16000} value={texts[i]}
          onChange={e=>setTexts(texts.map((text,index)=>index===i?e.target.value:text))}/>
      </label>)}
      {['notes','transcript','paragraph'].includes(edit.kind) && <><label>{edit.kind==='notes'?'Notes':'Transcript'}<textarea data-initial-focus rows={12} value={String(draft.text)} maxLength={edit.kind==='notes'?50000:16000} onChange={e=>patch('text',e.target.value)}/></label>{edit.kind==='notes' && meeting.notes_need_review && <p className="cl-field-hint">Remove any excluded material before saving. Saving marks these notes reviewed for sharing.</p>}</>}
      {['trim','redact'].includes(edit.kind) && <><div className="cl-range-fields"><label>Start (seconds)<input data-initial-focus type="number" min="0" max={meeting.duration} step="any" value={Number(draft.start)} onChange={e=>patch('start',Number(e.target.value))}/></label><label>End (seconds)<input type="number" min="0" max={meeting.duration} step="any" value={Number(draft.end)} onChange={e=>patch('end',Number(e.target.value))}/></label></div><p className="cl-field-hint">{edit.kind==='trim'?'Playback and exports use this range. Your original audio is kept.':'Sharing excludes the transcript and silences all voices during this range. Your original is kept.'}</p></>}
      {edit.kind==='trash' && <p className="cl-field-hint">The recording leaves your library. You can restore it from Trash. Existing copies elsewhere are unchanged.</p>}
      {error && <p className="cl-error" role="alert">{error}</p>}
      <div className="cl-actions"><button className="cl-button" type="button" disabled={busy} onClick={close}>Cancel</button><button className="cl-button cl-primary" disabled={busy || (edit.kind==='speaker_turn' && !changed.length)} type="submit">{busy?'Saving…':edit.kind==='trash'?'Move to Trash':'Save'}</button></div>
    </form>
  </WorkspaceDialog>;
}
export function ShareDialog({ meeting, close }: { meeting: Meeting; close: () => void }) {
  const [content,setContent]=useState('notes');const [format,setFormat]=useState('markdown');const [busy,setBusy]=useState(false);const [status,setStatus]=useState('');const [error,setError]=useState('');
  async function share(clipboard:boolean,audio=false) {setBusy(true);setError('');setStatus('');try {if(audio){await invoke('cloud_audio',{id:meeting.id,channel:'both'});setStatus('Trimmed, redacted audio saved in the exports folder.');}else {await invoke('cloud_share',{id:meeting.id,content,format,clipboard});setStatus(clipboard?'Copied. Paste it into your destination.':'Saved in the exports folder.');}}catch(e){setError(typeof e==='string'?e:'Could not export. Try again.');}finally{setBusy(false);}}
  return <WorkspaceDialog label="Share recording" busy={busy} close={close}><div className="cl-heading"><h2>Share</h2><button className="cl-icon" aria-label="Close sharing" disabled={busy} onClick={close}><X size={18}/></button></div><label>Content<select value={content} onChange={e=>setContent(e.target.value)}><option value="notes">Notes only</option><option value="transcript">Transcript only</option><option value="both">Notes and transcript</option></select></label><label>Format<select value={format} onChange={e=>setFormat(e.target.value)}><option value="markdown">Markdown</option><option value="text">Plain text</option></select></label>
    {meeting.notes_need_review && content!=='transcript' && <p className="cl-error">Refresh or review notes after your edits before sharing them.</p>}
    {error && <p className="cl-error" role="alert">{error}</p>}{status && <p className="cl-success" role="status">{status}</p>}
    <div className="cl-actions"><button className="cl-button" disabled={busy} onClick={()=>void share(false,true)}><Download size={16}/> Audio</button><button className="cl-button" disabled={busy || (content!=='transcript' && !!meeting.notes_need_review)} onClick={()=>void share(false)}><Download size={16}/> Export</button><button className="cl-button cl-primary" disabled={busy || (content!=='transcript' && !!meeting.notes_need_review)} onClick={()=>void share(true)}><Copy size={16}/> Copy</button></div>
    <button className="cl-text-button" onClick={()=>void invoke('cloud_reveal',{id:meeting.id}).catch(e=>setError(String(e)))}>Show saved files</button>
  </WorkspaceDialog>;
}
