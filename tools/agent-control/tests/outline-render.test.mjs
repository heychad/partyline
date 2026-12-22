import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire,registerHooks} from 'node:module';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const require=createRequire(new URL('../../../frontend/package.json',import.meta.url));
const ts=require('typescript');
registerHooks({
 resolve(specifier,context,next){
  if(specifier.startsWith('.') && !/\.(mjs|js|ts|tsx)$/.test(specifier)){
   for(const extension of ['.ts','.tsx']){const url=new URL(specifier+extension,context.parentURL);if(existsSync(url))return next(url.href,context);}
  }return next(specifier,context);
 },
 load(url,context,next){if(url.endsWith('.tsx'))return {format:'module',shortCircuit:true,source:ts.transpileModule(readFileSync(fileURLToPath(url),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText};return next(url,context);}
});
const React=require('react');const {renderToStaticMarkup}=require('react-dom/server');
const {default:NotesOutline}=await import('../../../frontend/src/components/cloud/NotesOutline.tsx');
const {outlineDocument,emptyOutline}=await import('../../../frontend/src/components/cloud/outline.ts');
test('nested outline renders exactly the same identifiable controls the agent reads, without parent bullets',()=>{
 const doc=outlineDocument('## Plan\n- Launch\n  - Test\n  - Document\n- Share',emptyOutline);
 const html=renderToStaticMarkup(React.createElement(NotesOutline,{sections:doc.sections,state:emptyOutline,toggle:()=>{}}));
 assert.match(html,/class="cl-outline-parent"/);
 for(const node of doc.nodes)assert.ok(html.includes(`data-outline-id="${node.id}"`),node.id);
 assert.equal((html.match(/<details/g)||[]).length,doc.nodes.length);
 const state={default_collapsed:true,overrides:{}};
 const collapsed=renderToStaticMarkup(React.createElement(NotesOutline,{sections:doc.sections,state,toggle:()=>{}}));assert.doesNotMatch(collapsed,/open=""/);
});
const {default:NotesScroll}=await import('../../../frontend/src/components/cloud/NotesScroll.tsx');
test('notes refresh keeps the visible section in place when content above grows, with a scroll-position fallback',()=>{
 let anchorTop=100;let anchors=[];
 const anchor={dataset:{outlineId:'section/plan/0'},getBoundingClientRect:()=>({top:anchorTop,bottom:anchorTop+200})};
 anchors=[anchor];
 const viewport={scrollTop:400,getBoundingClientRect:()=>({top:80}),querySelectorAll:()=>anchors};
 const component=new NotesScroll({version:'after',children:null});component.viewport.current=viewport;
 const snapshot=component.getSnapshotBeforeUpdate({version:'before'});
 anchorTop=220;component.componentDidUpdate(null,null,snapshot);assert.equal(viewport.scrollTop,520);
 anchors=[];component.props={version:'next',children:null};
 const fallback=component.getSnapshotBeforeUpdate({version:'after'});viewport.scrollTop=0;
 component.componentDidUpdate(null,null,fallback);assert.equal(viewport.scrollTop,520);
 assert.equal(component.getSnapshotBeforeUpdate({version:'next'}),null);
});
const {default:TranscriptPane}=await import('../../../frontend/src/components/cloud/TranscriptPane.tsx');
const {transcriptGroups}=await import('../../../frontend/src/components/cloud/transcript.ts');
const {create,act}=require('react-test-renderer');
test('transcript sentences remain inline and keyboard playable; live capture disables playback',()=>{
 const rows=[{id:'a',turn_id:'a',speaker:'me',channel:'me',text:'A sentence continues',start:0,end:2,final:true},{id:'b',turn_id:'b',speaker:'me',channel:'me',text:'across a provider boundary.',start:2,end:4,final:true}];
 const calls=[];const props={meeting:{id:'fixture',names:{},duration:4},groups:transcriptGroups(rows),active:false,independent:true,follow:false,setFollow:()=>{},play:t=>calls.push(t),edit:()=>{},redact:()=>{}};
 let rendered;act(()=>{rendered=create(React.createElement(TranscriptPane,props));});
 let passages=rendered.root.findAllByProps({className:'cl-passage'});
 assert.equal(passages.length,2);assert.ok(passages.every(p=>p.type==='span'&&p.props.role==='button'&&p.props.tabIndex===0));
 passages[0].props.onClick();let prevented=false;passages[1].props.onKeyDown({key:'Enter',preventDefault:()=>{prevented=true;}});
 assert.deepEqual(calls,[0,2]);assert.ok(prevented);
 act(()=>rendered.update(React.createElement(TranscriptPane,{...props,active:true})));
 passages=rendered.root.findAllByProps({className:'cl-passage'});assert.ok(passages.every(p=>p.props['aria-disabled']&&p.props.tabIndex===-1));
 passages[0].props.onClick();assert.deepEqual(calls,[0,2]);act(()=>rendered.unmount());
});
test('a live turn uses one header time and keeps later times and status inline', () => {
 const row = (id, speaker, start, final = true) => ({id, turn_id:id, speaker, channel:'remote', text:'One sentence.', start, end:start+1, final});
 const groups = transcriptGroups([row('a','remote:0:A',10), row('b','remote:0:A',16,false), row('c','remote:0:B',22)]);
 const props = {meeting:{id:'live',duration:30,names:{},redactions:[{start:16,end:17}]}, groups, active:true, independent:true, follow:false};
 let rendered;
 act(() => { rendered = create(React.createElement(TranscriptPane,props)); });
 const root = rendered.root;
 assert.deepEqual(root.findAllByType('time').map(t=>t.children.join('').trim()), ['00:10','00:16','00:22']);
 assert.equal(root.findByProps({className:'cl-inline-time'}).parent.type,'p');
 assert.equal(root.findAllByProps({className:'cl-passage-actions'}).length,0);
 for (const label of ['Live','Contains redacted text']) {
  assert.ok(root.findAllByType('span').some(span=>span.children.includes(label) && span.parent.type==='p'));
 }
 act(() => rendered.unmount());
});
test('the heading owns editing and redaction for every paragraph in a consecutive speaker turn', () => {
 const rows = [
  {id:'a', turn_id:'a', speaker:'me', channel:'me', text:'A single passage.', start:0, end:2, final:true},
  {id:'b', turn_id:'b', speaker:'me', channel:'me', text:'Another passage.', start:2, end:4, final:true},
  {id:'c', turn_id:'c', speaker:'me', channel:'me', text:'The third passage.', start:8, end:10, final:true},
 ];
 const edits = [];
 const redactions = [];
 const props = {
  meeting:{id:'fixture',names:{},duration:6}, groups:transcriptGroups(rows), active:false,
  independent:true, follow:false, setFollow:()=>{}, play:()=>{},
  edit:section=>edits.push(section), redact:row=>redactions.push([row.start, row.end]),
  copy:()=>edits.push('copy'), copying:false,
 };
 let rendered;
 act(() => { rendered = create(React.createElement(TranscriptPane, props)); });
 const labeled = prefix => rendered.root.findAllByType('button').filter(button => button.props['aria-label']?.startsWith(prefix));
 assert.equal(rendered.root.findAllByType('details').length, 0);
 assert.equal(rendered.root.findAllByProps({className:'cl-passage-actions'}).length, 1);
 assert.equal(labeled('Edit speaker turn').length, 1);
 assert.equal(labeled('Redact speaker turn').length, 1);
 assert.equal(rendered.root.findAllByType('select').length, 0);
 rendered.root.findAllByProps({className:'cl-passage'})[1].props.onClick();
 labeled('Edit speaker turn')[0].props.onClick();
 labeled('Redact speaker turn')[0].props.onClick();
 assert.equal(edits[0],props.groups[0]);
 assert.equal(edits[0].paragraphs.length,2);
 for (const p of rendered.root.findAllByType('p')) assert.equal(p.findAllByProps({className:'cl-passage-icon'}).length,0);
 assert.deepEqual(redactions,[[0,10]]);
 act(()=>rendered.update(React.createElement(TranscriptPane,{...props,listening:true,playingId:'b@0'})));
 assert.equal(rendered.root.findByProps({'aria-current':'time'}).props['data-utterance'],'b@0');
 for (const suppressed of [{groups:[]}, {copying:true}, {meeting:{...props.meeting,deleted_at:'deleted'}}]) {
  act(() => rendered.update(React.createElement(TranscriptPane,{...props,...suppressed})));
  assert.equal(rendered.root.findByProps({title:'Copy transcript as Markdown'}).props.disabled, true);
 }
 for (const blocked of [{active:true}, {meeting:{...props.meeting,deleted_at:'deleted'}}]) {
  act(() => rendered.update(React.createElement(TranscriptPane,{...props,...blocked})));
  assert.equal(labeled('Edit speaker turn').length, 0);
  assert.equal(labeled('Redact speaker turn').length, 0);
 }
 act(() => rendered.unmount());
});
const {default:QuickStart}=await import('../../../frontend/src/components/cloud/QuickStart.tsx');
test('recording setup keeps the microphone selector with the start control in the top bar',()=>{
 const microphones=[];
 const props={title:'',participants:[],microphone:'',devices:[{name:'MacBook Pro Microphone'}],selectMicrophone:value=>microphones.push(value),connections:()=>{}};
 let rendered;act(()=>{rendered=create(React.createElement(QuickStart,{...props,recent:[],open:()=>{}}));});
 assert.equal(rendered.root.findAllByType('input').length,0);assert.equal(rendered.root.findAllByType('textarea').length,0);
 assert.equal(rendered.root.findAllByType('button').some(button=>String(button.props.children).includes('Start recording')),false);
 rendered.root.findByType('select').props.onChange({target:{value:'MacBook Pro Microphone'}});assert.deepEqual(microphones,['MacBook Pro Microphone']);
 act(()=>rendered.unmount());
});
const {default:CalendarPanel,CalendarPrompt,upcoming}=await import('../../../frontend/src/components/cloud/CalendarPanel.tsx');
test('calendar panel keeps account calendars distinct and call prompt never starts automatically',()=>{
 const account=id=>({id,email:`${id}@test`,selected:['primary'],calendars:[{id:`${id}@test`,name:'Work',primary:true}]});
 const state={configured:true,accounts:[account('one'),account('two')],events:[],account_errors:{two:'Reconnect this account.'},phase:'idle',error:null,last_sync:null,detection:{enabled:true,signals:[{id:'Chrome',app:'Chrome',evidence:'Chrome is using the microphone; this may be a call'}],error:null,last_scan:null}};
 const html=renderToStaticMarkup(React.createElement(CalendarPanel,{state,loadError:'',meeting:null,close:()=>{},changed:()=>{}}));assert.match(html,/one@test/);assert.match(html,/two@test/);assert.match(html,/Reconnect this account/);assert.equal((html.match(/>Work</g)||[]).length,2);
 let starts=0;let rendered;act(()=>{rendered=create(React.createElement(CalendarPrompt,{state,active:false,start:()=>starts++,open:()=>{},busy:false}));});assert.equal(starts,0);rendered.root.findAllByType('button').find(b=>b.props.children==='Record').props.onClick();assert.equal(starts,1);act(()=>rendered.update(React.createElement(CalendarPrompt,{state,active:true,start:()=>starts++,open:()=>{},busy:false})));assert.equal(rendered.toJSON(),null);act(()=>rendered.unmount());
 const now=Date.now();const event=(key,delta)=>({key,start:new Date(now+delta).toISOString(),end:new Date(now+delta+10000).toISOString()});assert.deepEqual(upcoming([event('past',-20000),event('later',5000),event('now',0),event('tomorrow',90000000)],now).map(e=>e.key),['now','later']);
});

const {useChatDraft}=await import('../../../frontend/src/components/cloud/chatDraft.ts');
const {ChatComposer,ChatCitations}=await import('../../../frontend/src/components/cloud/ChatControls.tsx');
test('chat Enter submits through the form; newline, composition, repeat, blank and busy are guarded',()=>{
 let sends=0;const props={question:'What changed?',setQuestion:()=>{},currentMeetingId:null,busy:false,error:'',submit:()=>sends++};
 let rendered;act(()=>{rendered=create(React.createElement(ChatComposer,props));});
 const press=(extra={})=>{let prevented=false;rendered.root.findByType('textarea').props.onKeyDown({key:'Enter',shiftKey:false,repeat:false,nativeEvent:{},preventDefault:()=>prevented=true,currentTarget:{form:{requestSubmit:()=>rendered.root.findByType('form').props.onSubmit({preventDefault:()=>{}})}},...extra});return prevented;};
 assert.equal(press(),true);assert.equal(sends,1);
 for(const extra of [{shiftKey:true},{nativeEvent:{isComposing:true}},{nativeEvent:{keyCode:229}},{key:'a'}])assert.equal(press(extra),false);
 assert.equal(sends,1);assert.equal(press({repeat:true}),true);assert.equal(sends,1);
 for(const extra of [{busy:true},{question:'   '}]){
  act(()=>rendered.update(React.createElement(ChatComposer,{...props,...extra})));
  assert.equal(rendered.root.findByType('button').props.disabled,true);press();rendered.root.findByType('form').props.onSubmit({preventDefault:()=>{}});assert.equal(sends,1);
 }
 act(()=>rendered.unmount());
});
test('chat defaults to all conversations and scopes submissions to the open recording on request', () => {
 const submissions = [];
 const props = {
  question: 'What changed?', setQuestion: () => {}, busy: false, error: '',
  submit: meetingId => submissions.push(meetingId),
 };
 let rendered;
 function ScopedComposer({currentMeetingId}) {
  const {draft,replace}=useChatDraft(currentMeetingId);
  return React.createElement(ChatComposer,{...props,currentMeetingId,scopedMeetingId:draft.meeting_id,
   setScopedMeetingId:id=>replace(props.question,id,draft.revision)});
 }
 const render = currentMeetingId => act(() => {
  const composer = React.createElement(ScopedComposer, {currentMeetingId});
  if (rendered) rendered.update(composer);
  else rendered = create(composer);
 });
 const send = () => rendered.root.findByType('form').props.onSubmit({preventDefault: () => {}});
 const option = label => rendered.root.findAllByType('button').find(button => button.props.children === label);
 const all = 'All conversations';
 const current = 'This conversation';

 render(null);
 assert.equal(option(all), undefined);
 assert.equal(option(current), undefined);
 send();

 render('recording-one');
 assert.equal(option(all).props['aria-pressed'], true);
 act(() => option(current).props.onClick());
 assert.equal(option(current).props['aria-pressed'], true);
 assert.equal(option(current).props.type, 'button');
 send();
 act(() => option(all).props.onClick());
 send();

 act(() => option(current).props.onClick());
 render('recording-two');
 assert.equal(option(all).props['aria-pressed'], true);
 send();
 act(() => option(current).props.onClick());
 send();
 render(null);
 assert.equal(option(current), undefined);
 send();
 assert.deepEqual(submissions, [null, 'recording-one', null, null, 'recording-two', null]);
 act(() => rendered.unmount());
});
test('chat shows only cited sources and opens their original audio positions',()=>{
 const sources=Array.from({length:80},(_,i)=>({meeting_id:`meeting-${i}`,title:`Call ${i+1}`,start:i*10,end:i*10+5,text:'Excerpt'}));
 const opened=[];let rendered;act(()=>{rendered=create(React.createElement(ChatCitations,{sources,indices:[57,79,58,100],open:source=>opened.push(source)}));});
 const buttons=rendered.root.findAllByType('button');assert.equal(buttons.length,3);
 assert.deepEqual(buttons.map(b=>b.props.children[1]),[57,79,58]);buttons[0].props.onClick();assert.deepEqual(opened,[sources[56]]);assert.equal(opened[0].start,560);
 act(()=>rendered.update(React.createElement(ChatCitations,{sources,indices:[],open:()=>{}})));assert.equal(rendered.root.findAllByType('button').length,0);act(()=>rendered.unmount());
});

const {default: LibraryChat} = await import('../../../frontend/src/components/cloud/LibraryChat.tsx');
test('chat follows the latest saved and streaming answer when opened or resized', async t => {
 const {mockIPC, clearMocks} = require('@tauri-apps/api/mocks');
 const {emit} = require('@tauri-apps/api/event');
 const requests = [];
 const observers = [];
 globalThis.window = {crypto: globalThis.crypto};
 globalThis.ResizeObserver = class {
  constructor(callback) {
   this.callback = callback;
   this.targets = [];
   observers.push(this);
  }
  observe(target) { this.targets.push(target); }
  disconnect() { this.targets.length = 0; }
 };
 mockIPC(command => {
  assert.equal(command, 'cloud_chat_list');
  return new Promise(resolve => requests.push(resolve));
 }, {shouldMockEvents: true});
 t.after(() => { clearMocks(); delete globalThis.window; delete globalThis.ResizeObserver; });
 const reply = (id, answer, status = 'complete') => ({
  id, question: id, answer, status, error: null, sources: [], cited_source_indices: [],
 });
 const content = {};
 const viewport = {scrollTop: 0, scrollHeight: 0};
 const options = {createNodeMock: element => element.props.className === 'cl-chat-history' ? viewport : content};
 const chat = React.createElement(LibraryChat, {draftState:{draft:{question:'',meeting_id:null,revision:'sample'},read:()=>({}),replace:()=>{}},meeting: null, close: () => {}, play: async () => {}});
 let rendered;
 await act(async () => { rendered = create(chat, options); });
 viewport.scrollHeight = 720;
 const saved = [reply('First question', 'Earlier answer'), reply('Latest question', 'Latest answer')];
 await act(async () => { requests.shift()({items: saved}); });
 assert.equal(viewport.scrollTop, 720);
 assert.deepEqual(rendered.root.findAllByType('h3').map(heading => heading.props.children), ['First question', 'Latest question']);
 assert.deepEqual(observers[0].targets, [viewport, content]);

 viewport.scrollTop = 120;
 act(() => rendered.root.findByType('textarea').props.onChange({target: {value: 'Draft question'}}));
 assert.equal(viewport.scrollTop, 120);
 await act(async () => { await emit('cloud-chat'); await emit('cloud-chat'); });
 const [older, newer] = requests.splice(0);
 viewport.scrollHeight = 910;
 await act(async () => { newer({items: [...saved, reply('Agent question', 'Latest streaming text', 'running')]}); });
 assert.equal(viewport.scrollTop, 910);
 await act(async () => { older({items: saved}); });
 assert.equal(rendered.root.findAllByType('h3').at(-1).props.children, 'Agent question');
 viewport.scrollHeight = 1030;
 observers[0].callback();
 assert.equal(viewport.scrollTop, 1030);

 await act(async () => rendered.unmount());
 assert.deepEqual(observers[0].targets, []);
 viewport.scrollTop = 0;
 await act(async () => { rendered = create(chat, options); });
 await act(async () => { requests.shift()({items: saved}); });
 assert.equal(viewport.scrollTop, 1030);
 await act(async () => rendered.unmount());
});

const {default: RecordingActionBar, RecoveryOptions} = await import('../../../frontend/src/components/cloud/RecordingActionBar.tsx');
test('recording toolbar shares actions with the existing handlers and follows matching backup status', async t => {
 const {mockIPC, clearMocks} = require('@tauri-apps/api/mocks');
 const {emit} = require('@tauri-apps/api/event');
 globalThis.window = {crypto: globalThis.crypto};
 mockIPC(command => {
  assert.equal(command, 'cloud_backup_status');
  return {items: [{meeting_id: 'fixture', status: 'queued'}]};
 }, {shouldMockEvents: true});
 t.after(() => { clearMocks(); delete globalThis.window; });
 const meeting = {id: 'fixture', status: 'complete', title: 'Test recording', duration: 10, participants: [], trim_start: 1, trim_end: 9};
 const calls = [];
 const actions = {
  edit: edit => calls.push(edit), perform: edit => calls.push(edit), play: position => calls.push(position),
  share: () => calls.push('share'), startBackup: () => {}, startRecovery: () => {}, cancelRecovery: () => {},
 };
 const render = props => React.createElement(RecordingActionBar, {meeting, elapsed: 10, working: false, busy: false, actions, ...props});
 let view;
 await act(async () => { view = create(render()); });
 const status = () => view.root.findAllByProps({role:'status'}).map(node => node.props.children);
 assert.deepEqual(status(), ['Drive backup queued']);
 await act(async () => { await emit('cloud-backup', {meeting_id: 'other', status: 'copied'}); });
 assert.deepEqual(status(), ['Drive backup queued']);
 await act(async () => { await emit('cloud-backup', {meeting_id: 'fixture', status: 'copying', progress: 40}); });
 assert.deepEqual(status(), ['Copying to Drive 40%']);
 const buttons = () => view.root.findAllByType('button');
 const direct = buttons().slice(0, 4);
 assert.deepEqual(direct.map(button => button.props.children).slice(1), ['Edit', 'Trim', 'Share']);
 direct.forEach(button => button.props.onClick());
 assert.deepEqual(calls, [1, {kind:'details',title:meeting.title,participants:[]}, {kind:'trim',start:1,end:9}, 'share']);
 act(() => view.update(render({meeting:{...meeting,recovery:{status:'cancelled',error:'Recovery cancelled.'}}})));
 assert.match(JSON.stringify(view.toJSON()), /Recovery cancelled/);
 assert.doesNotMatch(JSON.stringify(view.toJSON()), /Recovery failed/);

 act(() => view.update(render({meeting:{...meeting, status:'processing'}, working:true})));
 assert.equal(buttons().length, 0);
 assert.match(JSON.stringify(view.toJSON()), /Finishing transcript and notes/);
 act(() => view.update(render({meeting:{...meeting, deleted_at:'deleted'}})));
 assert.equal(buttons().length, 1);
 assert.equal(buttons()[0].props.children, 'Restore recording');
 buttons()[0].props.onClick();
 assert.deepEqual(calls.at(-1), {kind:'restore'});
 await act(async () => view.unmount());
});

test('transcript recovery keeps the original-audio disclosure and shared start and cancel actions', () => {
 const calls = [];
 const props = {busy:false, channel:'remote', setChannel:channel=>calls.push(channel), start:channel=>calls.push(channel), cancel:()=>calls.push('cancel')};
 let view;
 act(() => { view = create(React.createElement(RecoveryOptions, props)); });
 assert.match(JSON.stringify(view.toJSON()), /original audio, including trimmed and redacted passages/);
 view.root.findByType('select').props.onChange({target:{value:'me'}});
 view.root.findByType('button').props.onClick();
 assert.deepEqual(calls, ['me', 'remote']);
 act(() => view.update(React.createElement(RecoveryOptions, {...props, recovery:{status:'running',phase:'transcribing',progress:68}})));
 assert.equal(view.root.findByType('select').props.disabled, true);
 assert.equal(view.root.findByType('button').props.children, 'Cancel recovery');
 view.root.findByType('button').props.onClick();
 assert.equal(calls.at(-1), 'cancel');
 act(() => view.unmount());
});

test('calendar renders the native privacy notice and opens its policy through the shared callback', async () => {
  const privacy = {
    policy_url: 'https://example.test/privacy',
    access: 'Read-only calendar access.',
    processing: 'OpenAI and AssemblyAI receive copied details.',
    removal: 'Saved attachments remain.',
  };
  const state = {privacy, configured:true, phase:'idle', accounts:[], events:[],
    account_errors:{}, detection:{enabled:false, signals:[]}};
  const panel = React.createElement(CalendarPanel, {state, loadError:'', meeting:null, close:()=>{}, changed:()=>{}});
  const html = renderToStaticMarkup(panel);
  for (const value of [privacy.access, privacy.processing, privacy.removal]) assert.ok(html.includes(value));
  assert.ok(html.includes('Privacy policy') && html.indexOf('Privacy policy') < html.indexOf('Add Google account'));

  const previous = globalThis.window;
  const calls = [];
  let rendered;
  try {
    globalThis.window = {__TAURI_INTERNALS__:{invoke:async (command, args) => {
      calls.push([command, args]);
      if (calls.length === 1) throw new Error('Could not open the privacy policy. Try again.');
      return state;
    }}};
    act(() => { rendered = create(panel); });
    const open = () => rendered.root.findAllByType('button').find(b => b.props.children === 'Privacy policy').props.onClick();
    assert.equal(calls.length, 0);
    await act(async () => open());
    assert.match(rendered.root.findByProps({role:'alert'}).children.join(''), /Could not open the privacy policy/);
    await act(async () => open());
    assert.equal(rendered.root.findAllByProps({role:'alert'}).length, 0);
    const expected = ['cloud_calendar_action', {request:{action:'privacy'}}];
    assert.deepEqual(calls, [expected, expected]);
  } finally {
    if (rendered) act(() => rendered.unmount());
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});


const {default: RecordingControls} = await import('../../../frontend/src/components/cloud/RecordingControls.tsx');
test('upper-left recording controls call the same start, pause, resume, and stop callbacks', () => {
 const calls = [];
 const props = {busy: false, start: () => calls.push('start'), pause: paused => calls.push(paused), stop: () => calls.push('stop')};
 let rendered;
 const render = (status, busy = false) => act(() => {
  const controls = React.createElement(RecordingControls, {...props, status, busy, elapsed:10});
  if (rendered) rendered.update(controls);
  else rendered = create(controls);
 });
 const buttons = () => rendered.root.findAllByType('button');
 const labels = () => buttons().map(button => button.props.children.flat().filter(child => typeof child === 'string').join('').trim());
 render('complete');
 assert.deepEqual(labels(), ['Start recording']);
 buttons()[0].props.onClick();
 render('connecting');
 assert.deepEqual(labels(), ['Stop']);
 render('recording', true);
 assert.ok(buttons().every(button => button.props.disabled));
 render('recording');
 assert.deepEqual(labels(), ['Pause', 'Stop']);
 buttons()[0].props.onClick();
 render('paused');
 assert.deepEqual(labels(), ['Resume', 'Stop']);
 buttons()[0].props.onClick();
 buttons()[1].props.onClick();
 render('finishing');
 assert.equal(buttons().length, 0);
 assert.equal(rendered.root.findByProps({role: 'status'}).props.children, 'Saving audio…');
 assert.deepEqual(calls, ['start', true, false, 'stop']);
 act(() => rendered.unmount());
});

const {DriveBackupAction, DriveBackupStatus} = await import('../../../frontend/src/components/cloud/DriveBackup.tsx');
test('Drive status shows the verified filenames and only offers retry once the transfer stops', () => {
  const names = ['Combined', 'Microphone', 'Mac audio'].map(part => '2026-12-14 — Design — ' + part + '.mp3');
  const backup = {meeting_id:'one', status:'verified', combined_verified:true, audio_filenames:names};
  let calls = 0;
  let rendered;
  const show = state => React.createElement(React.Fragment, null,
    React.createElement(DriveBackupStatus, {backup:state}),
    React.createElement(DriveBackupAction, {backup:state, busy:false, start:()=>calls++}));
  act(() => { rendered = create(show(backup)); });
  const status = () => rendered.root.findByProps({role:'status'});
  const action = () => rendered.root.findByType('button');
  assert.equal(status().children.join(''), 'On Drive · 3 MP3s');
  assert.deepEqual(status().props.title.split('\n'), names);
  assert.equal(action().props.children, 'Verify Drive audio');
  act(() => rendered.update(show({...backup, local_audio_retained:true})));
  assert.equal(status().children.join(''), 'On Drive · local audio kept');
  assert.deepEqual(status().props.title.split('\n'), names);
  for (const phase of ['queued','uploading','verifying']) {
    act(() => rendered.update(show({status:phase})));
    assert.equal(action().props.disabled, true);
    assert.equal(status().props.title, undefined);
  }
  act(() => rendered.update(show({status:'failed', error:'Check your connection.'})));
  assert.equal(rendered.root.findByProps({role:'alert'}).children.join(''), 'Check your connection.');
  assert.equal(action().props.children, 'Retry Drive backup');
  assert.equal(action().props.disabled, false);
  action().props.onClick();
  assert.equal(calls, 1);
  act(() => rendered.unmount());
});

test('Drive settings require a separate opt-in, retain the account on pause, and allow a return to local storage', async () => {
  const {mockIPC, clearMocks} = require('@tauri-apps/api/mocks');
  const previous = globalThis.window;
  const styles = registerHooks({load(url, context, next) {
    return url.endsWith('.css') ? {format:'module', shortCircuit:true, source:''} : next(url, context);
  }});
  const changes = [];
  const account = 'recorder@example.test';
  const folder = 'My Drive/vault/resources/call-recordings';
  let config = {drive_path:folder, automatic:false, folder:null, drive_account:null};
  let app;
  try {
    const {default: Settings} = await import('../../../frontend/src/components/cloud/LibrarySettings.tsx');
    globalThis.window = {crypto:globalThis.crypto};
    mockIPC((command, args) => {
      if (command === 'plugin:agent-control|permissions') return {access:'off', activity:[], error:null};
      if (command === 'cloud_backup_status') return {items:[{meeting_id:'recovered',status:'verified',local_audio_retained:true}]};
      if (command === 'cloud_backup_settings') return config;
      if (command === 'cloud_backup_connect') return {account};
      assert.equal(command, 'cloud_backup_configure');
      changes.push(args);
      config = {...config, automatic:args.automatic, drive_account:args.driveAccount ?? config.drive_account};
      return config;
    }, {shouldMockEvents:true});
    const button = text => app.root.findAllByType('button').find(b => b.children.join('') === text);
    await act(async () => { app = create(React.createElement(Settings, {close:()=>{}, connections:()=>{}, connected:true})); });
    assert.match(JSON.stringify(app.toJSON()), /Verified on Drive · local audio kept for recovery/);
    await act(async () => button('Connect Google Drive').props.onClick());
    assert.deepEqual(changes, []);
    await act(async () => button('Use Drive for new recordings · ' + account).props.onClick());
    assert.equal(app.root.findByProps({className:'cl-folder'}).children.join(''), account + ' · ' + folder);
    const automatic = app.root.findAllByType('input').find(input => input.props.type === 'checkbox');
    assert.equal(automatic.props.checked, true);
    await act(async () => automatic.props.onChange({target:{checked:false}}));
    assert.equal(config.drive_account, account);
    await act(async () => button('Keep new recordings on this Mac').props.onClick());
    assert.ok(button('Connect Google Drive'));
    assert.deepEqual(changes, [
      {automatic:true, folder:null, driveAccount:account},
      {automatic:false, folder:null},
      {automatic:false, folder:null, driveAccount:''},
    ]);
  } finally {
    if (app) act(() => app.unmount());
    styles.deregister();
    clearMocks();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});
