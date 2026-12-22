import { stamp } from './types';
import { Mic, Pause, Play, Square } from 'lucide-react';

export default function RecordingControls({ status, elapsed, busy, start, pause, stop }: {
  status: string | undefined;
  elapsed: number;
  busy: boolean;
  start: () => void;
  pause: (paused: boolean) => void;
  stop: () => void;
}) {
  if (status === 'finishing') {
    return <p className="cl-recording-finishing" role="status">Saving audio…</p>;
  }

  if (status === 'recording' || status === 'paused' || status === 'connecting') {
    const paused = status === 'paused';
    return <div className="cl-recording-controls" role="group" aria-label="Recording controls">
      {status !== 'connecting' && <button type="button" className="cl-button" disabled={busy}
        onClick={() => pause(!paused)}>
        {paused ? <Play size={16} /> : <Pause size={16} />}
        {paused ? 'Resume' : 'Pause'}
      </button>}
      <button type="button" className="cl-button cl-stop" disabled={busy} onClick={stop}>
        <Square size={14} fill="currentColor" /> Stop
      </button>
      <span className="cl-live-state" data-status={status}>
        <i/><span role="status">{paused ? 'Paused' : status === 'connecting' ? 'Connecting' : 'Recording'}</span><time>{stamp(elapsed)}</time>
      </span>
    </div>;
  }

  return <button type="button" className="cl-button cl-primary cl-new" disabled={busy} onClick={start}>
    <Mic size={17} /> Start recording
  </button>;
}
