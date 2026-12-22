'use client';

import { useState } from 'react';
import { DriveBackupAction, DriveBackupStatus, useBackup } from './DriveBackup';
import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, Play } from 'lucide-react';
import type { Edit } from './SavedMeetingTools';
import { stamp, type Meeting } from './types';

type Channel = 'both' | 'me' | 'remote';
type Actions = {
  edit: (edit: Edit) => void;
  perform: (edit: Edit) => void;
  play: (position: number) => void;
  share: () => void;
  startRecovery: (channel: Channel) => void;
  cancelRecovery: () => void;
  startBackup: () => void;
};

const recordingLabels: Record<string, string> = {
  connecting: 'Connecting',
  recording: 'Recording',
  paused: 'Paused',
  finishing: 'Saving audio',
  processing: 'Finishing transcript and notes',
  complete: 'Saved',
  interrupted: 'Interrupted',
};
const recoveryLabels: Record<string, string> = {
  cancelled: 'Recovery cancelled',
  interrupted: 'Recovery interrupted',
  failed: 'Recovery failed',
};

export function RecoveryOptions({busy, recovery, channel, setChannel, start, cancel}: {
  busy: boolean;
  recovery: Meeting['recovery'];
  channel: Channel;
  setChannel: (channel: Channel) => void;
  start: (channel: Channel) => void;
  cancel: () => void;
}) {
  const running = recovery?.status === 'running';
  return <>
    <h3>Recover transcript</h3>
    <p className="cl-field-hint">AssemblyAI receives the original audio, including trimmed and redacted passages. Recovery replaces the transcript. You can undo it. Provider charges apply.</p>
    <label>Audio source
      <select value={channel} disabled={running} onChange={event => setChannel(event.target.value as Channel)}>
        <option value="both">Both channels</option>
        <option value="me">Microphone</option>
        <option value="remote">Mac audio</option>
      </select>
    </label>
    <div className="cl-actions">
      {running
        ? <button type="button" className="cl-button" onClick={cancel}>Cancel recovery</button>
        : <button type="button" className="cl-button cl-primary" disabled={busy} onClick={() => start(channel)}>Recover transcript</button>}
    </div>
    {running && <p className="cl-field-hint">{recovery.phase} · {recovery.progress}%</p>}
    {recovery?.error && <p className="cl-error" role="alert">{recovery.error}</p>}
    {recovery?.status === 'complete' && <p className="cl-field-hint">Confirm recovered speakers and refresh notes before sharing.</p>}
  </>;
}

export default function RecordingActionBar({meeting, elapsed, busy, working, actions}: {
  meeting: Meeting;
  elapsed: number;
  busy: boolean;
  working: boolean;
  actions: Actions;
}) {
  const available = !working && !meeting.deleted_at;
  const backup = useBackup(meeting.id, available);
  const [channel, setChannel] = useState<Channel>('both');
  const [moreOpen, setMoreOpen] = useState(false);
  const start = meeting.trim_start ?? 0;
  const end = meeting.trim_end ?? meeting.duration;
  const recovery = meeting.recovery;
  const recovering = recovery?.status === 'running';
  const recoveryLabel = recovering ? `Recovering ${recovery.progress}%`
    : recoveryLabels[recovery?.status ?? ''] ?? (meeting.recovery_needed ? 'Recovery recommended' : 'Recover');

  function fromMore(action: () => void) {
    setMoreOpen(false);
    action();
  }

  return <div className="cl-recording-action-bar">
    {available && <div className="cl-recording-actions" role="group" aria-label="Recording actions">
      <button type="button" className="cl-button" onClick={() => actions.play(start)}><Play size={14}/>Listen</button>
      <button type="button" className="cl-button cl-quiet" onClick={() => actions.edit({kind:'details',title:meeting.title,participants:meeting.participants})}>Edit</button>
      <button type="button" className="cl-button cl-quiet" onClick={() => actions.edit({kind:'trim',start,end})}>Trim</button>
      <button type="button" className="cl-button cl-quiet" onClick={actions.share}>Share</button>
      <Popover.Root>
        <Popover.Trigger className="cl-button cl-quiet" aria-label={recoveryLabel === 'Recover' ? 'Recover transcript' : undefined}>
          {recoveryLabel}<ChevronDown size={12}/>
        </Popover.Trigger>
        <Popover.Content className="cl-popover cl-recording-popover cl-recovery-popover" align="start" sideOffset={6} aria-label="Transcript recovery">
          <RecoveryOptions busy={busy} recovery={recovery} channel={channel} setChannel={setChannel} start={actions.startRecovery} cancel={actions.cancelRecovery}/>
        </Popover.Content>
      </Popover.Root>
      <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
        <Popover.Trigger className="cl-button cl-quiet" aria-label="More recording actions">More<ChevronDown size={12}/></Popover.Trigger>
        <Popover.Content className="cl-popover cl-recording-popover cl-recording-more" align="start" sideOffset={6} aria-label="More recording actions">
          <DriveBackupAction backup={backup} busy={busy} start={() => fromMore(actions.startBackup)}/>
          <button type="button" className="cl-button cl-quiet" onClick={() => fromMore(() => actions.edit({kind:'redact',start,end}))}>Redact range</button>
          {meeting.redactions?.map(range => <button type="button" key={range.id} className="cl-button cl-quiet" onClick={() => fromMore(() => actions.perform({kind:'unredact',redaction_id:range.id}))}>
            Unredact {stamp(range.start)}–{stamp(range.end)}
          </button>)}
          <button type="button" className="cl-button cl-quiet" disabled={meeting.undo_version == null} onClick={() => fromMore(() => actions.perform({kind:'undo'}))}>Undo last edit</button>
          <button type="button" className="cl-button cl-quiet cl-stop" onClick={() => fromMore(() => actions.edit({kind:'trash'}))}>Move to Trash</button>
        </Popover.Content>
      </Popover.Root>
    </div>}
    {!working && meeting.deleted_at && <button type="button" className="cl-button" onClick={() => actions.perform({kind:'restore'})}>Restore recording</button>}
    <div className="cl-recording-status" role="group" aria-label="Recording status">
      <span className="cl-status">
        <i className={meeting.status === 'recording' ? 'live' : ''} aria-hidden="true"/>
        {meeting.deleted_at ? 'In Trash' : recordingLabels[meeting.status] ?? meeting.status}
        <span>{stamp(elapsed)}</span>
      </span>
      {available && (meeting.trim_start || meeting.trim_end) ? <span>Trimmed {stamp(start)}–{stamp(end)}</span> : null}
      <DriveBackupStatus backup={backup}/>
    </div>
  </div>;
}
