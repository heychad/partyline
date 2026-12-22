import { useLayoutEffect, useRef } from 'react';
import { ArrowDown, Copy, EyeOff, Mic, Pencil } from 'lucide-react';
import type { Meeting, Row } from './types';
import { speakerName, stamp } from './types';
import { type SpeakerFocus, type SpeakerGroup, type TranscriptParagraph } from './transcript';
import { TranscriptFollower } from './follow';

type PlaybackProps = {
  meeting: Meeting; unavailable: (row: Row) => boolean; play: (position: number) => void;
};
type SpeakerActions = {
  edit: (group: SpeakerGroup) => void; redact: (group: SpeakerGroup) => void;
};
function PassageTime({row, meeting, unavailable, play}: PlaybackProps & {row: Row}) {
  const time = stamp(row.start);
  return <button type="button" className="cl-passage-time" aria-label={`Play passage at ${time}`} title={`Play from ${time}`}
    disabled={unavailable(row)} onClick={() => play(Math.max(meeting.trim_start ?? 0, row.start))}><time>{time}</time></button>;
}
function SpeakerHeadingActions({group, edit, redact, ...playback}: PlaybackProps & SpeakerActions & {group: SpeakerGroup}) {
  const first = group.paragraphs[0].fragments[0];
  const start = stamp(first.start);
  return <span className="cl-passage-actions">
    <PassageTime row={first} {...playback}/>
    <button type="button" className="cl-passage-icon" aria-label={`Edit speaker turn at ${start}`} title="Edit speaker turn"
      onClick={() => edit(group)}><Pencil size={14} aria-hidden="true"/></button>
    <button type="button" className="cl-passage-icon" aria-label={`Redact speaker turn at ${start}`} title="Redact speaker turn"
      onClick={() => redact(group)}><EyeOff size={14} aria-hidden="true"/></button>
  </span>;
}

function TranscriptBlock({paragraph, meeting, continuation, editable, groupStart, jumpAnchor, playingId, unavailable, play}:
  PlaybackProps & { paragraph: TranscriptParagraph; continuation: boolean; editable: boolean; groupStart: number; jumpAnchor?: string | null; playingId?: string | null }) {
  function listen(row: Row) {
    if (!unavailable(row)) play(Math.max(meeting.trim_start ?? 0, row.start));
  }
  const start = stamp(paragraph.fragments[0].start);
  const redacted = paragraph.fragments.some(row => meeting.redactions?.some(range => row.start < range.end && row.end > range.start));
  const partial = paragraph.fragments.some(row => !row.final);
  return <div className="cl-paragraph">
    <p>
      {continuation && start !== stamp(groupStart) && (editable
        ? <PassageTime row={paragraph.fragments[0]} meeting={meeting} unavailable={unavailable} play={play}/>
        : <time className="cl-inline-time">{start} </time>)}
      {paragraph.fragments.map((row, i) => <span key={row.id} className={!row.final ? 'cl-partial' : undefined}>
        {i > 0 ? ' ' : ''}
        <span className={row.id === jumpAnchor ? 'cl-passage cl-current-utterance' : 'cl-passage'}
          aria-current={row.id === playingId ? 'time' : undefined}
          data-utterance={row.id} role="button" tabIndex={unavailable(row) ? -1 : 0} aria-disabled={unavailable(row)}
          aria-label={`Listen at ${stamp(row.start)}: ${row.text}`}
          onClick={() => listen(row)}
          onKeyDown={e => { if (!unavailable(row) && ['Enter', ' '].includes(e.key)) { e.preventDefault(); listen(row); } }}>
          {row.text}
        </span>
      </span>)}
      {redacted && <span className="cl-inline-status cl-redacted">Contains redacted text</span>}
      {partial && <span className="cl-inline-status cl-muted">Live</span>}
    </p>
  </div>;
}

export default function TranscriptPane({ meeting, groups, active, working = active, independent, follow, setFollow, play, edit, redact, copy, copying, navigation, listening = false, playingId }: {
  meeting: Meeting; groups: SpeakerGroup[]; active: boolean; working?: boolean; independent: boolean; follow: boolean;
  setFollow: (enabled: boolean) => void; play: (position: number) => void;
  edit: SpeakerActions['edit']; redact: SpeakerActions['redact'];
  copy: () => void; copying: boolean;
  listening?: boolean; playingId?: string | null;
  navigation?: {
    focus: SpeakerFocus; speakers: { id: string; name: string }[]; count: number; position: number;
    select: (speaker: string) => void; move: (direction: 'previous' | 'next') => void;
  };
}) {
  const viewport = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const follower = useRef<TranscriptFollower>();
  const lastMeeting = useRef<string>();
  const callback = useRef(setFollow); callback.current = setFollow;
  const touchY = useRef<number>();
  useLayoutEffect(() => {
    if (!viewport.current || !content.current) return;
    const scroller = independent ? viewport.current : viewport.current.closest<HTMLElement>('.cl-main') ?? viewport.current;
    const controller = new TranscriptFollower(scroller, value => callback.current(value));
    const onScroll = () => controller.scrolled();
    scroller.addEventListener('scroll', onScroll);
    follower.current = controller;
    if (lastMeeting.current !== meeting.id && !active) scroller.scrollTop = 0;
    lastMeeting.current = meeting.id;
    controller.set(active && follow);
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => controller.contentChanged()); });
    observer.observe(content.current); observer.observe(scroller);
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); follower.current = undefined; };
  }, [meeting.id, independent, active]);
  useLayoutEffect(() => { follower.current?.set(active && follow); }, [active, follow, groups]);
  const jumpAnchor = navigation?.focus.anchor;
  useLayoutEffect(() => {
    if (!jumpAnchor || !content.current) return;
    const fragment = [...content.current.querySelectorAll<HTMLElement>('[data-utterance]')]
      .find(node => node.dataset.utterance === jumpAnchor);
    fragment?.scrollIntoView({ block: 'center' });
  }, [jumpAnchor]);
  useLayoutEffect(() => {
    if (!playingId || !follow || !listening || !viewport.current) return;
    const current = content.current?.querySelector<HTMLElement>('[aria-current="time"]');
    if (!current) return;
    const scroller = independent ? viewport.current : viewport.current.closest<HTMLElement>('.cl-main') ?? viewport.current;
    const area = scroller.getBoundingClientRect();
    const line = current.getBoundingClientRect();
    const header = current.closest('article')?.querySelector('.cl-speaker-heading')?.getBoundingClientRect().height ?? 0;
    if (line.top < area.top + header || line.bottom > area.bottom) {
      scroller.scrollTop += line.top - area.top - Math.max(header + 4, area.height * 0.28);
    }
  }, [playingId, follow, listening, independent]);
  const unavailable = (row: Row) => working || !!meeting.deleted_at || row.start >= (meeting.trim_end ?? meeting.duration) || row.end <= (meeting.trim_start ?? 0);
  const editable = !working && !meeting.deleted_at;
  const hasTranscript = groups.some(group => group.paragraphs.some(paragraph => paragraph.fragments.some(row => row.final)));
  return <section className="cl-panel cl-transcript-panel" aria-label="Transcript">
    <div className="cl-panel-heading">
      <h2>Transcript</h2>
      <div className="cl-actions">
        {(active || listening) && <button type="button" className={`cl-follow ${follow ? 'enabled' : ''}`} aria-pressed={follow} onClick={() => setFollow(!follow)}><ArrowDown size={14} />{active ? (follow ? 'Following live' : 'Follow live') : (follow ? 'Following audio' : 'Follow audio')}</button>}
        <button type="button" className="cl-text-button" title="Copy transcript as Markdown"
          disabled={copying || !hasTranscript || !!meeting.deleted_at} onClick={copy}><Copy size={14}/>Copy transcript</button>
      </div>
    </div>
    {navigation && navigation.speakers.length > 0 && <div className="cl-speaker-navigation" role="group" aria-label="Find a speaker's turns">
      <select aria-label="Highlight speaker" value={navigation.focus.speaker}
        onChange={event => navigation.select(event.target.value)}>
        <option value="">All speakers</option>
        {navigation.speakers.map(speaker => <option key={speaker.id} value={speaker.id}>{speaker.name}</option>)}
      </select>
      {navigation.focus.speaker && <>
        <button type="button" className="cl-button" disabled={navigation.count === 0 || navigation.position === 1}
          onClick={() => navigation.move('previous')}>Previous</button>
        <button type="button" className="cl-button" disabled={navigation.count === 0 || navigation.position === navigation.count}
          onClick={() => navigation.move('next')}>Next</button>
        <span role="status">{navigation.position > 0 ? `${navigation.position} of ${navigation.count}` : `${navigation.count} turns`}</span>
      </>}
    </div>}
    <div className="cl-scroll cl-transcript" ref={viewport} tabIndex={0} aria-label="Transcript passages"
      onScroll={() => follower.current?.scrolled()}
      onWheel={e => { if (listening && follow && e.deltaY) setFollow(false); else if (e.deltaY < 0) follower.current?.upwardIntent(); }}
      onKeyDown={e => { if (listening && follow && ['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key)) setFollow(false); else if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) follower.current?.upwardIntent(); }}
      onTouchStart={e => { touchY.current = e.touches[0]?.clientY; }}
      onTouchMove={e => { const y = e.touches[0]?.clientY; if (listening && follow && y !== touchY.current) setFollow(false); else if (y !== undefined && touchY.current !== undefined && y > touchY.current + 2) follower.current?.upwardIntent(); touchY.current = y; }}>
      <div ref={content}>
        {!groups.length && <div className="cl-empty"><Mic size={23} /><p>{active ? 'Words will appear as people speak.' : 'No transcript was captured.'}</p></div>}
        {groups.map(group => <article className={`cl-speaker-group${navigation?.focus.speaker === group.speaker ? " cl-speaker-highlight" : ""}`} key={group.id}>
          <div className="cl-speaker-heading">
            <span className={`cl-avatar ${group.speaker === 'me' ? 'cl-me' : 'cl-them'}`}>
              {speakerName(meeting, group.speaker).split(/\s+/).map(word => word[0]).slice(0, 2).join('')}
            </span>
            <span className={`cl-speaker ${group.speaker === 'me' ? 'cl-me' : 'cl-them'}`} title={speakerName(meeting, group.speaker)}>
              {speakerName(meeting, group.speaker)}
            </span>
            {editable
              ? <SpeakerHeadingActions group={group} meeting={meeting} unavailable={unavailable} play={play} edit={edit} redact={redact}/>
              : <time>{stamp(group.start)}</time>}
          </div>
          {group.paragraphs.map((paragraph, index) => <TranscriptBlock continuation={index > 0} key={paragraph.id} paragraph={paragraph}
            playingId={playingId} groupStart={group.start} meeting={meeting} editable={editable} jumpAnchor={jumpAnchor}
            unavailable={unavailable} play={play}/>)}
        </article>)}
      </div>
    </div>
  </section>;
}
