import { ArrowUp } from 'lucide-react';
import { stamp } from './types';

export type ChatSource = { meeting_id: string; title: string; start: number; end: number; text: string };

export function ChatCitations({ sources, indices, open }: {
  sources: ChatSource[];
  indices: number[];
  open: (source: ChatSource) => void;
}) {
  return <div className="cl-citations">{indices.map(index => {
    const source = sources[index - 1];
    return source ? <button className="cl-text-button" key={index} onClick={() => open(source)}>
      [{index}] {source.title} · {stamp(source.start)}
    </button> : null;
  })}</div>;
}

export function ChatComposer({ question, setQuestion, currentMeetingId, scopedMeetingId, setScopedMeetingId, busy, error, submit }: {
  question: string; setQuestion: (value: string) => void;
  scopedMeetingId: string | null; setScopedMeetingId: (id: string | null) => void;
  currentMeetingId: string | null; busy: boolean; error: string;
  submit: (meetingId: string | null) => void;
}) {
  const currentOnly = scopedMeetingId !== null && scopedMeetingId === currentMeetingId;
  const disabled = busy || !question.trim();
  return <form onSubmit={event => { event.preventDefault(); if (!disabled) submit(currentOnly ? currentMeetingId : null); }}>
    {currentMeetingId && <div className="cl-chat-scope" role="group" aria-label="Search scope">
      <button type="button" aria-pressed={!currentOnly} onClick={() => setScopedMeetingId(null)}>All conversations</button>
      <button type="button" aria-pressed={currentOnly} onClick={() => setScopedMeetingId(currentMeetingId)}>This conversation</button>
    </div>}
    <div className="cl-compose-box"><textarea aria-label="Your question" autoFocus rows={2} maxLength={2000} value={question}
      onChange={event => setQuestion(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        if (!disabled && !event.repeat) event.currentTarget.form?.requestSubmit();
      }} placeholder="Ask about your recordings…" />
      <button type="submit" aria-label="Ask" title="Send question" className="cl-send" disabled={disabled}><ArrowUp size={17}/></button>
    </div>
    {error && <p className="cl-error" role="alert">{error}</p>}

  </form>;
}
