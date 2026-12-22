// Run against a static PartyLine export. See the agent-control inventory for setup.
const {chromium, webkit} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const fixture = require('./fixture.cjs');
const out = path.resolve(process.argv[2] || 'frontend/out');
const evidence = process.env.PARTYLINE_UX_EVIDENCE;
const before = process.argv.includes('--baseline');
const modes = process.env.PARTYLINE_UX_MODES?.split(',') || ['mouse','keyboard'];
const screens = [[680,720],[860,670],[1440,900]];
const engines = {webkit,chromium};
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.json':'application/json'};

async function serve(route) {
  const url = new URL(route.request().url());
  if (url.host !== 'partyline.test') return route.abort();
  if (url.pathname === '/sample.wav') {
    // A real 64-second silent PCM file lets the browser test seeking and speed.
    const length=64*8000, wav=Buffer.alloc(length+44,128);
    wav.write('RIFF');wav.writeUInt32LE(length+36,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(8000,28);
    wav.writeUInt16LE(1,32);wav.writeUInt16LE(8,34);wav.write('data',36);wav.writeUInt32LE(length,40);
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
    const start=range?Number(range[1]):0, end=range?.[2]?Math.min(Number(range[2]),wav.length-1):wav.length-1;
    const headers={'content-type':'audio/wav','accept-ranges':'bytes'};
    if(range)headers['content-range']=`bytes ${start}-${end}/${wav.length}`;
    return route.fulfill({status:range?206:200,headers,body:wav.subarray(start,end+1)});
  }
  const file=path.resolve(out,'.'+(url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname)));
  if(!file.startsWith(out+path.sep))return route.abort();
  try { await route.fulfill({body:await fs.readFile(file),contentType:types[path.extname(file)]||'application/octet-stream'}); }
  catch { await route.fulfill({status:404,body:''}); }
}

async function walk(browser, engine, width, height, mode) {
  const page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
  page.setDefaultTimeout(5500);
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',serve);
  await page.addInitScript(fixture);
  const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
  const screenshot=async name=>{
    if(evidence && mode==='mouse' && engine==='webkit') {
      await fs.mkdir(evidence,{recursive:true});
      await page.screenshot({path:path.join(evidence,`${before?'before':'after'}-${width}-${name}.png`)});
    }
  };
  const tabTo=async locator=>{
    // Navigate with real Tab keys, including through the browser's default focus order.
    await locator.waitFor({state:'visible'});
    for(let i=0;i<140;i++){
      if(await locator.evaluate(e=>e===document.activeElement))return;
      await page.keyboard.press(engine==='webkit' && process.platform==='darwin'?'Alt+Tab':'Tab');
    }
    throw new Error('Keyboard cannot reach '+locator);
  };
  const activate=async locator=> {
    if(mode==='mouse')await locator.click();else {await tabTo(locator);await page.keyboard.press('Enter');}
  };
  const type=async(locator,value)=>{
    if(mode==='mouse')return locator.fill(value);
    await tabTo(locator);await page.keyboard.press(process.platform==='darwin'?'Meta+A':'Control+A');await page.keyboard.insertText(value);
  };
  const view=async(fn,arg)=>{await page.waitForFunction(fn,arg,{timeout:5500});};
  const drawerHit=()=>page.evaluate(()=>{
    const d=document.querySelector('.cl-meetings-drawer'), s=document.querySelector('.cl-speakers');
    const r=d.getBoundingClientRect(), t=s.getBoundingClientRect();
    // A fixed sample through both boxes catches the original equal-z-index bug.
    const y=(Math.max(r.top,t.top)+Math.min(r.bottom,t.bottom))/2;
    if(y<t.top||y>=t.bottom||y<r.top||y>=r.bottom)throw Error('Fixture has no overlap');
    return [32,80,135].every(x=>d.contains(document.elementFromPoint(r.left+x,y)));
  });
  let step='load';
  try {
    await page.goto('http://partyline.test/');
    const nav=page.locator('.cl-workspace-bar');
    const meeting=page.locator('h1').filter({hasText:'Pilot interview planning'});
    await activate(btn('Meetings',nav));
    await activate(page.getByRole('navigation',{name:'Saved meetings'}).getByRole('button',{name:/Pilot interview planning/}));
    await meeting.waitFor();
    if (!before) {
      const files=page.getByRole('status').filter({hasText:'On Drive · 3 MP3s'});
      await files.waitFor();
      assert.deepEqual((await files.getAttribute('title')).split('\n'), [
        '2026-11-23 — Pilot interview planning — Combined.mp3',
        '2026-11-23 — Pilot interview planning — Microphone.mp3',
        '2026-11-23 — Pilot interview planning — Mac audio.mp3',
      ]);
    }
    if (before || (evidence && mode==='mouse' && engine==='webkit')) {
      await screenshot('review');
      await activate(btn('Meetings',nav));
      await screenshot('drawer');
      if (before) {
        console.log(`baseline ${engine} ${width} drawer covers speakers: ${await drawerHit()}`);
        return;
      }
      assert.ok(await drawerHit());
      await activate(btn('Close meetings'));
    }
    step='capture';
    await activate(btn('Recording home'));await page.getByRole('heading',{name:'Ready to record'}).waitFor();
    await screenshot('home');await activate(btn('Calendar',nav));await activate(btn('Start recording',nav));
    await view(()=>document.querySelector('.cl-live-state')?.dataset.status==='recording');
    await view(()=>!document.querySelector('.cl-calendar-panel'));
    const liveTranscript=page.locator('.cl-transcript');
    assert.equal(await liveTranscript.locator('.cl-passage-actions').count(),0);
    const liveGroup=liveTranscript.locator('.cl-speaker-group').nth(1);
    await liveGroup.waitFor();
    const liveHeight=await liveGroup.evaluate(group=>group.offsetHeight);
    assert.equal(await liveGroup.locator('.cl-speaker').innerText(),'Chad');
    assert.ok(liveHeight<95,'A short live turn reserves too much vertical space');
    await activate(btn('Pause',nav));await view(()=>document.querySelector('.cl-live-state')?.dataset.status==='paused');
    await activate(btn('Resume',nav));await screenshot('live');await activate(btn('Stop',nav));
    await btn('Start recording',nav).waitFor();
    step='library';
    await activate(btn('Meetings',nav));const search=page.getByRole('textbox',{name:'Search recordings'});
    await view(()=>document.activeElement?.getAttribute('aria-label')==='Search recordings');
    await type(search,'Pilot');await page.getByRole('navigation',{name:'Saved meetings'}).getByRole('button').first().waitFor();
    await view(()=>document.querySelectorAll('.cl-history > button').length===1);
    assert.ok(await drawerHit(),'Speaker controls intercept the drawer');
    await activate(page.locator('.cl-history > button').first());await meeting.waitFor();
    await page.locator('.cl-meetings-drawer').waitFor({state:'detached'});
    await activate(btn('Meetings',nav));await page.keyboard.press('Escape');
    await view(()=>document.activeElement?.getAttribute('aria-controls')==='cl-meetings-drawer');
    step='transcript';
    const scrollTop=await page.locator('.cl-transcript').evaluate(e=>e.scrollTop);assert.ok(scrollTop<2,'Saved recording opened mid-transcript');
    const savedGroups=page.locator('.cl-transcript .cl-speaker-group');
    const gap=await savedGroups.first().evaluate(group=>group.nextElementSibling.getBoundingClientRect().top-group.querySelector('.cl-paragraph:last-child').getBoundingClientRect().bottom);
    assert.ok(gap>=0 && gap<=12,'Excess whitespace between saved speakers');
    const firstGroup=savedGroups.first();
    const heading=firstGroup.locator('.cl-speaker-heading');
    const continuation=firstGroup.locator('.cl-paragraph').nth(1);
    assert.deepEqual(await firstGroup.locator('time').allTextContents(),['00:04','00:12']);
    assert.equal(await firstGroup.getByRole('combobox').count(),0);
    for (const icon of [btn('Edit speaker turn at 00:04',heading),btn('Redact speaker turn at 00:04',heading)]) {
      assert.equal(await icon.textContent(),'');
      assert.ok(await icon.getAttribute('title'));
      const box=await icon.boundingBox(), name=await heading.locator('.cl-speaker').boundingBox();
      assert.ok(box && name && box.width >= 24 && box.height >= 24 && box.x >= name.x + name.width && Math.abs((box.y+box.height/2)-(name.y+name.height/2))<3);
    }
    assert.equal(await savedGroups.locator('.cl-paragraph .cl-passage-icon').count(),0);
    assert.equal(await savedGroups.locator('.cl-speaker-heading .cl-passage-icon').count(),2*await savedGroups.count());
    assert.equal(await btn('Play passage at 00:12',continuation).count(),1);
    if (evidence && mode==='mouse' && engine==='webkit' && width===680)
      await firstGroup.screenshot({path:path.join(evidence,'transcript-icons.png')});
    await activate(btn('Edit speaker turn at 00:04',heading));
    const editor=page.getByRole('dialog',{name:'Edit speaker turn'});
    assert.deepEqual(await editor.getByRole('textbox').evaluateAll(inputs=>inputs.map(input=>input.value)),[
      'Can we keep the first interview short? Twenty minutes gives us time to compare notes afterward.',
      'The pilot starts next week.',
    ]);
    for(let i=0;i<7;i++){await page.keyboard.press(engine==='webkit' && process.platform==='darwin'?'Alt+Tab':'Tab');assert.ok(await editor.evaluate(d=>d.contains(document.activeElement)||document.activeElement===document.body),'Editor leaked focus');}
    await page.keyboard.press('Escape');await editor.waitFor({state:'detached'});
    await activate(btn('Redact speaker turn at 00:04',heading));const redact=page.getByRole('dialog',{name:'Redact time range'});
    assert.equal(await redact.getByLabel('Start (seconds)').inputValue(),'4');
    assert.equal(await redact.getByLabel('End (seconds)').inputValue(),'14');await activate(btn('Cancel',redact));
    await activate(btn('Play passage at 00:04',heading));await btn('Pause playback').waitFor();
    await page.getByTitle('Combined audio from Google Drive',{exact:true}).waitFor();
    await view(()=>window.testBridge.view.playback.audio_source==='drive_mix');

    await view(()=>document.querySelector('[aria-current="time"]')?.dataset.utterance==='one@0');
    await view(()=>document.querySelector('[aria-current="time"]')?.dataset.utterance==='two@0' && window.testBridge.view.playback.current_passage?.id==='two@0');
    assert.equal(await page.getByLabel('Playback source').locator('option[value="me"]').textContent(),'Chad');
    const speed=page.getByLabel('Playback speed');
    if(mode==='mouse')await speed.selectOption('1.5');else {await tabTo(speed);await page.keyboard.type('1.5');}
    await view(()=>window.testBridge.view.playback.speed>1);
    if (engine==='webkit' && width===1440 && mode==='mouse') {
      const sizing=await page.addStyleTag({content:'.cl-transcript {max-height: 150px !important; overflow-y:auto !important;}'});
      const seek=async position=>page.evaluate(position=>window.testBridge.events('partyline-agent-ui',{
        id:'seek-'+position,action:'playback',arguments:{id:window.testBridge.view.selected_id,position,playing:false}
      }),position);
      const scroller=page.locator('.cl-transcript');
      await seek(54.3);
      await view(()=>document.querySelector('[aria-current="time"]')?.dataset.utterance==='six@0');
      assert.ok(await scroller.evaluate(el=>{
        const box=el.getBoundingClientRect(),line=el.querySelector('[aria-current="time"]').getBoundingClientRect();
        return el.scrollTop>0 && line.bottom<=box.bottom+1 && line.top>=box.top;
      }),'Follow audio did not reveal the current sentence');
      await activate(btn('Following audio'));
      const held=await scroller.evaluate(el=>el.scrollTop);
      await seek(4.3);
      await view(()=>document.querySelector('[aria-current="time"]')?.dataset.utterance==='one@0');
      assert.equal(await scroller.evaluate(el=>el.scrollTop),held,'The transcript moved with following off');
      await sizing.evaluate(el=>el.remove());
    }
    await activate(btn('Close playback'));await activate(btn('Copy transcript'));
    await page.getByText('Transcript copied.',{exact:true}).waitFor();
    assert.ok(await page.evaluate(()=>window.testBridge.requests.some(r=>r.cmd==='cloud_share'&&r.args.content==='transcript'&&r.args.format==='markdown'&&r.args.clipboard)));
    step='notes and Ask';
    await activate(btn('Notes settings'));
    const length=page.getByRole('slider',{name:'Summary length'});
    assert.equal(await length.getAttribute('aria-valuetext'),'Standard');
    await length.focus();await page.keyboard.press('End');
    await view(()=>document.querySelector('[aria-label="Summary length"]')?.getAttribute('aria-valuetext')==='Extended' && window.testBridge.requests.some(r=>r.cmd==='cloud_preferences_update' && r.args.patch.notes_length==='detailed'));
    await page.keyboard.press('Home');
    await view(()=>document.querySelector('[aria-label="Summary length"]')?.getAttribute('aria-valuetext')==='Brief' && window.testBridge.requests.some(r=>r.cmd==='cloud_preferences_update' && r.args.patch.notes_length==='brief'));
    await page.keyboard.press('Escape');
    await activate(btn('Collapse all notes'));await view(()=>document.querySelector('.cl-outline details')&&!document.querySelector('.cl-outline details[open]'));
    await activate(btn('Expand all notes'));await view(()=>!!document.querySelector('.cl-outline details[open]'));
    const decision=page.locator('.cl-outline summary').filter({hasText:'Keep the pilot interviews short enough'});
    const geometries=await decision.evaluate(summary=>{
      const sizes=[summary.style.maxInlineSize,'220px'];
      const label=summary.querySelector('strong').firstChild;
      const body=summary.querySelector('strong').nextSibling;
      const range=document.createRange();
      const results=sizes.map(size=>{
        summary.style.maxInlineSize=size;
        range.setStart(label,0);range.setEnd(label,'Decision'.length);
        const labelBoxes=Array.from(range.getClientRects());
        range.selectNodeContents(body);
        const bodyBoxes=Array.from(range.getClientRects());
        return {labelLines:labelBoxes.length,bodyLines:bodyBoxes.length,
          labelWeight:Number(getComputedStyle(label.parentElement).fontWeight),
          bodyWeight:Number(getComputedStyle(body.parentElement).fontWeight),
          indent:bodyBoxes.at(-1).left-labelBoxes[0].left};
      });
      summary.style.maxInlineSize=sizes[0];
      return results;
    });
    for(const geometry of geometries){
      assert.ok(geometry.labelWeight>geometry.bodyWeight,'Markdown emphasis should apply only to the label');
      assert.equal(geometry.labelLines,1,'Decision label broke in the middle of a word');
      assert.ok(geometry.bodyLines>=2,'Exercise a wrapped decision');
      assert.ok(Math.abs(geometry.indent)<1,'Decision text wrapped in a separate column');
    }
    if(evidence && mode==='mouse' && engine==='webkit') await decision.screenshot({path:path.join(evidence,`decision-${width}.png`)});
    await activate(btn('Ask',nav));const ask=page.getByRole('region',{name:'Chat with recordings'});
    const input=ask.getByRole('textbox',{name:'Your question'});
    await view(()=>{const el=document.querySelector('.cl-chat-history');return el && el.scrollHeight>el.clientHeight&&el.scrollHeight-el.clientHeight-el.scrollTop<3;});
    const box=await input.boundingBox();assert.ok(box && box.y+box.height<=height && box.y>=0,'Composer clipped');
    await activate(btn('This conversation',ask));await type(input,'What is the review date?');
    await activate(btn('Close recording chat'));await activate(btn('Ask',nav));
    assert.equal(await input.inputValue(),'What is the review date?');
    assert.equal(await btn('This conversation',ask).getAttribute('aria-pressed'),'true');
    if(mode==='mouse')await activate(btn('Ask',ask));else {await tabTo(input);await page.keyboard.press('Enter');}
    await ask.getByText('Thursday is the review date.',{exact:true}).waitFor();await screenshot('ask');
    assert.ok(await page.evaluate(()=>window.testBridge.requests.some(r=>r.cmd==='cloud_chat_ask'&&r.args.meetingId==='design')));
    step='archive, calendar and settings';
    await activate(btn('Archive',nav));const archive=page.getByLabel('Private meeting archive');
    await type(archive.getByLabel('Search archive'),'Pilot');await activate(btn('Pilot interview planning',archive));
    await activate(btn('Open recording',archive));await meeting.waitFor();
    await activate(btn('Calendar',nav));const calendar=page.getByLabel('Calendar and meeting detection');
    await calendar.getByText('Pilot interviews',{exact:true}).waitFor();
    const first=await calendar.locator('.cl-calendar-section h3').first().textContent();assert.equal(first,'Link this recording');
    await activate(btn('Close calendar'));await activate(btn('Settings',nav));
    const settings=page.getByRole('dialog',{name:'PartyLine settings'});await settings.getByText('Google Drive backup',{exact:true}).waitFor();
    await activate(btn('Connect Google Drive',settings));
    await activate(btn('Use Drive for new recordings · test@example.com',settings));
    await settings.getByText('test@example.com · My Drive/vault/resources/call-recordings',{exact:true}).waitFor();
    const automatic=settings.getByRole('checkbox',{name:'Back up recordings to Drive automatically'});
    assert.ok(await automatic.isChecked());
    await settings.getByText(/keeps the local audio for recovery/).waitFor();
    if(mode==='mouse')await automatic.click();else {await tabTo(automatic);await page.keyboard.press('Space');}
    await page.waitForFunction(()=>document.querySelector('.cl-settings .cl-check input')?.checked===false);
    await screenshot('drive');
    await activate(btn('Keep new recordings on this Mac',settings));
    await btn('Connect Google Drive',settings).waitFor();
    await activate(settings.locator('summary').filter({hasText:'Agents · Control'}));
    const select=settings.locator('select#agent-access');
    assert.equal(await select.inputValue(),'control');
    if(mode==='mouse')await select.selectOption('read');else {await tabTo(select);await page.keyboard.press('r');}
    await settings.getByText('Agents · Read only',{exact:true}).waitFor();
    if(mode==='mouse')await select.selectOption('control');else {
      // macOS keeps native select typeahead across focus changes. Start a fresh search.
      await page.waitForTimeout(1300);
      await tabTo(select);await page.keyboard.press('c');
    }
    await settings.getByText('Agents · Control',{exact:true}).waitFor();
    await activate(btn('Connections',settings));const connections=page.getByRole('dialog',{name:'Connections',exact:true});
    await connections.waitFor();await page.keyboard.press('Escape');await connections.waitFor({state:'detached'});
    await activate(btn('Close settings'));await meeting.waitFor();
    step='agent parity';
    await page.evaluate(()=>window.testBridge.events('partyline-agent-ui',{id:'open-archive',action:'workspace',arguments:{panel:'archive'}}));
    await archive.waitFor();await view(()=>window.testBridge.result?.ok && window.testBridge.view.workspace.panel==='archive');
    await page.evaluate(()=>window.testBridge.events('partyline-agent-ui',{id:'show-editor',action:'workspace',arguments:{panel:'transcript',turn_id:'two'}}));
    const turnEditor=page.getByRole('dialog',{name:'Edit transcript turn'});
    await turnEditor.waitFor();await view(()=>window.testBridge.view.workspace.panel==='transcript');assert.match(await turnEditor.getByRole('textbox').inputValue(),/Twenty minutes/);
    await page.keyboard.press('Escape');await turnEditor.waitFor({state:'detached'});
    await page.evaluate(()=>window.testBridge.events('partyline-agent-ui',{id:'show-paragraph',action:'workspace',arguments:{panel:'paragraph',paragraph_id:'one@0'}}));
    const paragraphEditor=page.getByRole('dialog',{name:'Edit paragraph'});
    await paragraphEditor.waitFor();assert.match(await paragraphEditor.getByRole('textbox').inputValue(),/first interview short.*Twenty minutes/);
    await view(()=>window.testBridge.view.workspace.panel==='paragraph');await activate(btn('Cancel',paragraphEditor));
    await page.evaluate(()=>window.testBridge.events('partyline-agent-ui',{id:'group-edit',action:'workspace',arguments:{panel:'speaker_turn',group_id:'one'}}));
    await editor.waitFor();assert.equal(await editor.getByRole('textbox').count(),2);
    assert.ok(await btn('Save',editor).isDisabled());
    const correction='The pilot starts this week.';
    await type(editor.getByRole('textbox').nth(1),correction);
    await activate(btn('Save',editor));await editor.waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(()=>window.testBridge.requests.findLast(r=>r.cmd==='cloud_edit').args.edit),{
      kind:'speaker_turn',changes:[{parts:[{turn_id:'follow-up',first:0,count:1}],text:correction}]
    });
    async function prepareEdits(id,paragraph_id,text) {
      await page.evaluate(({id,paragraph_id,text})=>window.testBridge.events('partyline-agent-ui',{
        id,action:'workspace',arguments:{action:'speaker_changes',id:'design',group_id:'one',changes:[{paragraph_id,text}]}
      }),{id,paragraph_id,text});
      await view(key=>window.testBridge.result?.id===key,id);
      return page.evaluate(()=>window.testBridge.result);
    }
    const selection=await prepareEdits('allowed','follow-up@0','New correction.');
    assert.deepEqual(selection.result.changes,[{parts:[{turn_id:'follow-up',first:0,count:1}],text:'New correction.'}]);
    assert.equal((await prepareEdits('other-turn','five@0','Wrong turn.')).ok,false);
    async function draftRequest(args) {
      const id='draft-'+Math.random();
      await page.evaluate(({id,args})=>window.testBridge.events('partyline-agent-ui',{id,action:'chat_draft',arguments:args}),{id,args});
      await view(id=>window.testBridge.result?.id===id,id);
      return page.evaluate(()=>window.testBridge.result);
    }
    const empty=await draftRequest({action:'draft'});
    const prepared=await draftRequest({action:'prepare',expected_revision:empty.result.revision,question:'Review before sending',meeting_id:'design'});
    assert.ok(prepared.ok);assert.equal(await input.inputValue(),'Review before sending');
    assert.equal(await btn('This conversation',ask).getAttribute('aria-pressed'),'true');
    const outdated=await draftRequest({action:'prepare',expected_revision:empty.result.revision,question:'Outdated change'});
    assert.equal(outdated.ok,false);assert.equal(await input.inputValue(),'Review before sending');
    await type(input,'Hand-edited question');
    const edited=await draftRequest({action:'draft'});assert.equal(edited.result.question,'Hand-edited question');
    assert.notEqual(edited.result.revision,prepared.result.revision);
    const wrongScope=await draftRequest({action:'prepare',expected_revision:edited.result.revision,meeting_id:'week',question:'Wrong meeting'});
    assert.equal(wrongScope.ok,false);
    assert.ok(await page.evaluate(()=>!JSON.stringify(window.testBridge.view).includes('Hand-edited question')));
    assert.equal(await page.evaluate(()=>window.testBridge.requests.filter(r=>r.cmd==='cloud_chat_ask').length),1);
    assert.deepEqual(errors,[]);console.log(`PASS ${engine} ${width}×${height} ${mode}: 5/5 journeys`);
  } catch(e){console.error((await page.locator('body').innerText()).slice(0,1100));throw Error(`${engine} ${width} ${mode} / ${step}: ${e.message}; page errors: ${errors.join(', ')}`,{cause:e});}
  finally {await page.close();}
}
(async()=>{
  for(const engine of (process.env.PARTYLINE_UX_ENGINES?.split(',')||['webkit','chromium'])){
    const browser=await engines[engine].launch();
    try{for(const [w,h] of screens)for(const mode of modes)await walk(browser,engine,w,h,mode);}
    finally{await browser.close();}
  }
})().catch(err=>{console.error(err.message);process.exitCode=1;});
