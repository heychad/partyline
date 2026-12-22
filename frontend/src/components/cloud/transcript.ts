import type { Meeting, Row } from './types';

export type TranscriptParagraph = { id: string; fragments: Row[] };
export type SpeakerGroup = { id: string; speaker: string; start: number; end: number; paragraphs: TranscriptParagraph[] };
const sentenceEnd = /[.!?]["'’”)]*\s*$/;

// Presentation only. Each fragment retains its original turn and audio range.
// Unfinished sentences cross provider turns; a pause or a few sentences starts
// the next paragraph. No language model rewrites the transcript.
export function transcriptGroups(rows: Row[]): SpeakerGroup[] {
  const groups: SpeakerGroup[] = [];
  for (const row of rows) {
    if (!row.text.trim()) continue;
    let group = groups.at(-1);
    if (!group || group.speaker !== row.speaker) {
      group = { id: row.id, speaker: row.speaker, start: row.start, end: row.end, paragraphs: [] };
      groups.push(group);
    }
    // Split long provider turns at sentence boundaries. Word timestamps, when
    // available, keep passage playback aligned with the original audio.
    const chunks: Row[] = [];
    if (!row.words?.length) {
      chunks.push({ ...row, id: row.id + '@0' });
    } else {
      let first = 0;
      let characterOffset = 0;
      for (let i = 0; i < row.words.length; i++) {
        if (i + 1 < row.words.length && !sentenceEnd.test(row.words[i].text)) continue;
        const words = row.words.slice(first, i + 1);
        const offset = (row.first_word ?? 0) + first;
        const text = words.map(word => word.text).join(' ');
        chunks.push({ ...row, id: row.id + '@' + characterOffset, first_word: offset, words,
          text, start: words[0].start, end: words[words.length - 1].end });
        characterOffset += text.length + (first === 0 ? 0 : 1);
        first = i + 1;
      }
    }
    for (const fragment of chunks) {
      let paragraph = group.paragraphs.at(-1);
      const previous = paragraph?.fragments.at(-1);
      const words = paragraph?.fragments.reduce((n, f) => n + f.text.split(/\s+/).length, 0) ?? 0;
      if (!paragraph || (previous && sentenceEnd.test(previous.text) && (words >= 45 || fragment.start - previous.end >= 1.2))) {
        paragraph = { id: fragment.id, fragments: [] };
        group.paragraphs.push(paragraph);
      }
      paragraph.fragments.push(fragment);
    }
    group.end = Math.max(group.end, row.end);
  }
  return groups;
}

export function transcriptPage(groups: SpeakerGroup[], offset = 0, limit = 50) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Choose a valid transcript page.');
  return { items: groups.slice(offset, offset + limit).map(group => ({ ...group,
    paragraphs: group.paragraphs.map(p => ({ ...p, ...paragraphSelection(p) })) })), total: groups.length, offset, next_offset: offset + limit < groups.length ? offset + limit : null };
}

export type ParagraphPart = { turn_id: string; first: number; count: number };
export function paragraphSelection(paragraph: TranscriptParagraph) {
  const parts: ParagraphPart[] = [];
  for (const row of paragraph.fragments) {
    const first = row.first_word ?? 0;
    const count = row.words?.length || 1;
    const previous = parts.at(-1);
    if (previous?.turn_id === row.turn_id && previous.first + previous.count === first) previous.count += count;
    else parts.push({ turn_id: row.turn_id, first, count });
  }
  return { parts, text: paragraph.fragments.map(row => row.text).join(' '),
    start: Math.min(...paragraph.fragments.map(row => row.start)), end: Math.max(...paragraph.fragments.map(row => row.end)) };
}

export function speakerChanges(group: SpeakerGroup, edits: {paragraph_id: string; text: string}[]) {
  const pending = new Map(edits.map(e => [e.paragraph_id, e.text]));
  if (!pending.size || pending.size !== edits.length) throw new Error('Choose distinct paragraphs in this speaker turn.');
  const changes = [];
  for (const paragraph of group.paragraphs) {
    const text = pending.get(paragraph.id);
    if (text === undefined) continue;
    pending.delete(paragraph.id);
    const original = paragraphSelection(paragraph);
    if (original.text !== text) changes.push({parts:original.parts, text});
  }
  if (pending.size) throw new Error('A paragraph is outside this speaker turn.');
  if (!changes.length) throw new Error('No transcript changes to save.');
  return changes;
}

export function playbackTimeline(groups: SpeakerGroup[]) {
  const rows = groups.flatMap(group => group.paragraphs.flatMap(p => p.fragments))
    .filter(row => row.final && row.end > row.start).sort((a,b) => a.start - b.start);
  let latestEnd = 0;
  return rows.map(row => ({row, latestEnd: latestEnd = Math.max(latestEnd, row.end)}));
}

export function currentPassage(timeline: ReturnType<typeof playbackTimeline>, time: number, channel: string,
  redactions: Meeting['redactions']) {
  if (redactions?.some(r => time >= r.start && time < r.end)) return null;
  let low = 0, high = timeline.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (timeline[mid].row.start <= time) low = mid + 1;
    else high = mid;
  }
  for (let i = low - 1; i >= 0 && timeline[i].latestEnd > time; i--) {
    const {row} = timeline[i];
    if (time < row.end && (channel === 'both' || row.channel === channel)) {
      return { id: row.id, turn_id: row.turn_id, start: row.start, end: row.end };
    }
  }
  return null;
}

export type SpeakerFocus = { speaker: string; anchor: string | null };

export function speakerUtterances(groups: SpeakerGroup[], speaker: string): Row[] {
  const utterances = new Map<string, Row>();
  for (const group of groups) {
    if (group.speaker !== speaker) continue;
    for (const paragraph of group.paragraphs) {
      for (const row of paragraph.fragments) {
        const sourceId = row.id.slice(0, row.id.lastIndexOf('@'));
        if (!utterances.has(sourceId)) utterances.set(sourceId, row);
      }
    }
  }
  return [...utterances.values()];
}

export function stepSpeaker(utterances: Row[], anchor: string | null, direction: 'previous' | 'next') {
  const index = utterances.findIndex(row => row.id === anchor);
  const target = index < 0
    ? direction === 'next' ? 0 : utterances.length - 1
    : index + (direction === 'next' ? 1 : -1);
  return utterances[target] ?? null;
}
