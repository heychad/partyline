//! Apply a displayed paragraph as one edit while retaining its original audio anchors.
use super::model::{Meeting, Word};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ParagraphPart {
    pub turn_id: String,
    pub first: usize,
    pub count: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ParagraphChange {
    pub parts: Vec<ParagraphPart>,
    pub text: String,
}

pub(super) fn replace_group(meeting: &mut Meeting, changes: &[ParagraphChange]) -> Result<(), String> {
    if changes.is_empty() { return Err("Choose a paragraph to edit.".into()); }
    let mut ends = BTreeMap::new();
    let mut speaker = None;
    for change in changes {
        for part in &change.parts {
            let turn = meeting.turns.get(&part.turn_id).ok_or("This speaker turn changed. Reopen the editor.")?;
            let who = turn.words.get(part.first).map_or(&turn.speaker, |word| &word.speaker);
            let who = meeting.canonical_speaker(who);
            if speaker.as_ref().is_some_and(|prior| prior != who) {
                return Err("Choose paragraphs from one speaker turn.".into());
            }
            speaker.get_or_insert_with(|| who.to_owned());
            let end = ends.entry(&part.turn_id).or_insert(0);
            if part.first < *end { return Err("Paragraph selections overlap or are out of order.".into()); }
            *end = part.first.checked_add(part.count).ok_or("Invalid paragraph selection.")?;
        }
    }
    // Earlier word indexes survive deletions when the last paragraph is applied first.
    for change in changes.iter().rev() { replace(meeting, &change.parts, &change.text)?; }
    Ok(())
}

pub(super) fn replace(
    meeting: &mut Meeting,
    parts: &[ParagraphPart],
    text: &str,
) -> Result<(), String> {
    if parts.is_empty()
        || parts.len() > 500
        || text.trim().is_empty()
        || text.contains('\0')
        || text.chars().count() > 16_000
    {
        return Err("Choose a paragraph and enter 1–16,000 characters.".into());
    }
    let stale = "This paragraph changed. Reopen the editor.";
    let mut slots = Vec::new();
    let mut seen = HashSet::new();
    let mut speaker = None;
    for part in parts {
        let turn = meeting
            .turns
            .get(&part.turn_id)
            .filter(|turn| turn.final_text)
            .ok_or(stale)?;
        let untimed = [Word {
            text: turn.text.clone(),
            start: turn.start,
            end: turn.end,
            speaker: turn.speaker.clone(),
        }];
        let words = if turn.words.is_empty() {
            &untimed[..]
        } else {
            &turn.words
        };
        let end = part.first.checked_add(part.count).ok_or(stale)?;
        if part.count == 0 {
            return Err(stale.into());
        }
        for (offset, word) in words.get(part.first..end).ok_or(stale)?.iter().enumerate() {
            let key = (part.turn_id.as_str(), part.first + offset);
            let who = meeting.canonical_speaker(&word.speaker);
            if !seen.insert(key)
                || speaker
                    .as_deref()
                    .is_some_and(|previous: &str| previous != who)
            {
                return Err(stale.into());
            }
            speaker = Some(who.to_owned());
            slots.push((
                key,
                word.text.clone(),
                meeting.included(word.start, word.end),
            ));
        }
    }

    let old: Vec<_> = slots
        .iter()
        .enumerate()
        .flat_map(|(i, (_, text, _))| text.split_whitespace().map(move |word| (i, word)))
        .collect();
    let new: Vec<_> = text.split_whitespace().collect();
    if old.is_empty() {
        return Err(stale.into());
    }
    let prefix = old.iter().zip(&new).take_while(|(a, b)| a.1 == **b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a.1 == **b)
        .count();
    let changed = &old[prefix..old.len() - suffix];
    let replacement = &new[prefix..new.len() - suffix];
    let mut output = vec![Vec::new(); slots.len()];
    for &(slot, word) in &old[..prefix] {
        output[slot].push(word);
    }
    if changed.is_empty() {
        // At a sharing boundary, insert on the private side.
        let left = old[prefix.saturating_sub(1)].0;
        let right = old.get(prefix).map_or(left, |token| token.0);
        let slot = if prefix == 0 || !slots[right].2 {
            right
        } else {
            left
        };
        output[slot].extend_from_slice(replacement);
    } else {
        if !replacement.is_empty()
            && changed
                .iter()
                .any(|(slot, _)| slots[*slot].2 != slots[changed[0].0].2)
        {
            return Err(
                "This change crosses a trim or redaction boundary. Edit one side at a time.".into(),
            );
        }
        // Keep the existing timestamps. Extra words share the audio anchor they replace.
        for (i, word) in replacement.iter().enumerate() {
            let slot = changed[i * changed.len() / replacement.len()].0;
            output[slot].push(word);
        }
    }
    for &(slot, word) in &old[old.len() - suffix..] {
        output[slot].push(word);
    }

    let mut patches = BTreeMap::<&str, Vec<(usize, String)>>::new();
    for (((turn_id, index), original, _), words) in slots.iter().zip(output) {
        let updated = words.join(" ");
        if &updated != original {
            patches.entry(turn_id).or_default().push((*index, updated));
        }
    }
    for (id, mut changes) in patches {
        let turn = meeting.turns.get_mut(id).ok_or(stale)?;
        if turn.words.is_empty() {
            turn.text = changes.pop().ok_or(stale)?.1;
        } else {
            for (index, updated) in changes {
                turn.words[index].text = updated;
            }
            turn.words.retain(|word| !word.text.is_empty());
            turn.text = turn
                .words
                .iter()
                .map(|word| word.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
        }
        if turn.text.is_empty() {
            meeting.turns.remove(id);
        }
    }
    Ok(())
}
