'use client';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import ReactMarkdown from 'react-markdown';
import { X } from 'lucide-react';
import { Meeting } from './types';
import { ChatCitations, ChatComposer, ChatSource } from './ChatControls';
import type { ChatDraftController } from './chatDraft';
import { PlaybackRequest } from './playback';
type Reply={id:string;question:string;answer:string;status:string;phase?:string;error:string|null;sources:ChatSource[];cited_source_indices:number[];meetings_searched:number;passages_used:number;meeting_id:string|null};
export default function LibraryChat({close,meeting,play,draftState}:{draftState:ChatDraftController;close:()=>void;meeting:Meeting|null;play:(request:PlaybackRequest)=>Promise<void>}){
  const {draft, read, replace} = draftState;
  const [replies,setReplies]=useState<Reply[]>([]);const [error,setError]=useState('');const [busy,setBusy]=useState(false);
  const history = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const currentMeetingId = meeting && !meeting.deleted_at ? meeting.id : null;
  useEffect(() => {
    let disposed = false;
    let requested = 0;
    let applied = 0;
    const removers: (() => void)[] = [];
    const reportError = (error: unknown) => { if (!disposed) setError(String(error)); };
    async function refresh() {
      const revision = ++requested;
      const {items} = await invoke<{items: Reply[]}>('cloud_chat_list');
      if (!disposed && revision > applied) {
        applied = revision;
        setReplies(items);
      }
    }
    async function init() {
      for (const event of ['cloud-chat', 'cloud-library']) {
        const off = await listen(event, () => void refresh().catch(reportError));
        if (disposed) { off(); return; }
        removers.push(off);
      }
      await refresh();
    }
    void init().catch(reportError);
    return () => { disposed = true; removers.forEach(off => off()); };
  }, []);
  useLayoutEffect(() => {
    const viewport = history.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }, [replies]);
  useLayoutEffect(() => {
    const viewport = history.current;
    const content = messages.current;
    if (!viewport || !content) return;
    // Window, composer, and Markdown reflow can change the bottom after the message commits.
    const observer = new ResizeObserver(() => { viewport.scrollTop = viewport.scrollHeight; });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const running=replies.find(r=>r.status==='running');
  async function ask(text:string,meetingId:string|null,revision?:string){setBusy(true);setError('');try{await invoke('cloud_chat_ask',{question:text,meetingId});const current=read();if(revision===current.revision)replace('',current.meeting_id,revision);}catch(e){setError(String(e));}finally{setBusy(false);}}
  return <section className="cl-chat cl-chat-docked" aria-label="Chat with recordings"><div className="cl-heading"><h2>Ask your recordings</h2><button className="cl-icon" aria-label="Close recording chat" onClick={close}><X size={18}/></button></div>
    <div className="cl-chat-history" ref={history}><div ref={messages}>{!replies.length && <p className="cl-muted">Ask about decisions, commitments, or a topic across your calls.</p>}{replies.map(reply=><article key={reply.id}><h3>{reply.question}</h3><div className="cl-markdown"><ReactMarkdown>{reply.answer || (reply.status==='running'?(reply.phase==='unlocking'?'Unlocking the OpenAI connection. Approve any macOS Keychain prompt.':'Looking through your recordings…'):'')}</ReactMarkdown></div>{reply.error && <p className="cl-error">{reply.error}</p>}<ChatCitations sources={reply.sources} indices={reply.cited_source_indices??[]} open={source=>{void play({id:source.meeting_id,position:source.start,playing:true}).catch(e=>setError(String(e)));}}/>{['failed','interrupted','outdated','cancelled'].includes(reply.status) && <button className="cl-text-button" disabled={!!running||busy} onClick={()=>void ask(reply.question,reply.meeting_id)}>Ask again</button>}{reply.status==='running' && <button className="cl-text-button" onClick={()=>void invoke('cloud_chat_cancel',{id:reply.id}).catch(e=>setError(String(e)))}>Cancel answer</button>}</article>)}</div></div>
    <ChatComposer question={draft.question} setQuestion={text=>replace(text,draft.meeting_id,draft.revision)} scopedMeetingId={draft.meeting_id} setScopedMeetingId={scope=>replace(draft.question,scope,draft.revision)} currentMeetingId={currentMeetingId} busy={busy||!!running} error={error} submit={meetingId=>void ask(draft.question,meetingId,draft.revision)}/>

  </section>;
}
