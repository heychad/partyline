import {test} from 'node:test';
import assert from 'node:assert/strict';
import {outline,resized,defaults,refreshRates,refreshIntervalLabel,notesLengths} from '../../../frontend/src/components/cloud/workspace.ts';
import {transcriptRows,speakerName} from '../../../frontend/src/components/cloud/types.ts';
test('outline grows under stable topic IDs and preserves nested headings',()=>{
 const initial=outline('## Plan\n- Ship\n  - Test\n### Owners\n- Chad');
 const updated=outline('## Plan\n- Ship\n  - Test\n  - Release\n### Owners\n- Chad\n## Follow-up\n- Tomorrow');
 assert.equal(initial[0].id,updated[0].id);assert.equal(initial[0].children[0].id,updated[0].children[0].id);assert.equal(updated[1].title,'Follow-up');
 assert.equal(outline('```md\n## not a heading\n```').length,1);
});
test('resize bounds and manual refresh preserve a usable layout',()=>{assert.equal(resized(50,90,20,80),80);assert.equal(resized(225,-1000,150,400),150);assert.equal(resized(225,65,150,400),290);assert.equal(defaults.notes_seconds,300);assert.deepEqual(refreshRates.map(refreshIntervalLabel),["1 min","3 min","5 min","10 min","Manual"]);assert.deepEqual(notesLengths,["brief","balanced","detailed"]);});
test('transcript uses confirmed merged identity while retaining turn IDs',()=>{
 const m={names:{'remote:0:A':'Chad'},speaker_aliases:{'remote:0:B':'remote:0:A'},turns:{b:{id:'b',channel:'remote',speaker:'remote:0:B',text:'hello',start:1,end:2,final_text:true,words:[{text:'hello',start:1,end:2,speaker:'remote:0:B'}]}}};
 assert.equal(speakerName(m,'remote:0:B'),'Chad');const rows=transcriptRows(m);assert.equal(rows[0].speaker,'remote:0:A');assert.equal(rows[0].turn_id,'b');
});

import {transcriptGroups,transcriptPage,paragraphSelection,playbackTimeline,currentPassage} from '../../../frontend/src/components/cloud/transcript.ts';
import {TranscriptFollower} from '../../../frontend/src/components/cloud/follow.ts';
import {outlineDocument,expanded,emptyOutline} from '../../../frontend/src/components/cloud/outline.ts';
const row=(id,text,start,end,speaker='remote:0:A')=>({id,turn_id:id,text,start,end,speaker,channel:'remote',final:true});
test('paragraphs join provider fragments without rewriting, retain source IDs, and split speaker stretches',()=>{
 const rows=[row('a','But increasingly, what happens next',0,10),row('b','is where things change. People do their own research.',10,20),row('c','They check your website.',23,27),row('d','Yes, exactly.',28,30,'me'),row('e','And your reviews.',31,34)];
 const groups=transcriptGroups(rows);
 assert.equal(groups.length,3);assert.equal(groups[0].paragraphs.length,2);
 assert.equal(groups[0].paragraphs[0].fragments.map(f=>f.text).join(' '),'But increasingly, what happens next is where things change. People do their own research.');
 assert.deepEqual([...new Set(groups[0].paragraphs[0].fragments.map(f=>f.turn_id))],['a','b']);
 assert.equal(groups[1].speaker,'me');assert.equal(groups[2].id,'e');
 assert.equal(transcriptPage(groups,0,1).next_offset,1);assert.equal(transcriptPage(groups,2,1).next_offset,null);
 assert.throws(()=>transcriptPage(groups,-1,10));assert.throws(()=>transcriptPage(groups,0,101));
});
test('sentence splitting uses original word timing and keeps partial speakers separate',()=>{
 const r=row('a','Hello there. Next sentence.',1,5);r.words=[{text:'Hello',start:1,end:2},{text:'there.',start:2,end:3},{text:'Next',start:3.2,end:4},{text:'sentence.',start:4,end:5}];
 const groups=transcriptGroups([r,{...row('b','Still speaking',5,7,'remote:0:PENDING'),final:false}]);
 assert.equal(groups[0].paragraphs[0].fragments[1].start,3.2);assert.equal(groups[1].speaker,'remote:0:PENDING');assert.equal(groups[1].paragraphs[0].fragments[0].final,false);
});
test('following stays attached to growing text and resized panes, but respects upward user movement',()=>{
 const viewport={scrollTop:0,scrollHeight:1000,clientHeight:400};const changes=[];const follow=new TranscriptFollower(viewport,value=>changes.push(value));
 follow.set(true);assert.equal(viewport.scrollTop,600);
 viewport.scrollHeight=1100;follow.contentChanged();assert.equal(viewport.scrollTop,700);follow.scrolled();assert.deepEqual(changes,[]);
 viewport.clientHeight=350;follow.contentChanged();assert.equal(viewport.scrollTop,750);
 viewport.scrollTop=500;follow.scrolled();assert.deepEqual(changes,[false]);
 viewport.scrollHeight=1500;follow.contentChanged();assert.equal(viewport.scrollTop,500);
 follow.set(true);assert.equal(viewport.scrollTop,1150);follow.upwardIntent();assert.equal(follow.enabled,false);
});
test('outline IDs survive content updates, reordering, punctuation changes and nested additions',()=>{
 const before=outlineDocument('## Plan!\n- Ship\n  - Test\n## Owners\n- Chad',emptyOutline);
 const after=outlineDocument('## Owners\n- Chad\n## Plan\n- Ship\n  - Test\n  - Release\n- Document',emptyOutline);
 assert.deepEqual(before.nodes.map(x=>x.id).sort(),after.nodes.map(x=>x.id).sort());
 const collapsed={default_collapsed:true,overrides:{[before.nodes[0].id]:true}};
 const refreshed=outlineDocument('## Plan\n- Ship\n  - Test\n  - Release\n## New topic\n- One',collapsed);
 assert.equal(refreshed.nodes[0].expanded,true);assert.equal(refreshed.nodes.at(-1).expanded,false);assert.equal(expanded(collapsed,'new'),false);
});

test('paragraph targets include every displayed word exactly once, including legacy whole turns',()=>{
 const original=row('a','First sentence. Second sentence.',1,6);
 original.words=['First','sentence.','Second','sentence.'].map((text,i)=>({text,start:i+1,end:i+2}));
 original.first_word=2;
 const paragraph=transcriptGroups([original,row('b','A different turn.',5,8)])[0].paragraphs[0];
 const selection=paragraphSelection(paragraph);
 assert.deepEqual(selection.parts,[{turn_id:'a',first:2,count:4},{turn_id:'b',first:0,count:1}]);
 assert.deepEqual([selection.start,selection.end,selection.text],[1,8,'First sentence. Second sentence. A different turn.']);
});
test('playback highlight uses original time and channel, clears in silence and redactions, and seeks backward',()=>{
 const a=row('a','Long turn.',4,12);
 const b={...row('b','Interruption.',6,8,'me'),channel:'me'};
 const timeline=playbackTimeline(transcriptGroups([a,b,row('c','Last.',14,16)]));
 const select=(t,ch='both',hidden=[])=>currentPassage(timeline,t,ch,hidden)?.turn_id;
 assert.deepEqual([select(4),select(6),select(6,'remote'),select(8),select(12),select(14),select(5),select(6,'me',[{start:6,end:7}])],['a','b','a','a',undefined,'c','a',undefined]);
});
import {speakerUtterances, stepSpeaker} from '../../../frontend/src/components/cloud/transcript.ts';
test('speaker navigation steps through utterances in the full transcript without duplicating sentences', () => {
 const rows = [
  {id:'one',turn_id:'one',speaker:'me',text:'First. Next sentence.',start:0,end:2},
  {id:'other',turn_id:'other',speaker:'remote:0:A',text:'Interruption.',start:2,end:3},
  {id:'two',turn_id:'two',speaker:'me',text:'Last.',start:3,end:4},
 ];
 const groups = transcriptGroups(rows);
 const utterances = speakerUtterances(groups,'me');
 assert.equal(groups.length,3);
 assert.equal(utterances.length,2);
 assert.equal(stepSpeaker(utterances,null,'next').turn_id,'one');
 assert.equal(stepSpeaker(utterances,utterances[0].id,'next').turn_id,'two');
 assert.equal(stepSpeaker(utterances,utterances[1].id,'previous').turn_id,'one');
 assert.equal(stepSpeaker(utterances,utterances[1].id,'next'),null);
});

test('speaker edit resolves changed paragraphs inside one consecutive speaker turn',async()=>{
 const {speakerChanges}=await import('../../../frontend/src/components/cloud/transcript.ts');
 const [group]=transcriptGroups([
   row('one','First.',0,1),row('two','Second.',5,6),
   {...row('three','An interruption.',7,8),speaker:'someone else'},row('four','Back again.',9,10)
 ]);
 const edit=(paragraph_id,text)=>({paragraph_id,text});
 assert.deepEqual(speakerChanges(group,[edit('two@0','Changed.'),edit('one@0','First.')]),[
   {parts:[{turn_id:'two',first:0,count:1}],text:'Changed.'}
 ]);
 assert.throws(()=>speakerChanges(group,[edit('four@0','Wrong turn.')]),/outside/);
 assert.throws(()=>speakerChanges(group,[edit('two@0','A'),edit('two@0','B')]),/distinct/);
 assert.throws(()=>speakerChanges(group,[edit('one@0','First.')]),/No transcript changes/);
});
