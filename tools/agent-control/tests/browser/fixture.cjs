// Installed before the real PartyLine frontend mounts. All calls stay in this page.
module.exports = function installFixture() {
  const turn = (id, speaker, text, start) => ({
    id, speaker, text, start, end: start + 2, channel: speaker === 'me' ? 'me' : 'remote',
    order: start, final_text: true, words: [],
  });
  const a = 'remote:0:A', b = 'remote:0:B';
  const texts = [
    turn('one', a, 'Can we keep the first interview short?', 4),
    turn('two', a, 'Twenty minutes gives us time to compare notes afterward.', 6),
    turn('follow-up', a, 'The pilot starts next week.', 12),
    turn('three', 'me', 'Yes. I will send the invitations this afternoon.', 20),
    turn('four', b, 'I can bring two examples from the pilot.', 32),
    turn('five', a, 'Let’s review them on Thursday.', 45),
    turn('six', 'me', 'That works for me.', 54),
  ];
  const sample = {
    id:'design', title:'Pilot interview planning', created_at:'2026-11-23T15:00:00Z',
    status:'complete', duration:64, participants:['Avery','Jordan'], names:{me:'ME',[a]:'Avery', [b]:'Jordan'},
    turns:Object.fromEntries(texts.map(t=>[t.id,t])), notes:'## Decisions\n- Keep each interview to twenty minutes.\n- **Decision [04:10–04:59; 08:20]:** Keep the pilot interviews short enough to leave time to compare observations and review the examples together.\n  - Share the revised interview plan.\n## Next steps\n- Send the invitations this afternoon.\n- Bring two examples to the review.',
    notes_status:'complete', notes_error:null, notes_draft:'', connection:{}, errors:[], revision:1, notes_revision:1,
  };
  const library = [sample, {...sample,id:'week',title:'Weekly design review',created_at:'2026-11-20T15:00:00Z'}];
  let capture = null, outline = {default_collapsed:false,overrides:{}};
  let prefs={sidebar_visible:false, sidebar_width:258, chat_visible:false, chat_width:362,
    notes_visible:true,transcript_visible:true,transcript_percent:50,pin_transcript:true,
    notes_seconds:300,notes_length:'balanced',collapsed_notes:[]};
  const history=Array.from({length:8},(_,i)=>({id:'reply'+i,question:i===7?'Who is sending the invitations?':'Notes from interview '+(i+1),
    answer:'Avery will bring two examples from the pilot. The team agreed to compare notes after each interview. '.repeat(4),
    status:'complete', sources:[], cited_source_indices:[],error:null}));
  const callbacks=new Map(), listeners=new Map();
  let seq=0, access='control';
  let storage={automatic:true,folder:null,drive_account:null,drive_path:'My Drive/vault/resources/call-recordings'};
  const events=(name,payload)=>{for(const [id,event] of listeners) if(event===name) callbacks.get(id)?.({id,event:name,payload:structuredClone(payload)});};
  const recording=()=>{events('cloud-meeting',capture);return capture;};
  const hit={id:'archive',title:sample.title,started_at:sample.created_at,context:'Personal',
    recordings:[sample], speakers:[],summary:sample.notes,decisions:'',action_items:'',context_note:''};
  window.testBridge={requests:[],events};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:(_,id)=>listeners.delete(id)};
  window.__TAURI_INTERNALS__={
    transformCallback(fn){callbacks.set(++seq,fn);return seq;},
    convertFileSrc:()=>'/sample.wav',
    async invoke(cmd,args={}) {
      const q=args.request||{};
      window.testBridge.requests.push({cmd,args});
      switch(cmd){
        case 'plugin:event|listen': listeners.set(args.handler,args.event);return args.handler;
        case 'plugin:event|unlisten': listeners.delete(args.eventId);return;
        case 'plugin:agent-control|ui_state': window.testBridge.view=args.view;return;
        case 'plugin:agent-control|ui_result': window.testBridge.result=args;return;
        case 'plugin:agent-control|permissions': return {access,activity:[],error:null};
        case 'plugin:agent-control|set_permissions':access=args.access;events('partyline-agent-permissions',access);return;
        case 'cloud_key_status': return {assemblyai:true,openai:true};
        case 'get_audio_devices':return [{name:'Built-in microphone',device_type:'Input'}];
        case 'cloud_current':return capture;
        case 'cloud_start':capture={...sample,id:'live',title:'New recording',status:'recording',duration:64,capture:{durable_seconds:60},notes:''};return recording();
        case 'cloud_pause':capture.status=args.paused?'paused':'recording';return recording();
        case 'cloud_stop':capture.status='complete';recording();library.unshift(capture);capture=null;return;
        case 'cloud_get':return structuredClone(capture?.id===args.id?capture:library.find(m=>m.id===args.id));
        case 'cloud_library':return {items:args.trash?[]:library.filter(m=>m.title.toLowerCase().includes((args.query||'').toLowerCase()))};
        case 'cloud_preferences':return {...prefs};
        case 'cloud_preferences_update':prefs={...prefs,...args.patch};events('cloud-preferences',prefs);return prefs;
        case 'cloud_outline':return outline;
        case 'cloud_outline_update':outline={default_collapsed:args.change.operation==='collapse_all',overrides:{}};events('cloud-outline',{id:args.id,state:outline});return outline;
        case 'cloud_chat_list':return {items:structuredClone(history)};
        case 'cloud_chat_ask':history.push({id:'last',question:args.question,answer:'Thursday is the review date.',status:'complete',sources:[],cited_source_indices:[]});events('cloud-chat',{});return;
        case 'cloud_edit':{
          const meeting=library.find(m=>m.id===args.id);
          if (!meeting || args.edit.kind!=='speaker_turn' || (meeting.edit_version||0)!==args.expectedVersion) throw Error('Invalid fixture edit');
          const updated=structuredClone(meeting);
          for (const change of args.edit.changes) {
            if (change.parts.length!==1 || change.parts[0].first!==0 || change.parts[0].count!==1) throw Error('Expected single untimed fixture turn');
            updated.turns[change.parts[0].turn_id].text=change.text;
          }
          updated.edit_version=(updated.edit_version||0)+1;
          library[library.indexOf(meeting)]=updated;
          return structuredClone(updated);
        }
        case 'cloud_share':events('cloud-shared',{id:args.id,copied:args.clipboard,content:args.content});return {copied:args.clipboard};
        case 'cloud_audio':return {audio_source:'drive_mix',path:'/sample.wav',start:0,end:64,duration:64,channel:'both',meeting_id:args.id,edit_version:0};
        case 'cloud_backup_status':return {items:[{meeting_id:sample.id,status:'verified',progress:100,error:null,
          combined_verified:true,cloud_upload_verified:true,audio_filenames:['Combined','Microphone','Mac audio']
            .map(part=>'2026-11-23 — '+sample.title+' — '+part+'.mp3')}]};
        case 'cloud_backup_settings':return structuredClone(storage);
        case 'cloud_backup_connect':return {account:'test@example.com',folder:storage.drive_path};
        case 'cloud_backup_configure':{
          if(args.driveAccount && args.driveAccount!=='test@example.com')throw Error('Unexpected account');
          storage={...storage,automatic:args.automatic,folder:args.folder,drive_account:args.driveAccount===undefined?storage.drive_account:args.driveAccount||null};
          events('cloud-backup-settings',storage);return structuredClone(storage);
        }
        case 'cloud_setup_status':return {status:'idle'};
        case 'cloud_calendar_action':return {configured:true,accounts:[{id:'sample',email:'sample@example.com',selected:['primary'],calendars:[{id:'primary',name:'Work',primary:true}]}],account_errors:{},events:[{key:'event',title:'Pilot interviews',start:new Date().toISOString(),end:new Date(Date.now()+3600000).toISOString(),participants:[],account_id:'sample'}],phase:'idle',detection:{enabled:false,signals:[]}};
        case 'cloud_archive_action':
          if(q.action==='status')return {contexts:['Personal'],accounts:[],people:[],past_events:[]};
          if(q.action==='search')return {items:hit.title.toLowerCase().includes(q.query.toLowerCase())?[hit]:[],next_offset:null};
          if(q.action==='get')return {meeting:hit,utterances:[],next_offset:null};
          break;
      }
      throw new Error('Unexpected fixture call: '+cmd);
    }
  };
};
