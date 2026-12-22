//! Private SQLite index. Recording JSON and WAV files remain the originals.
use super::{calendar, get, library::calendar_model::Event, library::model::Meeting, operations};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteConnectOptions, Connection, QueryBuilder, Row, Sqlite, SqliteConnection};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

static LOCK: Mutex<()> = Mutex::const_new(());
static SOURCE_VERSION: AtomicU64 = AtomicU64::new(1);
static INDEX_VERSION: AtomicU64 = AtomicU64::new(0);
static BACKGROUND: AtomicBool = AtomicBool::new(false);
const CONTEXTS: &[&str] = &["Unassigned", "CareAtlas", "MFC", "Stimulus", "Personal"];
const SCHEMA: &str = include_str!("archive_schema.sql");

#[derive(Default, Clone, Serialize, Deserialize)]
struct Details {
    context: Option<String>,
    context_note: String,
    gemini_notes: Option<String>,
    gemini_recording: Option<String>,
}

#[derive(Default)]
struct Entry {
    event: Option<Event>,
    manual_title: String,
    manual_start: String,
    recordings: Vec<Meeting>,
    accounts: BTreeSet<String>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| "Could not locate PartyLine data.")?
        .join("archive")
        .join("partyline.sqlite"))
}

fn private(path: &Path) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid archive location.")?;
    std::fs::create_dir_all(parent).map_err(|_| "Could not create the private archive folder.")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "Could not restrict access to the archive folder.")?;
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)
            .map_err(|_| "Could not create the private archive.")?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "Could not restrict access to the archive.")?;
    }
    Ok(())
}

async fn connect(path: &Path) -> Result<SqliteConnection, String> {
    private(path)?;
    let mut connection = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .pragma("secure_delete", "ON"),
    )
    .await
    .map_err(|_| "Could not open the private archive.")?;
    for statement in SCHEMA.split(';').map(str::trim).filter(|sql| !sql.is_empty()) {
        sqlx::query(statement)
            .execute(&mut connection)
            .await
            .map_err(|_| "Could not prepare the SQLite archive.")?;
    }
    Ok(connection)
}

fn event_identity(event: &Event) -> String {
    let identity = event
        .ical_uid
        .as_ref()
        .map(|uid| {
            let start = event.original_start.as_deref().unwrap_or(&event.start);
            let time = chrono::DateTime::parse_from_rfc3339(start)
                .map(|dt| dt.to_utc().to_rfc3339())
                .unwrap_or_else(|_| start.into());
            format!("{uid}\0{time}")
        })
        .unwrap_or_else(|| event.key.clone());
    format!("event:{:x}", Sha256::digest(identity.as_bytes()))
}

fn date(raw: &str) -> Result<String, String> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .map(|value| value.to_utc().to_rfc3339())
        .map_err(|_| "Choose a date and time with a timezone.".into())
}

fn bounded<'a>(request: &'a Value, name: &str, max: usize) -> Result<&'a str, String> {
    let text = request[name]
        .as_str()
        .ok_or_else(|| format!("Missing {name}."))?
        .trim();
    if text.chars().count() > max || text.contains('\0') {
        return Err(format!("Use up to {max} characters for {name}."));
    }
    Ok(text)
}

fn secure_link(request: &Value, name: &str) -> Result<Option<String>, String> {
    if request[name].is_null() {
        return Ok(None);
    }
    let text = bounded(request, name, 4096)?;
    if text.is_empty() {
        return Ok(None);
    }
    let value = url::Url::parse(text)
        .map_err(|_| "Use an HTTPS link to the existing notes or recording.")?;
    if value.scheme() != "https"
        || value.host_str().is_none()
        || !value.username().is_empty()
        || value.password().is_some()
    {
        return Err("Use an HTTPS link without embedded credentials.".into());
    }
    Ok(Some(value.into()))
}

fn note_section(notes: &str, names: &[&str]) -> String {
    let mut depth = None;
    let mut lines = Vec::new();
    for line in notes.lines() {
        let stripped = line.trim();
        let level = stripped.bytes().take_while(|c| *c == b'#').count();
        if level > 0 && stripped.as_bytes().get(level) == Some(&b' ') {
            let label = stripped[level..]
                .trim()
                .trim_end_matches(':')
                .to_ascii_lowercase();
            if names.iter().any(|name| *name == label) {
                depth = Some(level);
                continue;
            }
            if depth.is_some_and(|depth| level <= depth) {
                depth = None;
            }
        }
        if depth.is_some() {
            lines.push(line);
        }
    }
    lines.join("\n").trim().to_string()
}

async fn project(app: &AppHandle, connection: &mut SqliteConnection) -> Result<(), String> {
    let recordings = operations::all(app).await?;
    let calendar = calendar::cloud_calendar_action(app.clone(), json!({"action":"status"}))
        .await
        .unwrap_or_default();
    let accounts: BTreeMap<_, _> = calendar["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|account| Some((account["id"].as_str()?, account["email"].as_str()?)))
        .collect();
    project_rows(connection, recordings, &accounts)
        .await
        .map_err(|_| "Could not refresh the private SQLite archive.".into())
}

async fn project_rows(
    connection: &mut SqliteConnection,
    recordings: Vec<Meeting>,
    accounts: &BTreeMap<&str, &str>,
) -> Result<(), sqlx::Error> {
    let mut tx = connection.begin().await?;
    let manual = sqlx::query("SELECT * FROM archive_manual ORDER BY started_at, source_key")
        .fetch_all(&mut *tx)
        .await?;
    let details: BTreeMap<String, Details> = sqlx::query("SELECT * FROM archive_details")
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|row| {
            (
                row.get("id"),
                Details {
                    context: row.get("context"),
                    context_note: row.get("context_note"),
                    gemini_notes: row.get("gemini_notes"),
                    gemini_recording: row.get("gemini_recording"),
                },
            )
        })
        .collect();
    let account_context: BTreeMap<String, String> =
        sqlx::query_as("SELECT account_id, context FROM archive_account_context")
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .collect();
    let matches: BTreeMap<(String,String), (String,String)> =
        sqlx::query_as::<_, (String,String,String,String)>("SELECT recording_id,speaker_id,person_id,name FROM archive_speaker_people JOIN archive_people ON person_id=archive_people.id")
            .fetch_all(&mut *tx).await?.into_iter().map(|(r,s,p,n)| ((r,s),(p,n))).collect();
    let mut entries = BTreeMap::<String, Entry>::new();
    for row in manual {
        let entry = entries.entry(row.get("id")).or_default();
        entry.manual_title = row.get("title");
        entry.manual_start = row.get("started_at");
        if let Some(event) = row
            .get::<Option<String>, _>("event_json")
            .and_then(|data| serde_json::from_str::<Event>(&data).ok())
        {
            entry.accounts.insert(event.account_id.clone());
            entry.event = Some(event);
        }
    }
    for recording in recordings.into_iter().filter(|m| {
        m.deleted_at.is_none() && ["complete", "interrupted"].contains(&m.status.as_str())
    }) {
        let linked = recording.calendar_event.as_ref();
        let id = linked
            .map(event_identity)
            .unwrap_or_else(|| format!("recording:{}", recording.id));
        let entry = entries.entry(id).or_default();
        if let Some(event) = linked {
            entry.accounts.insert(event.account_id.clone());
            entry.event = Some(event.clone());
        }
        entry.recordings.push(recording);
    }
    for statement in [
        "DELETE FROM archive_fts",
        "DELETE FROM archive_utterances",
        "DELETE FROM archive_sources",
        "DELETE FROM archive_meetings",
    ] {
        sqlx::query(statement).execute(&mut *tx).await?;
    }
    for (id, entry) in entries {
        let mut recordings = entry.recordings;
        recordings.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        let metadata = details
            .get(&id)
            .or_else(|| {
                recordings
                    .iter()
                    .find_map(|r| details.get(&format!("recording:{}", r.id)))
            })
            .cloned()
            .unwrap_or_default();
        let title = recordings
            .first()
            .map(|r| r.title.as_str())
            .unwrap_or(&entry.manual_title);
        let started_at = entry
            .event
            .as_ref()
            .map(|event| &event.start)
            .or_else(|| recordings.first().map(|r| &r.created_at))
            .unwrap_or(&entry.manual_start);
        let started_at = date(started_at).unwrap_or_else(|_| started_at.to_owned());
        let needs_review = recordings.iter().any(|r| r.notes_need_review);
        let summary = if needs_review {
            ""
        } else {
            recordings
                .iter()
                .find(|r| !r.notes.is_empty())
                .map_or("", |r| r.notes.as_str())
        };
        let decisions = note_section(summary, &["decision", "decisions"]);
        let actions = note_section(summary, &["action items", "actions", "next steps"]);
        let suggested: BTreeSet<_> = entry
            .accounts
            .iter()
            .filter_map(|id| account_context.get(id))
            .collect();
        let suggested_context = if suggested.len() == 1 {
            suggested.into_iter().next().map(String::as_str)
        } else {
            None
        };
        let context = metadata
            .context
            .as_deref()
            .or(suggested_context)
            .unwrap_or("Unassigned");
        let sources: Vec<_> = entry
            .accounts
            .iter()
            .map(|id| json!({"account_id":id, "email":accounts.get(id.as_str())}))
            .collect();
        let recording_sources: Vec<_> = recordings
            .iter()
            .map(|r| json!({"id":r.id,"title":r.title,"duration":r.duration}))
            .collect();
        let mut speakers = BTreeMap::new();
        for recording in &recordings {
            for turn in recording.ordered_turns() {
                for passage in recording.visible_utterances(turn) {
                    let key = (recording.id.as_str(), passage.speaker);
                    let person = matches.get(&(recording.id.clone(), key.1.clone()));
                    speakers.entry(key.clone()).or_insert_with(|| json!({
                        "recording_id":key.0,"speaker_id":key.1,"name":recording.display_name(&key.1),
                        "person_id":person.map(|p|p.0.as_str())
                    }));
                }
            }
        }
        let payload = json!({
            "id":id,"title":title,"started_at":started_at,"context":context,"context_override":metadata.context,
            "suggested_context":suggested_context,"context_note":metadata.context_note,"summary":summary,
            "decisions":decisions,"action_items":actions,"notes_need_review":needs_review,"accounts":sources,
            "recordings":recording_sources,"speakers":speakers.values().collect::<Vec<_>>(),
            "gemini_notes":metadata.gemini_notes.as_ref().or_else(|| entry.event.as_ref()?.gemini_notes_url.as_ref()),
            "gemini_recording":metadata.gemini_recording.as_ref().or_else(|| entry.event.as_ref()?.recording_url.as_ref()),
            "calendar_url":entry.event.as_ref().and_then(|event| event.meeting_url.as_ref())
        });
        sqlx::query("INSERT INTO archive_meetings VALUES (?,?,?,?,?)")
            .bind(&id)
            .bind(title)
            .bind(&started_at)
            .bind(context)
            .bind(payload.to_string())
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO archive_fts VALUES (?,NULL,?)")
            .bind(&id)
            .bind(format!(
                "{title}\n{context}\n{}\n{summary}",
                metadata.context_note
            ))
            .execute(&mut *tx)
            .await?;
        for account in entry.accounts {
            sqlx::query("INSERT INTO archive_sources VALUES (?,?)")
                .bind(&id)
                .bind(account)
                .execute(&mut *tx)
                .await?;
        }
        for recording in &recordings {
            for turn in recording.ordered_turns() {
                for (offset, passage) in recording.visible_utterances(turn).into_iter().enumerate()
                {
                    let uid = format!("{}:{}:{offset}", recording.id, turn.id);
                    let person = matches.get(&(recording.id.clone(), passage.speaker.clone()));
                    let speaker = person.map_or_else(
                        || recording.display_name(&passage.speaker),
                        |person| person.1.clone(),
                    );
                    sqlx::query("INSERT INTO archive_utterances VALUES (?,?,?,?,?,?,?,?,?,?)")
                        .bind(&uid)
                        .bind(&id)
                        .bind(&recording.id)
                        .bind(&turn.id)
                        .bind(&passage.speaker)
                        .bind(&speaker)
                        .bind(person.map(|person| &person.0))
                        .bind(passage.start)
                        .bind(passage.end)
                        .bind(&passage.text)
                        .execute(&mut *tx)
                        .await?;
                    sqlx::query("INSERT INTO archive_fts VALUES (?,?,?)")
                        .bind(&id)
                        .bind(&uid)
                        .bind(format!("{speaker}\n{}", passage.text))
                        .execute(&mut *tx)
                        .await?;
                }
            }
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn sync(app: &AppHandle, connection: &mut SqliteConnection) -> Result<(), String> {
    while INDEX_VERSION.load(Ordering::Acquire) != SOURCE_VERSION.load(Ordering::Acquire) {
        let version = SOURCE_VERSION.load(Ordering::Acquire);
        project(app, connection).await?;
        INDEX_VERSION.store(version, Ordering::Release);
    }
    Ok(())
}

pub fn changed(app: AppHandle) {
    SOURCE_VERSION.fetch_add(1, Ordering::AcqRel);
    if BACKGROUND.swap(true, Ordering::AcqRel) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let result = async {
            let _guard = LOCK.lock().await;
            let mut connection = connect(&path(&app)?).await?;
            sync(&app, &mut connection).await
        }
        .await;
        BACKGROUND.store(false, Ordering::Release);
        let _ = app.emit("cloud-archive", json!({"ok":result.is_ok()}));
        if result.is_ok()
            && INDEX_VERSION.load(Ordering::Acquire) != SOURCE_VERSION.load(Ordering::Acquire)
        {
            changed(app);
        }
    });
}

fn interval(request: &Value) -> Result<(i64, i64), String> {
    let limit = request
        .get("limit")
        .map(|v| v.as_i64().ok_or("Invalid limit."))
        .transpose()?
        .unwrap_or(50);
    let offset = request
        .get("offset")
        .map(|v| v.as_i64().ok_or("Invalid offset."))
        .transpose()?
        .unwrap_or(0);
    if !(1..=100).contains(&limit) || !(0..=1_000_000).contains(&offset) {
        return Err("Choose a limit of 1–100 and a valid offset.".into());
    }
    Ok((limit, offset))
}

fn optional_query<'a>(request: &'a Value, key: &str) -> Result<&'a str, String> {
    if request.get(key).is_some() {
        bounded(request, key, 500)
    } else {
        Ok("")
    }
}

async fn search(connection: &mut SqliteConnection, request: &Value) -> Result<Value, String> {
    let query = optional_query(request, "query")?;
    let context = optional_query(request, "context")?;
    if !context.is_empty() && !CONTEXTS.contains(&context) {
        return Err("Choose an archive context.".into());
    }
    let account = optional_query(request, "account_id")?;
    let person = optional_query(request, "person_id")?;
    let from = optional_query(request, "from")?;
    let to = optional_query(request, "to")?;
    let (limit, offset) = interval(request)?;
    let has_query = !query.is_empty() && query.chars().any(char::is_alphanumeric);
    if !query.is_empty() && !has_query {
        return Ok(json!({"items":[],"next_offset":null}));
    }
    let mut sql = if has_query {
        QueryBuilder::<Sqlite>::new("SELECT m.payload,u.recording_id,u.start,u.end,u.speaker,snippet(archive_fts,2,'','',' … ',20) AS excerpt FROM archive_fts JOIN archive_meetings m ON m.id=archive_fts.meeting_id LEFT JOIN archive_utterances u ON u.id=archive_fts.utterance_id WHERE archive_fts MATCH ")
    } else {
        QueryBuilder::<Sqlite>::new("SELECT m.payload,NULL AS recording_id,NULL AS start,NULL AS end,NULL AS speaker,NULL AS excerpt FROM archive_meetings m WHERE 1=1")
    };
    if has_query {
        sql.push_bind(format!("\"{}\"", query.replace('"', "\"\"")));
    }
    if !context.is_empty() {
        sql.push(" AND m.context=").push_bind(context);
    }
    if !account.is_empty() {
        sql.push(" AND EXISTS (SELECT 1 FROM archive_sources s WHERE s.meeting_id=m.id AND s.account_id=").push_bind(account).push(")");
    }
    if !person.is_empty() {
        if has_query {
            sql.push(" AND (u.person_id=")
                .push_bind(person)
                .push(" OR (u.id IS NULL AND ");
        } else {
            sql.push(" AND ");
        }
        sql.push(
            "EXISTS (SELECT 1 FROM archive_utterances p WHERE p.meeting_id=m.id AND p.person_id=",
        )
        .push_bind(person)
        .push(")");
        if has_query {
            sql.push("))");
        }
    }
    if !from.is_empty() {
        sql.push(" AND m.started_at >= ").push_bind(date(from)?);
    }
    if !to.is_empty() {
        sql.push(" AND m.started_at < ").push_bind(date(to)?);
    }
    if has_query {
        sql.push(" ORDER BY rank, m.started_at DESC, u.start");
    } else {
        sql.push(" ORDER BY m.started_at DESC, m.id");
    }
    sql.push(" LIMIT ")
        .push_bind(limit + 1)
        .push(" OFFSET ")
        .push_bind(offset);
    let rows = sql
        .build()
        .fetch_all(connection)
        .await
        .map_err(|_| "Could not search the private archive.")?;
    let more = rows.len() > limit as usize;
    let items: Vec<_> = rows.into_iter().take(limit as usize).filter_map(|row| {
        let meeting: Value = serde_json::from_str(row.get::<&str,_>("payload")).ok()?;
        Some(json!({"id":meeting["id"],"title":meeting["title"],"started_at":meeting["started_at"],
            "context":meeting["context"],"accounts":meeting["accounts"],"recordings":meeting["recordings"],
            "recording_id":row.get::<Option<String>,_>("recording_id"),"start":row.get::<Option<f64>,_>("start"),
            "end":row.get::<Option<f64>,_>("end"),"speaker":row.get::<Option<String>,_>("speaker"),
            "excerpt":row.get::<Option<String>,_>("excerpt")}))
    }).collect();
    Ok(json!({"items":items,"next_offset":more.then_some(offset+limit)}))
}

async fn entry(connection: &mut SqliteConnection, id: &str) -> Result<Value, String> {
    let row: Option<String> = sqlx::query_scalar("SELECT payload FROM archive_meetings WHERE id=?")
        .bind(id)
        .fetch_optional(connection)
        .await
        .map_err(|_| "Could not read the archive entry.")?;
    serde_json::from_str(&row.ok_or("Archive entry not found.")?)
        .map_err(|_| "The archive entry is invalid.".into())
}

#[tauri::command]
pub async fn cloud_archive_action(app: AppHandle, request: Value) -> Result<Value, String> {
    let action = bounded(&request, "action", 60)?;
    let _guard = LOCK.lock().await;
    let path = path(&app)?;
    let mut connection = connect(&path).await?;
    sync(&app, &mut connection).await?;
    let failed = |_| "Could not update the private archive.".to_string();
    match action {
        "status" => {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM archive_meetings")
                .fetch_one(&mut connection)
                .await
                .map_err(failed)?;
            let people: Vec<(String, String)> =
                sqlx::query_as("SELECT id,name FROM archive_people ORDER BY name COLLATE NOCASE")
                    .fetch_all(&mut connection)
                    .await
                    .map_err(failed)?;
            let roles: BTreeMap<String, String> =
                sqlx::query_as("SELECT account_id,context FROM archive_account_context")
                    .fetch_all(&mut connection)
                    .await
                    .map_err(failed)?
                    .into_iter()
                    .collect();
            let cached = calendar::cloud_calendar_action(app.clone(), json!({"action":"status"}))
                .await
                .unwrap_or_default();
            let known: Vec<String> = sqlx::query_scalar(
                "SELECT DISTINCT account_id FROM archive_sources ORDER BY account_id",
            )
            .fetch_all(&mut connection)
            .await
            .map_err(failed)?;
            let mut accounts: Vec<_> = cached["accounts"].as_array().into_iter().flatten()
                .map(|account|json!({"id":account["id"],"email":account["email"],"context":roles.get(account["id"].as_str().unwrap_or_default())})).collect();
            for account in known {
                if !accounts
                    .iter()
                    .any(|known| known["id"].as_str() == Some(account.as_str()))
                {
                    accounts.push(json!({"id":account,"email":null,"context":roles.get(&account)}));
                }
            }
            let now = chrono::Utc::now();
            let past: Vec<&Value> = cached["events"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|event| {
                    event["end"]
                        .as_str()
                        .and_then(|end| chrono::DateTime::parse_from_rfc3339(end).ok())
                        .is_some_and(|end| end <= now)
                })
                .collect();
            return Ok(
                json!({"path":path,"meetings":count,"contexts":CONTEXTS,"accounts":accounts,"past_events":past,
                "people":people.into_iter().map(|(id,name)|json!({"id":id,"name":name})).collect::<Vec<_>>() }),
            );
        }
        "search" => return search(&mut connection, &request).await,
        "get" => {
            let id = bounded(&request, "id", 120)?;
            let meeting = entry(&mut connection, id).await?;
            let (limit, offset) = interval(&request)?;
            let rows = sqlx::query("SELECT * FROM archive_utterances WHERE meeting_id=? ORDER BY start,id LIMIT ? OFFSET ?")
                .bind(id).bind(limit+1).bind(offset).fetch_all(&mut connection).await.map_err(failed)?;
            let more = rows.len() > limit as usize;
            let utterances: Vec<_> = rows.into_iter().take(limit as usize).map(|row|json!({
                "id":row.get::<String,_>("id"),"recording_id":row.get::<String,_>("recording_id"),"speaker":row.get::<String,_>("speaker"),
                "speaker_id":row.get::<String,_>("speaker_id"),"person_id":row.get::<Option<String>,_>("person_id"),
                "start":row.get::<f64,_>("start"),"end":row.get::<f64,_>("end"),"text":row.get::<String,_>("text")
            })).collect();
            return Ok(
                json!({"meeting":meeting,"utterances":utterances,"next_offset":more.then_some(offset+limit)}),
            );
        }
        "save_details" => {
            let id = bounded(&request, "id", 120)?;
            entry(&mut connection, id).await?;
            let context = bounded(&request, "context", 40)?;
            if !context.is_empty() && !CONTEXTS.contains(&context) {
                return Err("Choose a context from the archive.".into());
            }
            let note = bounded(&request, "context_note", 15000)?;
            sqlx::query("INSERT INTO archive_details VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET context=excluded.context,context_note=excluded.context_note,gemini_notes=excluded.gemini_notes,gemini_recording=excluded.gemini_recording")
                .bind(id).bind((!context.is_empty()).then_some(context)).bind(note)
                .bind(secure_link(&request,"gemini_notes")?).bind(secure_link(&request,"gemini_recording")?)
                .execute(&mut connection).await.map_err(failed)?;
        }
        "account_context" => {
            let id = bounded(&request, "account_id", 128)?;
            let cached =
                calendar::cloud_calendar_action(app.clone(), json!({"action":"status"})).await?;
            if !cached["accounts"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|account| account["id"].as_str() == Some(id))
            {
                return Err("Choose a connected Google account.".into());
            }
            let context = bounded(&request, "context", 40)?;
            if !CONTEXTS.contains(&context) {
                return Err("Choose a context from the archive.".into());
            }
            if context == "Unassigned" {
                sqlx::query("DELETE FROM archive_account_context WHERE account_id=?")
                    .bind(id)
                    .execute(&mut connection)
                    .await
                    .map_err(failed)?;
            } else {
                sqlx::query("INSERT INTO archive_account_context VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET context=excluded.context")
                    .bind(id).bind(context).execute(&mut connection).await.map_err(failed)?;
            }
        }
        "add_event" | "add_meeting" => {
            let (id, key, title, started_at, event) = if action == "add_event" {
                let key = bounded(&request, "event_key", 4096)?;
                let snapshot =
                    calendar::cloud_calendar_action(app.clone(), json!({"action":"status"}))
                        .await?;
                let event = snapshot["events"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|event| event["key"].as_str() == Some(key))
                    .cloned()
                    .ok_or(
                        "This event is no longer in Calendar. Refresh or add the meeting manually.",
                    )?;
                let record: Event = serde_json::from_value(event.clone())
                    .map_err(|_| "Could not read the calendar event.")?;
                if chrono::DateTime::parse_from_rfc3339(&record.end)
                    .map_or(true, |end| end > chrono::Utc::now())
                {
                    return Err("Choose an event that has already ended.".into());
                }
                (
                    event_identity(&record),
                    key.to_string(),
                    record.title,
                    date(&record.start)?,
                    Some(event.to_string()),
                )
            } else {
                let title = bounded(&request, "title", 200)?;
                if title.is_empty() {
                    return Err("Enter a meeting title.".into());
                }
                (
                    format!("manual:{}", uuid::Uuid::new_v4()),
                    "manual".into(),
                    title.into(),
                    date(bounded(&request, "started_at", 80)?)?,
                    None,
                )
            };
            sqlx::query("INSERT OR IGNORE INTO archive_manual VALUES (?,?,?,?,?)")
                .bind(&id)
                .bind(key)
                .bind(title)
                .bind(started_at)
                .bind(event)
                .execute(&mut connection)
                .await
                .map_err(failed)?;
            SOURCE_VERSION.fetch_add(1, Ordering::AcqRel);
            sync(&app, &mut connection).await?;
            let _ = app.emit("cloud-archive", json!({"ok":true}));
            return Ok(json!({"id":id}));
        }
        "assign_person" => {
            let id = bounded(&request, "recording_id", 36)?;
            let speaker = bounded(&request, "speaker_id", 160)?;
            let session = get(&app, id).await?;
            let meeting = session.meeting.lock().await;
            if meeting.deleted_at.is_some()
                || !["complete", "interrupted"].contains(&meeting.status.as_str())
                || !meeting.turns.values().any(|turn| {
                    meeting
                        .visible_utterances(turn)
                        .iter()
                        .any(|row| row.speaker == speaker)
                })
                || speaker.ends_with(":UNKNOWN")
                || speaker.ends_with(":PENDING")
            {
                return Err("Choose an identified speaker from a saved transcript.".into());
            }
            drop(meeting);
            let person = bounded(&request, "person_id", 36)?;
            let name = bounded(&request, "new_name", 80)?;
            if !person.is_empty() && !name.is_empty() {
                return Err("Choose an existing person or enter a new name.".into());
            }
            let mut tx = connection.begin().await.map_err(failed)?;
            if !name.is_empty() || !person.is_empty() {
                let person = if !name.is_empty() {
                    let pid = uuid::Uuid::new_v4().to_string();
                    sqlx::query("INSERT INTO archive_people VALUES (?,?)")
                        .bind(&pid)
                        .bind(name)
                        .execute(&mut *tx)
                        .await
                        .map_err(failed)?;
                    pid
                } else {
                    let exists: bool = sqlx::query_scalar(
                        "SELECT EXISTS(SELECT 1 FROM archive_people WHERE id=?)",
                    )
                    .bind(person)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(failed)?;
                    if !exists {
                        return Err("This person is not in the archive.".into());
                    }
                    person.to_string()
                };
                sqlx::query("INSERT INTO archive_speaker_people VALUES (?,?,?) ON CONFLICT(recording_id,speaker_id) DO UPDATE SET person_id=excluded.person_id")
                    .bind(id).bind(speaker).bind(person).execute(&mut *tx).await.map_err(failed)?;
            } else {
                sqlx::query(
                    "DELETE FROM archive_speaker_people WHERE recording_id=? AND speaker_id=?",
                )
                .bind(id)
                .bind(speaker)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
            }
            tx.commit().await.map_err(failed)?;
        }
        "open_source" => {
            let id = bounded(&request, "id", 120)?;
            let source = bounded(&request, "source", 30)?;
            if !["gemini_notes", "gemini_recording", "calendar_url"].contains(&source) {
                return Err("Choose an archive source link.".into());
            }
            let meeting = entry(&mut connection, id).await?;
            let url = secure_link(&meeting, source)?
                .ok_or("This entry does not have that source link.")?;
            let status = tokio::process::Command::new("open")
                .arg(url)
                .status()
                .await
                .map_err(|_| "Could not open the source.")?;
            return if status.success() {
                Ok(json!({"ok":true}))
            } else {
                Err("Could not open the source.".into())
            };
        }
        _ => return Err("Unsupported archive action.".into()),
    }
    SOURCE_VERSION.fetch_add(1, Ordering::AcqRel);
    sync(&app, &mut connection).await?;
    let _ = app.emit("cloud-archive", json!({"ok":true}));
    Ok(json!({"ok":true}))
}
