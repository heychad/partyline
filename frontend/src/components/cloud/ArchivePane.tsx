'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { stamp } from './types';

type Person = { id: string; name: string };
type Account = { id: string; email: string | null; context: string | null };
type Recording = { id: string; title: string; duration: number };
type Speaker = { recording_id: string; speaker_id: string; name: string; person_id: string | null };
type ArchiveStatus = {
  path: string;
  contexts: string[];
  accounts: Account[];
  people: Person[];
  past_events: { key: string; title: string; start: string; account_id: string }[];
};
type Hit = {
  id: string; title: string; started_at: string; context: string; recordings: Recording[];
  excerpt: string | null; recording_id: string | null; speaker: string | null; start: number | null;
};
type ArchiveEntry = Hit & {
  context_override: string | null; suggested_context: string | null; context_note: string;
  summary: string; decisions: string; action_items: string; notes_need_review: boolean;
  gemini_notes: string | null; gemini_recording: string | null; calendar_url: string | null;
  speakers: Speaker[];
};
type Utterance = { id: string; recording_id: string; start: number; end: number; speaker: string; text: string };
type ResultPage = { items: Hit[]; next_offset: number | null };
type TranscriptPage = { meeting: ArchiveEntry; utterances: Utterance[]; next_offset: number | null };

const archive = <T,>(request: Record<string, unknown>) => invoke<T>('cloud_archive_action', { request });
const formatDate = (value: string) => new Date(value).toLocaleString();
const dateBoundary = (value: string, tomorrow = false) => {
  if (!value) return undefined;
  const boundary = new Date(`${value}T00:00:00`);
  if (tomorrow) boundary.setDate(boundary.getDate() + 1);
  return boundary.toISOString();
};

export default function ArchivePane({ close, open, play, active }: {
  close: () => void;
  open: (id: string) => Promise<void>;
  play: (id: string, start: number) => Promise<void>;
  active: boolean;
}) {
  const [status, setStatus] = useState<ArchiveStatus | null>(null);
  const [filters, setFilters] = useState({ query: '', context: '', account_id: '', person_id: '', from: '', to: '' });
  const [results, setResults] = useState<ResultPage>({ items: [], next_offset: null });
  const [detail, setDetail] = useState<TranscriptPage | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [eventKey, setEventKey] = useState('');
  const [title, setTitle] = useState('');
  const [startTime, setStartTime] = useState('');
  const detailId = detail?.meeting.id;
  const filter = (key: keyof typeof filters, value: string) => setFilters(old => ({ ...old, [key]: value }));

  useEffect(() => {
    let disposed = false;
    let remove: (() => void) | undefined;
    void listen('cloud-archive', () => setRevision(old => old + 1)).then(off => {
      if (disposed) off(); else remove = off;
    }).catch(err => setError(String(err)));
    return () => { disposed = true; remove?.(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void archive<ArchiveStatus>({ action: 'status' }).then(data => {
      if (!cancelled) setStatus(data);
    }).catch(err => { if (!cancelled) setError(String(err)); });
    return () => { cancelled = true; };
  }, [revision]);

  async function search(offset = 0) {
    return archive<ResultPage>({ ...filters, action: 'search', offset,
      from: dateBoundary(filters.from), to: dateBoundary(filters.to, true) });
  }

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      void search().then(data => { if (!cancelled) setResults(data); })
        .catch(err => { if (!cancelled) setError(String(err)); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
    // Only the current filters and index generation determine a search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, revision]);

  useEffect(() => {
    if (!detailId) return;
    let cancelled = false;
    void archive<TranscriptPage>({action: 'get', id: detailId}).then(data => {
      if (!cancelled) setDetail(data);
    }).catch(err => {
      if (!cancelled) {
        setDetail(null);
        setError(String(err));
      }
    });
    return () => { cancelled = true; };
  }, [detailId, revision]);

  async function run(work: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); } catch (err) { setError(String(err)); } finally { setBusy(false); }
  }

  async function openEntry(id: string) {
    setDetail(await archive<TranscriptPage>({ action: 'get', id }));
  }

  const listenAt = (id: string, start: number) => void run(async () => {
    await play(id, start);
    close();
  });

  return <aside className="cl-calendar-panel cl-archive" aria-label="Private meeting archive">
    <div className="cl-heading"><h2>Archive</h2><button className="cl-icon" aria-label="Close archive" onClick={close}><X size={18}/></button></div>
    {error && <p className="cl-error" role="alert">{error}</p>}
    {!status && !error && <p role="status">Opening archive…</p>}
    {status && (detail
      ? <ArchiveDetail key={detail.meeting.id} detail={detail} status={status} active={active} busy={busy}
          run={run} back={() => setDetail(null)} listenAt={listenAt}
          openRecording={id => void run(async () => { await open(id); close(); })}
          more={() => void run(async () => {
            const page = await archive<TranscriptPage>({action:'get', id:detail.meeting.id, offset:detail.next_offset});
            setDetail({ ...page, utterances: [...detail.utterances,...page.utterances] });
          })}/>
      : <>
        <div className="cl-archive-filters">
          <label>Search archive<input autoFocus value={filters.query} onChange={event => filter('query', event.target.value)} placeholder="Search by phrase" maxLength={500}/></label>
          <div className="cl-archive-grid">
            <label>Context<select value={filters.context} onChange={event => filter('context',event.target.value)}>
              <option value="">All contexts</option>
              {status.contexts.map(context => <option key={context}>{context}</option>)}
            </select></label>
            <label>Google account<select value={filters.account_id} onChange={event => filter('account_id', event.target.value)}>
              <option value="">All accounts</option>
              {status.accounts.map(account => <option key={account.id} value={account.id}>{account.email ?? 'Disconnected account'}</option>)}
            </select></label>
          </div>
          {status.people.length > 0 && <label>Person<select value={filters.person_id} onChange={event => filter('person_id',event.target.value)}>
            <option value="">Everyone</option>
            {status.people.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select></label>}
          <div className="cl-archive-grid">
            <label>From<input type="date" value={filters.from} onChange={event => filter('from', event.target.value)}/></label>
            <label>Through<input type="date" value={filters.to} onChange={event => filter('to', event.target.value)}/></label>
          </div>
        </div>
        {loading && <p role="status">Searching…</p>}
        {!loading && !results.items.length && <p className="cl-muted">No matching meetings.</p>}
        {results.items.map((item,index) => <article className="cl-archive-result" key={`${item.id}:${item.start}:${index}`}>
          <button type="button" className="cl-text-button cl-archive-title" onClick={() => void run(() => openEntry(item.id))}>{item.title}</button>
          <span className="cl-muted">{formatDate(item.started_at)} · {item.context}</span>
          {item.excerpt && <p>{item.excerpt}</p>}
          {item.recording_id && item.start !== null && <button type="button" className="cl-text-button" disabled={active}
            onClick={() => listenAt(item.recording_id!, item.start!)}>Listen at {stamp(item.start)}</button>}
        </article>)}
        {results.next_offset !== null && <button type="button" className="cl-text-button" disabled={busy}
          onClick={() => void run(async () => {
            const next = await search(results.next_offset!);
            setResults({ ...next, items: [...results.items, ...next.items] });
          })}>More results</button>}
        <details className="cl-archive-section">
          <summary>Add attended meeting</summary>
          {status.past_events.length > 0 && <form onSubmit={event => { event.preventDefault(); void run(async () => {
            const result = await archive<{id:string}>({ action:'add_event', event_key:eventKey });
            setEventKey(''); await openEntry(result.id);
          }); }}>
            <label>Past calendar event<select value={eventKey} onChange={event => setEventKey(event.target.value)}>
              <option value="">Choose an event</option>
              {status.past_events.map(event => <option key={event.key} value={event.key}>{event.title} · {formatDate(event.start)}{status.accounts.find(account => account.id===event.account_id)?.email ? ` · ${status.accounts.find(account => account.id===event.account_id)?.email}` : ''}</option>)}
            </select></label>
            <button className="cl-button" disabled={busy || !eventKey}>Add event</button>
          </form>}
          <form onSubmit={event => { event.preventDefault(); void run(async () => {
            const result = await archive<{id:string}>({action:'add_meeting',title,started_at:new Date(startTime).toISOString()});
            setTitle('');setStartTime('');await openEntry(result.id);
          }); }}>
            <label>Title<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} required/></label>
            <label>Meeting date<input type="datetime-local" value={startTime} onChange={event => setStartTime(event.target.value)} required/></label>
            <button className="cl-button" disabled={busy}>Add meeting</button>
          </form>
        </details>
        <details className="cl-archive-section">
          <summary>Account contexts</summary>
          {status.accounts.filter(account => account.email).map(account => <label key={account.id}>{account.email}
            <select value={account.context ?? 'Unassigned'} disabled={busy} onChange={event => {
              const context = event.target.value;
              void run(() => archive({action:'account_context',account_id:account.id,context}));
            }}>
              {status.contexts.map(context => <option key={context}>{context}</option>)}
            </select>
          </label>)}
          {!status.accounts.some(account => account.email) && <p className="cl-muted">Connect a Google account in Calendar.</p>}
        </details>
      </>)}
  </aside>;
}

function ArchiveDetail({ detail, status, active, busy, run, back, listenAt, openRecording, more }: {
  detail: TranscriptPage; status: ArchiveStatus; active: boolean; busy: boolean;
  run: (work: () => Promise<unknown>) => Promise<void>; back: () => void;
  listenAt: (id: string, start: number) => void; openRecording: (id: string) => void; more: () => void;
}) {
  const { meeting, utterances } = detail;
  const [edit, setEdit] = useState(false);
  const [context, setContext] = useState(meeting.context_override ?? '');
  const [note, setNote] = useState(meeting.context_note);
  const [notesUrl, setNotesUrl] = useState(meeting.gemini_notes ?? '');
  const [recordingUrl, setRecordingUrl] = useState(meeting.gemini_recording ?? '');
  const [speakerKey, setSpeakerKey] = useState('');
  const [person, setPerson] = useState('');
  const [newName, setNewName] = useState('');
  const speaker = meeting.speakers.find(item => JSON.stringify([item.recording_id,item.speaker_id]) === speakerKey);
  const beginEdit = () => {
    setContext(meeting.context_override ?? '');
    setNote(meeting.context_note);
    setNotesUrl(meeting.gemini_notes ?? '');
    setRecordingUrl(meeting.gemini_recording ?? '');
    setEdit(true);
  };
  return <div>
    <button className="cl-text-button" onClick={back}>Back to archive</button>
    <h3>{meeting.title}</h3>
    <p className="cl-muted">{formatDate(meeting.started_at)} · {meeting.context}</p>
    {meeting.recordings.map(recording => <button className="cl-button" key={recording.id} disabled={active} onClick={() => openRecording(recording.id)}>Open recording</button>)}
    <div className="cl-actions">
      {([
        ['gemini_notes','Gemini notes'], ['gemini_recording','Recording link'], ['calendar_url','Meeting link'],
      ] as const).filter(([field]) => meeting[field]).map(([field,label]) => <button className="cl-text-button" key={field}
        onClick={() => void run(() => archive({ action:'open_source',id:meeting.id,source:field }))}>{label}</button>)}
      <button className="cl-text-button" onClick={beginEdit}>Edit archive details</button>
    </div>
    {edit && <form onSubmit={event => { event.preventDefault(); void run(async () => {
      await archive({ action:'save_details', id:meeting.id, context, context_note:note, gemini_notes:notesUrl, gemini_recording:recordingUrl });
      setEdit(false);
    }); }}>
      <label>Context<select value={context} onChange={event => setContext(event.target.value)}>
        <option value="">Account suggestion</option>
        {status.contexts.map(item => <option key={item}>{item}</option>)}
      </select></label>
      <label>Context notes<textarea value={note} onChange={event => setNote(event.target.value)} maxLength={15000}/></label>
      <label>Gemini notes link<input type="url" value={notesUrl} onChange={event => setNotesUrl(event.target.value)}/></label>
      <label>Recording link<input type="url" value={recordingUrl} onChange={event => setRecordingUrl(event.target.value)}/></label>
      <div className="cl-actions"><button className="cl-button" disabled={busy}>Save details</button><button type="button" className="cl-text-button" onClick={() => setEdit(false)}>Cancel</button></div>
    </form>}
    {meeting.context_note && <p className="cl-archive-note">{meeting.context_note}</p>}
    {meeting.notes_need_review && <p className="cl-muted">Review or refresh the notes in the recording to include them here.</p>}
    {meeting.summary && <details className="cl-archive-section"><summary>Summary</summary><div className="cl-markdown"><ReactMarkdown>{meeting.summary}</ReactMarkdown></div></details>}
    {meeting.decisions && <details className="cl-archive-section"><summary>Decisions</summary><div className="cl-markdown"><ReactMarkdown>{meeting.decisions}</ReactMarkdown></div></details>}
    {meeting.action_items && <details className="cl-archive-section"><summary>Action items</summary><div className="cl-markdown"><ReactMarkdown>{meeting.action_items}</ReactMarkdown></div></details>}
    {meeting.speakers.length > 0 && <details className="cl-archive-section">
      <summary>Confirm a person</summary>
      <form onSubmit={event => { event.preventDefault(); if (!speaker) return; void run(async () => {
        await archive({action:'assign_person', recording_id:speaker.recording_id, speaker_id:speaker.speaker_id,
          person_id:person === 'new' ? '' : person,new_name:person === 'new' ? newName : ''});
        setSpeakerKey('');setPerson('');setNewName('');
      }); }}>
        <label>Speaker<select value={speakerKey} onChange={event => {
          const key = event.target.value;
          const chosen = meeting.speakers.find(item => JSON.stringify([item.recording_id,item.speaker_id])===key);
          setSpeakerKey(key);setPerson(chosen?.person_id ?? '');setNewName('');
        }}>
          <option value="">Choose a speaker</option>
          {meeting.speakers.filter(item => !/:(UNKNOWN|PENDING)$/.test(item.speaker_id)).map(item => {
            const key = JSON.stringify([item.recording_id,item.speaker_id]);
            return <option key={key} value={key}>{item.name}{meeting.recordings.length > 1 ? ` · ${meeting.recordings.find(recording => recording.id===item.recording_id)?.title ?? ''}` : ''}</option>;
          })}
        </select></label>
        <label>Person<select value={person} onChange={event => setPerson(event.target.value)}>
          <option value="">Unassigned</option>
          {status.people.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          <option value="new">New person</option>
        </select></label>
        {person === 'new' && <label>Name<input maxLength={80} value={newName} onChange={event => setNewName(event.target.value)} required/></label>}
        <button className="cl-button" disabled={busy || !speakerKey}>Save person</button>
      </form>
    </details>}
    {utterances.length > 0 && <section className="cl-archive-section">
      <h3>Transcript</h3>
      {utterances.map(item => <p className="cl-archive-utterance" key={item.id}>
        <button type="button" className="cl-text-button" disabled={active} aria-label={`Listen at ${stamp(item.start)}`}
          onClick={() => listenAt(item.recording_id,item.start)}>{stamp(item.start)}</button>
        <strong>{item.speaker}</strong> {item.text}
      </p>)}
      {detail.next_offset !== null && <button className="cl-text-button" disabled={busy} onClick={more}>More transcript</button>}
    </section>}
  </div>;
}
