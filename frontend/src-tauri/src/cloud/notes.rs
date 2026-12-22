use super::library::notes_plan::{self, Stage};
use super::Shared;
use futures_util::StreamExt;
use serde_json::Value;
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

use super::library::notes_events::{event, Sse, StreamFailure};

pub async fn generate(
    s: &Shared,
    key: &str,
    final_pass: bool,
    previous: &str,
) -> Result<String, String> {
    let _guard = s.notes_lock.lock().await;
    let snapshot = s.meeting.lock().await.clone();
    if snapshot.deleted_at.is_some() {
        return Err("Restore this meeting before refreshing notes.".into());
    }
    let transcript = snapshot.transcript();
    if transcript.is_empty() {
        let result = {
            let mut meeting = s.meeting.lock().await;
            meeting.notes_draft.clear();
            meeting.notes_status = "idle".into();
            if meeting.notes_need_review && !meeting.notes.is_empty() {
                let error =
                    "No transcript remains after the edits. Review the saved notes before sharing."
                        .to_string();
                meeting.notes_error = Some(error.clone());
                Err(error)
            } else {
                meeting.notes_revision = meeting.revision;
                meeting.notes_error = None;
                Ok(transcript)
            }
        };
        s.publish(true).await;
        return result;
    }
    {
        let mut m = s.meeting.lock().await;
        m.notes_status = if final_pass { "finalizing" } else { "updating" }.into();
        m.notes_error = None;
        m.notes_draft.clear();
    }
    s.publish(false).await;
    let microphone_name = snapshot.display_name("me");
    let input = super::library::notes_input(&snapshot, &transcript, previous, final_pass);
    let length = super::preferences::load(&s.app).notes_length;
    let result = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
    {
        Ok(client) => {
            notes_plan::summarize(&input, |stage, part| {
                let body = notes_plan::body(stage, length, &snapshot.title, &microphone_name, final_pass, &part);
                request_notes(s, &client, key, stage, body)
            })
            .await
        }
        Err(_) => Err("Could not start the notes request.".into()),
    };
    let result = result.map_err(StreamFailure::message);
    let result = {
        let mut m = s.meeting.lock().await;
        m.notes_draft.clear();
        m.notes_progress = None;
        m.notes_status = "idle".into();
        match result {
            Ok(draft)
                if m.speaker_revision == snapshot.speaker_revision
                    && m.edit_version == snapshot.edit_version =>
            {
                m.notes = draft;
                m.notes_revision = snapshot.revision;
                m.notes_error = None;
                m.notes_need_review = false;
                Ok(transcript)
            }
            Ok(_) => {
                s.force_notes.store(true, Ordering::SeqCst);
                s.notes_wake.notify_one();
                let message = "The transcript or speaker names changed while notes were updating. Refresh to try again.".to_string();
                m.notes_error = Some(message.clone());
                Err(message)
            }
            Err(e) => {
                m.notes_error = Some(e.clone());
                Err(e)
            }
        }
    };
    s.publish(true).await;
    result
}

async fn request_notes(
    s: &Shared,
    client: &reqwest::Client,
    key: &str,
    stage: Stage,
    body: Value,
) -> Result<String, StreamFailure> {
    {
        let mut m = s.meeting.lock().await;
        m.notes_progress = stage.progress();
        m.notes_draft.clear();
    }
    s.publish(false).await;
    // Bound a stalled connection. A healthy stream may take longer on a long meeting.
    let idle = Duration::from_secs(120);
    let request = client
        .post("https://api.openai.com/v1/responses")
        .bearer_auth(key)
        .json(&body);
    let response = tokio::time::timeout(idle, request.send())
        .await
        .map_err(|_| "Terra did not begin the notes response in time. Refresh notes to retry.")?
        .map_err(|_| {
            "Could not reach Terra. Check your internet connection, then refresh notes."
        })?;
    if !response.status().is_success() {
        let status = response.status();
        if status == reqwest::StatusCode::BAD_REQUEST
            || status == reqwest::StatusCode::PAYLOAD_TOO_LARGE
        {
            let error = tokio::time::timeout(idle, response.json::<Value>())
                .await
                .ok()
                .and_then(Result::ok);
            if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE
                || error.as_ref().and_then(|v| v["error"]["code"].as_str())
                    == Some("context_length_exceeded")
            {
                return Err(StreamFailure::Capacity);
            }
        }
        return Err(format!(
            "Terra returned HTTP {}. Check the connection and refresh notes.",
            status.as_u16()
        )
        .into());
    }
    let mut stream = response.bytes_stream();
    let mut parser = Sse::default();
    let mut draft = String::new();
    let mut published = tokio::time::Instant::now();
    while let Some(next) = tokio::time::timeout(idle, stream.next())
        .await
        .map_err(|_| "Terra stopped responding. Previous notes are saved. Refresh to retry.")?
    {
        let bytes =
            next.map_err(|_| "The notes connection was interrupted. Previous notes are saved.")?;
        for value in parser.push(&bytes)? {
            if event(&value, &mut draft)? {
                return Ok(draft);
            }
        }
        if stage == Stage::Whole && published.elapsed() >= Duration::from_millis(250) {
            s.meeting.lock().await.notes_draft = draft.clone();
            s.publish(false).await;
            published = tokio::time::Instant::now();
        }
    }
    Err("The notes response ended early. Previous notes are saved. Refresh to retry.".into())
}

pub async fn run(s: Arc<Shared>, key: String) {
    let mut previous = String::new();
    let mut last: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {_ = s.audio_done.cancelled()=>break,_ = s.notes_wake.notified()=>{},_=tokio::time::sleep(Duration::from_secs(1))=>{}}
        if s.audio_done.is_cancelled() {
            break;
        }
        let prefs = super::preferences::load(&s.app);
        let changed = {
            let m = s.meeting.lock().await;
            m.revision > m.notes_revision
        };
        let forced = s.force_notes.swap(false, Ordering::SeqCst);
        if prefs.live_notes_due(changed, forced, last.map(|time| time.elapsed())) {
            if let Ok(t) = generate(&s, &key, false, if forced { "" } else { &previous }).await {
                previous = t;
            }
            last = Some(tokio::time::Instant::now());
        }
    }
    let explicitly_requested = s.force_notes.swap(false, Ordering::SeqCst);
    if !super::preferences::load(&s.app).final_notes_due(explicitly_requested) {
        return;
    }
    // One retry is needed if a user confirms a name while the final response streams.
    for _ in 0..2 {
        let _ = generate(&s, &key, true, "").await;
        if !s.force_notes.swap(false, Ordering::SeqCst) {
            break;
        }
    }
}
