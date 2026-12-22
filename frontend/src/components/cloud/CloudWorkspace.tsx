'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { emit, listen, UnlistenFn } from '@tauri-apps/api/event';
import * as Popover from '@radix-ui/react-popover';
import { Archive, CalendarDays, Search, Trash2, Mic, Monitor, Pencil, Settings2, X, Check, Loader2, Copy, FolderOpen, RefreshCw, ArrowDown, PanelLeft, PanelsTopLeft, MessageCircle, ChevronsDownUp, ChevronsUpDown, Users, ChevronDown, ShieldCheck } from 'lucide-react';
import { Meeting, isActive, pending, speakerName, stamp, transcriptRows } from './types';
import './cloud.css';
import NotesOutline from './NotesOutline';
import TranscriptPane from './TranscriptPane';
import NotesScroll from './NotesScroll';
import SetupCheck from './SetupCheck';
import QuickStart from './QuickStart';
import RecordingControls from './RecordingControls';
import RecordingActionBar from './RecordingActionBar';
import CalendarPanel, { CalendarPrompt, useCalendar } from './CalendarPanel';
import { paragraphSelection, speakerChanges, type SpeakerGroup, currentPassage, playbackTimeline, speakerUtterances, stepSpeaker, transcriptGroups, transcriptPage, type SpeakerFocus } from './transcript';
import { emptyOutline, outlineDocument, type OutlineState } from './outline';
import ResizeDivider from './ResizeDivider';
import { defaults, Preferences, notesLengths, notesStyles, refreshIntervalLabel, refreshRates } from './workspace';
import LibrarySettings from './LibrarySettings';
import ArchivePane from './ArchivePane';
import LibraryChat from './LibraryChat';
import PlaybackBar from './PlaybackBar';
import { PlaybackController, PlaybackRequest, emptyPlayback } from './playback';
import { Edit, EditDialog, ShareDialog, editMeeting } from './SavedMeetingTools';
import WorkspaceDialog from './WorkspaceDialog';
import { useChatDraft } from './chatDraft';
import { useCloudAgentBridge } from '../agent-control/useCloudAgentBridge';
type KeyStatus = { assemblyai: boolean; openai: boolean };
type History = { id: string; title: string; created_at: string; status: string };
const message = (e: unknown) => typeof e === 'string' ? e : 'Something went wrong. Please try again.';

function Connections({ close, changed }: { close: () => void; changed: (s: KeyStatus) => void }) {
  const [status, setStatus] = useState<KeyStatus>({ assemblyai: false, openai: false });
  const [assemblyai, setAssemblyai] = useState(''); const [openai, setOpenai] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [success, setSuccess] = useState('');
  useEffect(() => { invoke<KeyStatus>('cloud_key_status').then(setStatus).catch(e => setError(message(e))); }, []);
  useEffect(() => {
    let disposed = false; let off: UnlistenFn | undefined;
    void listen<KeyStatus>('partyline-agent-connections', ({ payload }) => setStatus(payload))
      .then(f => { if (disposed) f(); else off = f; });
    return () => { disposed = true; off?.(); };
  }, []);
  async function save(test: boolean) {
    setBusy(true); setError(''); setSuccess('');
    try {
      const s = await invoke<KeyStatus>('cloud_save_keys', { assemblyai: assemblyai || null, openai: openai || null });
      setStatus(s); changed(s); setAssemblyai(''); setOpenai('');
      setSuccess(test ? await invoke<string>('cloud_test_keys') : 'Keys saved in Keychain.');
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }
  return <WorkspaceDialog label="Connections" close={close} busy={busy}>
    <div className="cl-heading"><h2 id="connections-title">Connections</h2><button className="cl-icon" aria-label="Close connections" disabled={busy} onClick={close}><X size={20} /></button></div>
    <p className="cl-muted">Your API keys stay in macOS Keychain.</p>
    <form onSubmit={e => { e.preventDefault(); void save(true); }}>
      <label>AssemblyAI <span>{status.assemblyai ? 'Key saved' : 'Required'}</span><input type="password" autoComplete="off" spellCheck={false} value={assemblyai} onChange={e => setAssemblyai(e.target.value)} placeholder={status.assemblyai ? 'Enter a key to replace it' : 'AssemblyAI API key'} /></label>
      <p className="cl-field-hint">Live transcription and speaker labels</p>
      <label>OpenAI <span>{status.openai ? 'Key saved' : 'Required'}</span><input type="password" autoComplete="off" spellCheck={false} value={openai} onChange={e => setOpenai(e.target.value)} placeholder={status.openai ? 'Enter a key to replace it' : 'OpenAI API key'} /></label>
      <p className="cl-field-hint">GPT-6.1 Terra · running notes and final summary</p>
      <p className="cl-privacy">Recording sends microphone and Mac audio to AssemblyAI, and transcript text to OpenAI. Audio storage follows your settings. Notes stay on this Mac. API usage is billed by each provider.</p>
      {error && <p className="cl-error" role="alert">{error}</p>}{success && <p className="cl-success" role="status"><Check size={16} /> {success}</p>}
      <div className="cl-actions"><button type="button" className="cl-button" disabled={busy} onClick={() => void save(false)}>Save keys</button><button type="submit" className="cl-button cl-primary" disabled={busy}>{busy ? <Loader2 className="cl-spin" size={16} /> : <Check size={16} />} Save & test</button></div>
    </form>
    <SetupCheck/>
  </WorkspaceDialog>;
}
function Speaker({ meeting, id, rename }: { meeting: Meeting; id: string; rename: (id: string, name: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false); const [name, setName] = useState('');
  if (id === 'me' || pending(id)) return <span className={`cl-speaker ${id === 'me' ? 'cl-me' : 'cl-them'}`}>{speakerName(meeting, id)}</span>;
  return editing ? <form className="cl-name-form" onSubmit={e => { e.preventDefault(); void rename(id, name).then(() => setEditing(false)).catch(() => {}); }}>
    <input aria-label={`Name for ${speakerName(meeting, id)}`} autoFocus list="participant-names" value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder="Confirm a name" />
    <button className="cl-icon" aria-label="Confirm speaker name"><Check size={15} /></button><button type="button" className="cl-icon" aria-label="Cancel naming" onClick={() => setEditing(false)}><X size={15} /></button>
  </form> : <button className="cl-speaker cl-them cl-name" title="Name this speaker" onClick={() => { setName(meeting.names[id] || ''); setEditing(true); }}>{speakerName(meeting, id)} <span>↗</span></button>;
}
function Meter({ label, value, remote = false }: { label: string; value: number; remote?: boolean }) {
  return <div className="cl-meter">{remote ? <Monitor size={14} /> : <Mic size={14} />}<span>{label}</span><div className="cl-meter-track"><i style={{ width: `${Math.min(100, Math.sqrt(value) * 230)}%` }} /></div></div>;
}
export default function CloudWorkspace() {
  const calendar=useCalendar();const [calendarOpen,setCalendarOpen]=useState(false);
  const [archiveOpen,setArchiveOpen]=useState(false);
  const [meeting, setMeeting] = useState<Meeting | null>(null); const selected = useRef<string | null>(null);
  const [history, setHistory] = useState<History[]>([]);
  const [recent, setRecent] = useState<History[]>([]); const [keys, setKeys] = useState<KeyStatus | null>(null);
  const [connections, setConnections] = useState(false); const [title, setTitle] = useState(''); const [participants, setParticipants] = useState('');
  const [microphone, setMicrophone] = useState(''); const [devices, setDevices] = useState<{ name: string; device_type: string }[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const meetingsButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const subscription = listen<{id: string; copied: boolean; content: string}>('cloud-shared', ({payload}) => {
      if (payload.id === selected.current && payload.copied && payload.content === 'transcript') {
        setNotice('Transcript copied.');
      }
    });
    return () => { void subscription.then(off => off()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [levels, setLevels] = useState({ me: 0, remote: 0, duration: 0 }); const [follow, setFollow] = useState(true);
  const [viewOpen,setViewOpen]=useState(false); const [mergeOpen,setMergeOpen]=useState(false);
  const openPopover=useRef<string|null>(null);openPopover.current=mergeOpen?'speakers':viewOpen?'view':null;
  const [outlineState,setOutlineState]=useState<OutlineState>(emptyOutline);
  const [outlineReady,setOutlineReady]=useState(false);
  const noteText=meeting?.notes || meeting?.notes_draft || '';
  const noteDocument=useMemo(()=>outlineDocument(noteText,outlineState),[noteText,outlineState]);
  useEffect(()=>{
    let disposed=false;let off:UnlistenFn|undefined;setOutlineReady(false);setOutlineState(emptyOutline);
    if(!meeting)return;
    const id=meeting.id;
    void (async()=>{
      off=await listen<{id:string;state:OutlineState}>('cloud-outline',({payload})=>{if(!disposed&&payload.id===id)setOutlineState(payload.state);});
      if(disposed){off();return;}
      const state=await invoke<OutlineState>('cloud_outline',{id});
      if(!disposed){setOutlineState(state);setOutlineReady(true);}
    })().catch(e=>{if(!disposed)setError(message(e));});
    return()=>{disposed=true;off?.();};
  },[meeting?.id]);
  function validateOutline(id:unknown,change:Record<string,unknown>){
    if(!meeting||id!==meeting.id||!outlineReady)throw new Error('Open this recording and wait for its outline to load.');
    if(change.operation==='set'&&!noteDocument.nodes.some(n=>n.id===change.node_id))throw new Error('Outline section changed. Read the outline and retry.');
  }
  async function changeOutline(change:Record<string,unknown>){
    const id=meeting?.id;validateOutline(id,change);
    const state=await invoke<OutlineState>('cloud_outline_update',{id,change});
    if(selected.current===id)setOutlineState(state);return state;
  }
  const outlineAction=(change:Record<string,unknown>)=>void changeOutline(change).catch(e=>setError(message(e)));
  const [query,setQuery]=useState(''); const [trash,setTrash]=useState(false);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [prefs,setPrefs]=useState<Preferences>(defaults);const chatOpen=prefs.chat_visible;
  const [mergeSources,setMergeSources]=useState<string[]>([]);const [mergeTarget,setMergeTarget]=useState('');
  async function configure(patch:Partial<Preferences>){try{setPrefs(await invoke<Preferences>('cloud_preferences_update',{patch}));}catch(e){setError(message(e));}}
  const chatDraft = useChatDraft(meeting && !meeting.deleted_at ? meeting.id : null);
  const sideButtons = useRef<Partial<Record<'archive'|'calendar'|'chat',HTMLButtonElement|null>>>({});
  async function showSide(panel: 'archive' | 'calendar' | 'chat' | 'none', closeDrawer = panel !== 'none') {
    const patch: Partial<Preferences> = {chat_visible: panel === 'chat'};
    if (closeDrawer) patch.sidebar_visible = false;
    const next = await invoke<Preferences>('cloud_preferences_update', {patch});
    setPrefs(next);
    setArchiveOpen(panel === 'archive');
    setCalendarOpen(panel === 'calendar');
  }
  async function revealMeeting() {
    if (prefs.sidebar_visible || archiveOpen || calendarOpen || chatOpen) await showSide('none', true);
  }
  const visitSide = (panel: Parameters<typeof showSide>[0]) => void showSide(panel).catch(e => setError(message(e)));
  function leaveSide(panel: 'archive'|'calendar'|'chat') {
    visitSide('none');
    sideButtons.current[panel]?.focus();
  }
  useEffect(()=>{let disposed=false;let off:UnlistenFn|undefined;void listen<Preferences>('cloud-preferences',({payload})=>setPrefs(payload)).then(f=>{if(disposed)f();else off=f;});void invoke<Preferences>('cloud_preferences').then(p=>{if(!disposed)setPrefs(p);}).catch(e=>setError(message(e)));return()=>{disposed=true;off?.();};},[]);
  const [editor,setEditor]=useState<Edit | null>(null); const [sharing,setSharing]=useState(false);
  const [playback,setPlayback]=useState(emptyPlayback); const player=useRef<PlaybackController | null>(null);
  useEffect(()=>{const audio=new Audio();player.current=new PlaybackController(audio,(id,channel)=>invoke('cloud_audio',{id,channel,playback:true}),convertFileSrc,setPlayback,(id,ticket)=>void emit('cloud-playback-released',[id,ticket]));return()=>{player.current?.close();player.current=null;};},[]);
  useEffect(()=>{player.current?.observeRecording(meeting?.id??null,meeting?.edit_version??0);},[meeting?.id,meeting?.edit_version]);
  async function play(request: PlaybackRequest) { if(selected.current!==request.id) await open(request.id); if(!player.current) throw new Error('Playback is unavailable.'); if (player.current.state.id !== request.id) setFollow(true); await player.current.set(request); }
  async function performEdit(edit: Edit) { if(meeting) await action(async()=>{const m=await editMeeting(meeting,edit);setMeeting(m);void refreshHistory();}); }

  const historyRequest=useRef(0);
  const refreshHistory = useCallback(async () => {
    const request = ++historyRequest.current;
    try {
      const list = (trash: boolean, query: string) => invoke<{items: History[]}>('cloud_library', {trash, query});
      const visible = list(trash, query);
      const [filtered, latest] = await Promise.all([
        visible, (trash || query) && selected.current === null ? list(false, '') : visible,
      ]);
      if (request !== historyRequest.current) return;
      setHistory(filtered.items);
      if ((!trash && !query) || latest !== filtered) setRecent(latest.items.slice(0, 4));
    } catch (e) { if (request === historyRequest.current) setError(message(e)); }
  }, [trash,query]);
  useEffect(()=>{void refreshHistory();},[refreshHistory]);
  const refreshRef=useRef(refreshHistory); refreshRef.current=refreshHistory;
  useEffect(() => {
    let disposed = false; const off: UnlistenFn[] = [];
    async function initialize() {
      // Subscribe before loading: reloading the window cannot miss a completed turn.
      const a = await listen<Meeting>('cloud-meeting', ({ payload }) => {
        if (selected.current === payload.id || isActive(payload)) {
          if (selected.current !== payload.id) {
            setLevels({ me: 0, remote: 0, duration: payload.duration });
            setFollow(true);
          }
          selected.current = payload.id;
          setMeeting(payload);
        }
        if (!isActive(payload) && payload.status !== 'processing') void refreshRef.current();
      }); if (disposed) { a(); return; } off.push(a);
      const b = await listen<{ id: string; me: number; remote: number; duration: number }>('cloud-levels', ({ payload }) => { if (selected.current === payload.id) setLevels(payload); }); if (disposed) { b(); return; } off.push(b);
      const [s, current] = await Promise.all([invoke<KeyStatus>('cloud_key_status'), invoke<Meeting | null>('cloud_current')]);
      if (disposed) return;
      setKeys(s); if (current) { selected.current = current.id; setMeeting(current); }
      setConnections(new URLSearchParams(window.location.search).has('connections') || !s.assemblyai || !s.openai);
      void refreshHistory();
      invoke<{ name: string; device_type: string }[]>('get_audio_devices').then(d => { if (!disposed) setDevices(d.filter(v => v.device_type === 'Input')); }).catch(() => {});
    }
    initialize().catch(e => { if (!disposed) setError(message(e)); });
    return () => { disposed = true; off.forEach(f => f()); };
  }, []);
  const rows = useMemo(()=>meeting ? transcriptRows(meeting) : [],[meeting?.turns,meeting?.speaker_aliases]);
  function editSpeakerGroup(group: SpeakerGroup) {
    setEditor({kind:'speaker_turn', group_id:group.id, paragraphs:group.paragraphs.map(p => ({id:p.id,...paragraphSelection(p)}))});
  }
  const groups = useMemo(()=>transcriptGroups(rows),[rows]);
  const timeline = useMemo(() => playbackTimeline(groups), [groups]);
  const listening = !!meeting && playback.id === meeting.id && (playback.status === 'playing' || playback.status === 'paused');
  const passage = listening ? currentPassage(timeline, playback.position, playback.channel, meeting?.redactions) : null;
  async function action(work: () => Promise<unknown>) { setBusy(true); setError(''); try { await work(); } catch (e) { setError(message(e)); } finally { setBusy(false); } }
  async function start(quick = false) {

    player.current?.close();
    await action(async () => {
      const m = await invoke<Meeting>('cloud_start', { title: quick ? '' : title, participants: quick ? [] : participants.split(/[,\n]/).map(s => s.trim()).filter(Boolean), microphone: microphone || null });
      selected.current = m.id; setMeeting(m); setLevels({ me: 0, remote: 0, duration: 0 }); setFollow(true); void refreshHistory();
      // Fetch the authoritative state in case native startup already published a newer event.
      setMeeting(await invoke<Meeting>('cloud_get', { id: m.id }));
      await revealMeeting();
    });
  }
  async function open(id: string) {
    const next = await invoke<Meeting>('cloud_get', {id});
    if (selected.current !== id) player.current?.close();
    setEditor(null); setSharing(false); selected.current = id; setMeeting(next);
    setLevels({me:0, remote:0, duration:next.duration}); setFollow(isActive(next));
  }
  async function rename(speaker: string, name: string) {
    try { await invoke('cloud_rename_speaker', { id: meeting!.id, speaker, name }); } catch (e) { setError(message(e)); throw e; }
  }
  const active = isActive(meeting);
  const working = active || meeting?.status === "processing";
  const [speakerFocus, setSpeakerFocus] = useState<(SpeakerFocus & { meetingId: string }) | null>(null);
  const speakerOptions = meeting
    ? [...new Set(groups.map(group => group.speaker))].filter(id => !pending(id)).map(id => ({ id, name: speakerName(meeting, id) }))
    : [];
  const focus = speakerFocus && speakerFocus.meetingId === meeting?.id && speakerOptions.some(option => option.id === speakerFocus.speaker)
    ? speakerFocus : { speaker: '', anchor: null };
  const utterances = useMemo(() => speakerUtterances(groups, focus.speaker), [groups, focus.speaker]);
  const position = utterances.findIndex(row => row.id === focus.anchor) + 1;
  function selectSpeaker(speaker: string) {
    if (!meeting || (speaker && !speakerOptions.some(option => option.id === speaker))) {
      throw new Error('Choose a speaker with turns in this recording.');
    }
    setSpeakerFocus(speaker ? { meetingId: meeting.id, speaker, anchor: null } : null);
    return { speaker_id: speaker || null, anchor: null, position: 0, count: speakerUtterances(groups, speaker).length };
  }
  function moveSpeaker(direction: 'previous' | 'next') {
    const row = stepSpeaker(utterances, focus.anchor, direction);
    if (!meeting || !row) throw new Error('There are no more turns in that direction.');
    setFollow(false);
    setSpeakerFocus({ meetingId: meeting.id, speaker: focus.speaker, anchor: row.id });
    return { speaker_id: focus.speaker, anchor: row.id, position: utterances.indexOf(row) + 1, count: utterances.length, start: row.start };
  }

  async function recordingHome() {
    if (active || busy) throw new Error('Finish the current operation before opening recording home.');
    await revealMeeting();
    player.current?.close(); setEditor(null); setSharing(false); selected.current = null;
    setMeeting(null); setTitle(''); setParticipants(''); setError('');
    void refreshHistory();
  }
  const speakers = meeting ? Array.from(new Set(rows.map(r => r.speaker))).filter(id => id !== 'me' && !pending(id)) : [];
  useCloudAgentBridge({
    view: { selected_id: meeting?.id ?? null, follow, connections_open: connections,
      draft: { title, participants: participants.split(/[,\n]/).map(s => s.trim()).filter(Boolean), microphone }, playback: {...playback, current_passage: passage}, workspace:{query,trash,preferences:prefs,panel:settingsOpen?'settings':sharing?'share':editor?.kind??(viewOpen?'view':mergeOpen?'speakers':archiveOpen?'archive':calendarOpen?'calendar':chatOpen?'chat':'none'),editor,outline:{meeting_id:meeting?.id??null,ready:outlineReady,state:outlineState,nodes:noteDocument.nodes},transcript:{groups:groups.length,speaker_focus:{speaker_id:focus.speaker||null,anchor:focus.anchor,position,count:utterances.length}}} },
    busy,
    open: async id => { await open(id); await revealMeeting(); },
    newMeeting: recordingHome,
    prepare: async draft => {
      await revealMeeting();
      player.current?.close();setEditor(null);setSharing(false); selected.current = null; setMeeting(null); setError('');
      void refreshHistory();
      if (draft.title !== undefined) setTitle(draft.title);
      if (draft.participants !== undefined) setParticipants(draft.participants.join(', '));
      if (draft.microphone !== undefined) setMicrophone(draft.microphone);
    },
    setFollow, setConnections,
    dismiss: target => target === 'error' ? setError('') : setNotice(''),
    copied: () => setNotice('Copied notes and transcript. A Markdown copy is saved in the meeting folder.'),
    keysChanged: setKeys, playback: play, closePlayback: ()=>player.current?.close(),
    chatDraft: async request => {
      const current = chatDraft.read();
      if (request.action === 'draft') return current;
      if (editor || sharing || settingsOpen || connections) throw new Error('Close the open dialog before preparing a question.');
      const revision = String(request.expected_revision);
      if (revision !== current.revision) throw new Error('The question changed. Read the current draft and retry.');
      const scope = request.meeting_id == null ? null : String(request.meeting_id);
      if (scope && (!meeting || meeting.deleted_at || scope !== meeting.id)) throw new Error('Open that recording before scoping the question to it.');
      await showSide('chat');
      return chatDraft.replace(request.question as string, scope, revision);
    },
    workspace: async request=>{
      if (request.action === 'focus_speaker' || request.action === 'jump_speaker') {
        if (!meeting || request.id !== meeting.id || !prefs.transcript_visible) throw new Error('Open this recording and show its transcript first.');
        if (request.action === 'focus_speaker') return selectSpeaker(String(request.speaker_id));
        if (request.direction !== 'previous' && request.direction !== 'next') throw new Error('Choose previous or next.');
        return moveSpeaker(request.direction);
      }

      if (request.action === 'speaker_changes') {
        const target = groups.find(g => g.id === request.group_id);
        if (!meeting || meeting.id !== request.id || working || meeting.deleted_at || !target) throw new Error('Open the saved speaker turn first.');
        return {changes:speakerChanges(target, request.changes as {paragraph_id:string; text:string}[])};
      }
      if(['outline','transcript','outline_validate'].includes(String(request.action))){
        if(!meeting||request.id!==meeting.id)throw new Error('Open the requested recording first.');
        if(request.action==='transcript')return {meeting_id:meeting.id,...transcriptPage(groups,Number(request.offset??0),Number(request.limit??50))};
        if(request.action==='outline_validate'){validateOutline(request.id,request.change as Record<string,unknown>);return {ok:true};}
        return {meeting_id:meeting.id,ready:outlineReady,state:outlineState,nodes:noteDocument.nodes};
      }
      const panel=request.panel as string | undefined;
      if(panel && !['none','calendar','archive','settings','chat','view','speakers'].includes(panel) && (!meeting || (working && panel!=='details') || meeting.deleted_at)) throw new Error('Open a saved recording first.');
      const paragraph = panel === 'paragraph' ? groups.flatMap(g => g.paragraphs).find(p => p.id === request.paragraph_id) : null;
      const group = request.group_id === undefined ? undefined : groups.find(g => g.id === request.group_id);
      if ((panel === 'speaker_turn' || (panel === 'redact' && request.group_id !== undefined)) && !group) throw new Error('Speaker turn not found.');
      if (panel === 'paragraph' && !paragraph) throw new Error('Transcript paragraph not found.');
      if(panel==='transcript' && !meeting?.turns[String(request.turn_id)]) throw new Error('Transcript turn not found.');
      if(request.query!==undefined)setQuery(String(request.query));if(request.trash!==undefined)setTrash(request.trash===true);
      if(panel==='speakers'&&!meeting)throw new Error('Open a recording first.');
      if(panel!==undefined){await showSide(panel==='archive'||panel==='calendar'||panel==='chat'?panel:'none');setViewOpen(panel==='view');setMergeOpen(panel==='speakers');setSettingsOpen(panel==='settings');setSharing(panel==='share');setEditor(null);
        if(meeting){if(panel==='speaker_turn' && group) editSpeakerGroup(group);if(paragraph){const {parts,text}=paragraphSelection(paragraph);setEditor({kind:'paragraph',parts,text});}if(panel==='details')setEditor({kind:'details',title:meeting.title,participants:meeting.participants});if(panel==='notes')setEditor({kind:'notes',text:meeting.notes});if(panel==='redact' && group)setEditor({kind:'redact',start:group.start,end:Math.min(meeting.duration,group.end)});else if(['trim','redact'].includes(panel))setEditor({kind:panel,start:meeting.trim_start??0,end:meeting.trim_end??meeting.duration});if(panel==='transcript'){const turn=meeting.turns[String(request.turn_id)];if(!turn)throw new Error('Transcript turn not found.');setEditor({kind:'transcript',turn_id:turn.id,text:turn.text});}}
      }
    },
  });
  const recordingControls = <RecordingControls
    status={meeting?.status}
    elapsed={Math.max(levels.duration,meeting?.duration ?? 0)}
    busy={busy || (!meeting && !keys)}
    start={() => void start(!!meeting)}
    pause={paused => void action(() => invoke('cloud_pause', { paused, expectedId: meeting?.id }))}
    stop={() => void action(() => invoke('cloud_stop', { expectedId: meeting?.id }))}
  />;
  function closeMeetings() {
    void configure({sidebar_visible:false});
    meetingsButton.current?.focus();
  }
  return <div className="cl-app cl-shell" onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing ||
      (event.target as HTMLElement).closest('dialog,[data-radix-popper-content-wrapper]')) return;
    if (prefs.sidebar_visible) closeMeetings();
    else if (archiveOpen) leaveSide('archive');
    else if (calendarOpen) leaveSide('calendar');
    else if (chatOpen) leaveSide('chat');
  }}>
      <header className="cl-workspace-bar"><button type="button" className="cl-home" aria-label="Recording home"
        disabled={active || busy} onClick={()=>void recordingHome().catch(e=>setError(message(e)))}><img className="cl-logo" src="/logo.png" alt="PartyLine" /></button>
        {recordingControls}
        <nav className="cl-destinations" aria-label="Workspace">
        <button type="button" ref={meetingsButton} className="cl-button cl-quiet" aria-expanded={prefs.sidebar_visible}
          aria-controls="cl-meetings-drawer" onClick={() => void configure({sidebar_visible:!prefs.sidebar_visible})}>
          <PanelLeft size={16}/>Meetings
        </button>
        <button ref={el=>{sideButtons.current.archive=el;}} className="cl-button cl-quiet" aria-pressed={archiveOpen} onClick={()=>visitSide(archiveOpen?'none':'archive')}><Archive size={16}/>Archive</button>
        <button ref={el=>{sideButtons.current.calendar=el;}} className="cl-button cl-quiet" aria-pressed={calendarOpen} onClick={()=>visitSide(calendarOpen?'none':'calendar')}><CalendarDays size={16}/>Calendar</button>
        <Popover.Root open={viewOpen} onOpenChange={setViewOpen}><Popover.Trigger asChild><button className="cl-button cl-quiet"><PanelsTopLeft size={16}/>View<ChevronDown size={12}/></button></Popover.Trigger><Popover.Content className="cl-popover" align="end" sideOffset={8} aria-label="Workspace layout" onCloseAutoFocus={e=>{if(openPopover.current==='speakers')e.preventDefault();}}>
          <h3>Workspace</h3>{([['transcript_visible','Transcript'],['notes_visible','Notes']] as const).map(([key,label])=><label className="cl-check" key={key}><input type="checkbox" checked={prefs[key]} onChange={()=>void configure({[key]:!prefs[key]})}/>{label}</label>)}
          <label className="cl-check"><input type="checkbox" checked={prefs.pin_transcript} onChange={()=>void configure({pin_transcript:!prefs.pin_transcript})}/>Scroll panels independently</label>
          <button className="cl-text-button" onClick={()=>{void configure({sidebar_width:defaults.sidebar_width,transcript_percent:defaults.transcript_percent,chat_width:defaults.chat_width,sidebar_visible:defaults.sidebar_visible,transcript_visible:true,notes_visible:true,pin_transcript:true});setViewOpen(false);}}>Reset layout</button>
        </Popover.Content></Popover.Root>
        <button ref={el=>{sideButtons.current.chat=el;}} className={`cl-button cl-quiet ${chatOpen?'enabled':''}`} aria-pressed={chatOpen} onClick={()=>visitSide(chatOpen?'none':'chat')}><MessageCircle size={16}/>Ask</button>
        <button className="cl-icon cl-global-settings" aria-label="Settings" title="Settings" onClick={()=>setSettingsOpen(true)}><Settings2 size={17}/></button>
        </nav>
      </header>
    <div className="cl-workspace-body">
      {notice && <div className="cl-banner cl-success" role="status">{notice}<button className="cl-icon" aria-label="Dismiss notice" onClick={() => setNotice('')}><X size={16} /></button></div>}
    {prefs.sidebar_visible && <><div className="cl-drawer-shade" aria-hidden="true" onClick={closeMeetings}/><div className="cl-meetings-drawer" id="cl-meetings-drawer">
      <aside className="cl-sidebar" aria-label="Meetings" style={{width:prefs.sidebar_width}}>
      <div className="cl-meetings-heading"><h2>Meetings</h2><button type="button" className="cl-icon" aria-label="Close meetings" onClick={closeMeetings}><X size={16}/></button></div>
      {error && prefs.sidebar_visible && <div className="cl-banner cl-error" role="alert">{error}<button className="cl-icon" aria-label="Dismiss error" onClick={() => setError('')}><X size={16} /></button></div>}
      <div className="cl-library-filter"><Search size={15} aria-hidden="true"/><input autoFocus maxLength={500} aria-label="Search recordings" placeholder="Search recordings" value={query} onChange={e=>setQuery(e.target.value)}/></div><nav className="cl-history" aria-label="Saved meetings">{history.map(h => <button key={h.id} aria-current={meeting?.id === h.id ? 'page' : undefined} className={meeting?.id === h.id ? 'selected' : ''} disabled={active && meeting?.id !== h.id} onClick={() => void open(h.id).then(async () => { await revealMeeting(); meetingsButton.current?.focus(); }).catch(e => setError(message(e)))}><strong>{h.title}</strong><span>{new Date(h.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}{['recording', 'paused', 'connecting', 'finishing'].includes(h.status) ? ' · Live' : ''}</span></button>)}{!history.length && <p className="cl-muted">{query ? 'No matching recordings.' : trash ? 'Trash is empty.' : 'Your meetings will appear here.'}</p>}</nav>
      <button type="button" className="cl-button cl-quiet cl-trash-filter" aria-pressed={trash} onClick={()=>setTrash(v=>!v)}><Trash2 size={15}/>{trash?'Back to recordings':'Trash'}</button>
      </aside><ResizeDivider label="Meetings drawer width" value={prefs.sidebar_width} min={150} max={400} preview={sidebar_width=>setPrefs(p=>({...p,sidebar_width}))} change={sidebar_width=>void configure({sidebar_width})}/></div></>}
    <div className="cl-reading-area" ref={node => { if (node) node.inert = prefs.sidebar_visible; }}>
    <main className={`cl-main ${prefs.pin_transcript?'':'cl-unpinned'}`}>
      {error && !prefs.sidebar_visible && <div className="cl-banner cl-error" role="alert">{error}<button className="cl-icon" aria-label="Dismiss error" onClick={() => setError('')}><X size={16} /></button></div>}
      <CalendarPrompt state={calendar.state} active={active} start={()=>void start(true)} open={()=>visitSide('calendar')} busy={busy}/>
      {!meeting ? <QuickStart recent={recent} open={id=>void action(()=>open(id))} title={title} participants={participants.split(/[,\n]/).map(s=>s.trim()).filter(Boolean)} microphone={microphone} devices={devices} selectMicrophone={setMicrophone} connections={()=>setConnections(true)}/> : <>
        <header className="cl-toolbar">
          <h1>{working && !meeting.deleted_at ? <button className="cl-title-edit" aria-label="Edit meeting details" onClick={() => setEditor({kind:'details',title:meeting.title,participants:meeting.participants})}>{meeting.title}<Pencil size={15}/></button> : meeting.title}</h1>
          {!active && <RecordingActionBar key={meeting.id} meeting={meeting} working={working} busy={busy}
            elapsed={active ? Math.max(levels.duration, meeting.duration) : meeting.duration}
            actions={{
              edit: setEditor,
              perform: edit => void performEdit(edit),
              play: position => void play({id:meeting.id,position,playing:true}).catch(e => setError(message(e))),
              share: () => setSharing(true),
              startBackup: () => void action(() => invoke('cloud_backup_start',{id:meeting.id})),
              startRecovery: channel => void action(() => invoke('cloud_recovery_start',{
                id:meeting.id,channel,expectedVersion:meeting.edit_version??0
              })),
              cancelRecovery: () => void action(() => invoke('cloud_recovery_cancel',{id:meeting.id})),
            }}/>}
        </header>
        {meeting.errors.length > 0 && <details className="cl-warning"><summary>{meeting.errors[meeting.errors.length - 1]}</summary>{meeting.errors.slice(0,-1).map(e => <p key={e}>{e}</p>)}</details>}
        {speakers.length > 0 && <div className="cl-speakers"><span>Speakers</span><div className="cl-speaker-chips">{speakers.map(id => <Speaker key={id} meeting={meeting} id={id} rename={rename} />)}</div>
          <Popover.Root open={mergeOpen} onOpenChange={setMergeOpen}><Popover.Trigger asChild><button className="cl-icon" aria-label="Manage speakers"><Users size={16}/></button></Popover.Trigger><Popover.Content className="cl-popover cl-speaker-popover" align="end" sideOffset={8} aria-label="Merge speakers" onCloseAutoFocus={e=>{if(openPopover.current==='view')e.preventDefault();}}><h3>Merge speakers</h3><p className="cl-field-hint">Choose entries that belong to the same person.</p><div className="cl-merge-options">{speakers.map(id=><label className="cl-check" key={id}><input type="checkbox" checked={mergeSources.includes(id)} onChange={e=>{setMergeSources(old=>e.target.checked?[...old,id]:old.filter(s=>s!==id));if(mergeTarget===id)setMergeTarget('');}}/>{speakerName(meeting,id)}</label>)}</div><label>Keep this identity<select aria-label="Merge destination" value={mergeTarget} onChange={e=>setMergeTarget(e.target.value)}><option value="">Choose a speaker</option>{['me',...speakers].filter(id=>!mergeSources.includes(id)).map(id=><option key={id} value={id}>{speakerName(meeting,id)}</option>)}</select></label><button className="cl-button cl-primary" disabled={!mergeSources.length||!mergeTarget||mergeSources.includes(mergeTarget)||busy} onClick={()=>void action(async()=>{await invoke('cloud_merge_speakers',{id:meeting.id,sources:mergeSources,target:mergeTarget,expectedVersion:meeting.speaker_edit_version??0});setMergeSources([]);setMergeTarget('');setMergeOpen(false);})}>Merge speakers</button></Popover.Content></Popover.Root>
          {meeting.previous_aliases&&<button className="cl-text-button" onClick={()=>void action(()=>invoke('cloud_undo_speaker_merge',{id:meeting.id,expectedVersion:meeting.speaker_edit_version??0}))}>Undo merge</button>}
        </div>}
        <datalist id="participant-names">{meeting.participants.map((p, i) => <option key={i} value={p} />)}</datalist>
        <div className="cl-panels" style={{gridTemplateColumns:prefs.transcript_visible&&prefs.notes_visible?`minmax(0,${prefs.transcript_percent}fr) 7px minmax(0,${100-prefs.transcript_percent}fr)`:'1fr'}}>{prefs.transcript_visible && <TranscriptPane
          meeting={meeting} groups={groups} active={active} working={working}
          navigation={{focus,speakers:speakerOptions,count:utterances.length,position,select:selectSpeaker,move:moveSpeaker}}
          listening={listening} playingId={passage?.id} independent={prefs.pin_transcript} follow={follow} setFollow={setFollow}
          play={position => void play({id:meeting.id,position,playing:true}).catch(e => setError(message(e)))}
          edit={editSpeakerGroup}
          redact={row => setEditor({kind:'redact',start:row.start,end:Math.min(meeting.duration,row.end)})}
          copying={busy}
          copy={() => void action(async () => {
            await invoke('cloud_share', {id:meeting.id, content:'transcript', format:'markdown', clipboard:true});
          })}
        />}
        {prefs.transcript_visible&&prefs.notes_visible&&<ResizeDivider label="Transcript column width" percent value={prefs.transcript_percent} min={20} max={80} preview={transcript_percent=>setPrefs(p=>({...p,transcript_percent}))} change={transcript_percent=>void configure({transcript_percent})}/>}
        {prefs.notes_visible && <section className="cl-panel cl-notes-panel"><div className="cl-panel-heading"><h2>Notes</h2><div className="cl-actions"><button className="cl-icon" aria-label="Collapse all notes" title="Collapse all" disabled={!outlineReady||!noteDocument.nodes.length} onClick={()=>outlineAction({operation:'collapse_all'})}><ChevronsDownUp size={15}/></button><button className="cl-icon" aria-label="Expand all notes" title="Expand all" disabled={!outlineReady||!noteDocument.nodes.length} onClick={()=>outlineAction({operation:'expand_all'})}><ChevronsUpDown size={15}/></button>{!working && !meeting.deleted_at && <button className="cl-text-button" onClick={()=>setEditor({kind:"notes",text:meeting.notes})}>Edit notes</button>}{['updating','finalizing'].includes(meeting.notes_status) && <span className="cl-updating"><Loader2 size={13} className="cl-spin" />{meeting.notes_status === 'finalizing' ? 'Finalizing' : 'Updating'}</span>}<button className="cl-icon" title="Refresh notes" aria-label="Refresh notes" disabled={!rows.length || ['updating','finalizing'].includes(meeting.notes_status)} onClick={() => void action(() => invoke('cloud_refresh_notes', { id: meeting.id }))}><RefreshCw size={15} /></button><button className="cl-icon" title="Copy notes" aria-label="Copy notes" disabled={!meeting.notes || !!meeting.notes_need_review || !!meeting.deleted_at} onClick={() => void action(async () => { await invoke('cloud_share', { id: meeting.id, content: 'notes', format: 'markdown', clipboard: true }); setNotice('Copied notes.'); })}><Copy size={15} /></button></div></div>
          <div className="cl-notes-meta">
            <span>{['updating', 'finalizing'].includes(meeting.notes_status) ? (meeting.notes_progress ?? 'Updating notes…') : active ? 'Live notes' : meeting.notes_need_review ? 'Review needed' : meeting.notes ? 'Saved notes' : 'No notes yet'}</span>
            <Popover.Root>
              <Popover.Trigger className="cl-text-button" aria-label="Notes settings">
                {!active ? 'Notes settings' : prefs.notes_seconds === 0 ? 'Manual' : `Every ${refreshIntervalLabel(prefs.notes_seconds)}`}<ChevronDown size={12}/>
              </Popover.Trigger>
              <Popover.Content className="cl-popover cl-notes-settings" align="end" sideOffset={6}>
                <label className="cl-refresh">
                  Refresh notes: {refreshIntervalLabel(prefs.notes_seconds)}
                  <input type="range" aria-label="Notes refresh interval" aria-valuetext={refreshIntervalLabel(prefs.notes_seconds)}
                    min={0} max={refreshRates.length - 1} step={1} value={refreshRates.indexOf(prefs.notes_seconds)}
                    onChange={e => void configure({notes_seconds: refreshRates[Number(e.target.value)]})}/>
                </label>
                <label className="cl-refresh">
                  Summary length: <span className="cl-length-label">{notesStyles[prefs.notes_length].label}</span>
                  <input type="range" aria-label="Summary length" aria-valuetext={notesStyles[prefs.notes_length].label} aria-describedby="cl-notes-style-detail"
                    min={0} max={notesLengths.length - 1} step={1} value={notesLengths.indexOf(prefs.notes_length)}
                    onChange={e => void configure({notes_length: notesLengths[Number(e.target.value)]})}/>
                </label>
                <p id="cl-notes-style-detail" className="cl-field-hint">{notesStyles[prefs.notes_length].detail}</p>
              </Popover.Content>
            </Popover.Root>
          </div>
          <NotesScroll key={meeting.id} version={noteText}>{meeting.notes_need_review && <p className="cl-error">Notes need refresh or review before sharing after your edits.</p>}{meeting.notes_error && <p className="cl-error" role="alert">{meeting.notes_error}</p>}{!meeting.notes && !meeting.notes_draft ? <div className="cl-empty"><p>{active ? 'Waiting for the first notes.' : rows.length ? 'Refresh notes to summarize this transcript.' : 'Notes need a transcript.'}</p>{active && <span>{prefs.notes_seconds === 0 ? 'Use Refresh notes when there is a transcript.' : 'Notes start after the first completed turn.'}</span>}</div> : <NotesOutline sections={noteDocument.sections} state={outlineState} toggle={(node_id,expanded)=>outlineAction({operation:"set",node_id,expanded})}/>}{!active && meeting.notes_revision < meeting.revision && <p className="cl-field-hint">Speaker labels or text changed. Refresh notes to update them.</p>}</NotesScroll>
        </section>}{!prefs.transcript_visible&&!prefs.notes_visible&&<div className="cl-empty"><p>Choose Transcript or Notes in View.</p></div>}</div>
        <PlaybackBar microphoneLabel={speakerName(meeting, 'me')} state={playback} set={play} close={()=>player.current?.close()}/>
        {active && <div className="cl-sourcebar"><Meter label={speakerName(meeting, 'me')} value={meeting.status === 'recording' ? levels.me : 0} /><Meter label="Mac audio" value={meeting.status === 'recording' ? levels.remote : 0} remote /><div className="cl-input-status">
            {meeting.capture && <span>Local audio saved to {stamp(meeting.capture.durable_seconds)}</span>}
            {Object.values(meeting.connection).some(v => v !== 'Connected' && v !== 'Stopped') && <span>{Object.entries(meeting.connection).map(([k,v]) => `${k === 'me' ? 'Mic' : 'Mac'}: ${v}`).join(' · ')}</span>}
            {meeting.recovery_needed && <span>Transcript needs recovery</span>}
          </div></div>}
      </>}
    </main>{archiveOpen&&<ArchivePane active={active} close={()=>leaveSide('archive')} open={open}
      play={(id,position)=>play({id,position,playing:true})}/>}
      {calendarOpen&&<CalendarPanel state={calendar.state} loadError={calendar.error} meeting={meeting} close={()=>leaveSide('calendar')} changed={m=>{setMeeting(m);void refreshHistory();}}/>}{chatOpen&&<ResizeDivider label="Chat width" reverse value={prefs.chat_width} min={280} max={700} preview={chat_width=>setPrefs(p=>({...p,chat_width}))} change={chat_width=>void configure({chat_width})}/>}
      {chatOpen&&<aside className="cl-chat-container" style={{width:prefs.chat_width}}><LibraryChat meeting={meeting} play={play} draftState={chatDraft} close={()=>leaveSide('chat')}/></aside>}
    </div></div>
    {settingsOpen && <LibrarySettings connections={()=>setConnections(true)} connected={!!(keys?.assemblyai && keys.openai)} close={()=>setSettingsOpen(false)}/>} {meeting && editor && <EditDialog key={`${meeting.id}:${editor.kind}:${(editor.kind==='paragraph' ? JSON.stringify(editor.parts) : String(editor.group_id??editor.turn_id??''))}`} meeting={meeting} edit={editor} close={()=>setEditor(null)} saved={m=>{setMeeting(m);void refreshHistory();}}/>}{meeting && sharing && <ShareDialog meeting={meeting} close={()=>setSharing(false)}/>} {connections && <Connections close={() => setConnections(false)} changed={setKeys} />}
  </div>;
}
