import { useLayoutEffect, useRef, useState } from 'react';

export type ChatDraft = { question: string; meeting_id: string | null; revision: string };

function draftRevision() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function useChatDraft(meetingId: string | null) {
  const [draft, setDraft] = useState<ChatDraft>(() => ({
    question: '', meeting_id: null, revision: draftRevision(),
  }));
  const latest = useRef(draft);
  const selected = useRef(meetingId);

  function replace(question: string, scope: string | null, revision: string) {
    if (revision !== latest.current.revision) throw new Error('The question changed. Read the current draft and retry.');
    if (typeof question !== 'string' || question.length > 2000) throw new Error('Keep the question within 2,000 characters.');
    if (scope !== null && scope !== selected.current) throw new Error('Open that recording before scoping the question to it.');
    if (latest.current.question === question && latest.current.meeting_id === scope) return latest.current;
    const next = {question, meeting_id: scope, revision: draftRevision()};
    latest.current = next;
    setDraft(next);
    return next;
  }
  useLayoutEffect(() => {
    selected.current = meetingId;
    const current = latest.current;
    if (current.meeting_id !== null && current.meeting_id !== meetingId) {
      replace(current.question, null, current.revision);
    }
  }, [meetingId]);
  return { draft, read: () => latest.current, replace };
}
export type ChatDraftController = ReturnType<typeof useChatDraft>;
