use super::{get, library::{self, model::Meeting, Edit}, root};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

pub async fn all(app: &AppHandle) -> Result<Vec<Meeting>, String> {
    let folder = root(app)?;
    tokio::fs::create_dir_all(&folder).await.map_err(|_| "Could not open the meetings folder.")?;
    let mut entries = tokio::fs::read_dir(folder).await.map_err(|_| "Could not list meetings.")?;
    let mut meetings = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(|_| "Could not read meeting history.")? {
        if let Ok(shared) = get(app, &entry.file_name().to_string_lossy()).await { meetings.push(shared.meeting.lock().await.clone()); }
    }
    meetings.sort_by(|a,b| b.created_at.cmp(&a.created_at));
    Ok(meetings)
}

#[tauri::command]
pub async fn cloud_library(app: AppHandle, trash: bool, query: String) -> Result<Value, String> {
    if query.chars().count() > 500 { return Err("Use a shorter search.".into()); }
    let query = query.trim().to_lowercase();
    let items: Vec<_> = all(&app).await?.into_iter().filter(|m| m.deleted_at.is_some() == trash)
        .filter(|m| query.is_empty() || format!("{} {} {}",m.title,m.participants.join(" "),m.transcript()).to_lowercase().contains(&query))
        .map(|m| json!({"id":m.id,"title":m.title,"created_at":m.created_at,"status":m.status,"duration":m.duration,"deleted_at":m.deleted_at,"edit_version":m.edit_version})).collect();
    Ok(json!({"items":items}))
}

#[tauri::command]
pub async fn cloud_edit(app: AppHandle, id: String, expected_version: u64, edit: Edit) -> Result<Meeting, String> {
    let s = get(&app, &id).await?;
    let _notes = if matches!(edit, Edit::Details { .. } | Edit::Calendar { .. }) { None } else {
        Some(s.notes_lock.try_lock().map_err(|_| "Wait for notes to finish, then save your edit.")?)
    };
    let _write = s.write_lock.lock().await;
    let current = s.meeting.lock().await;
    let folder = s.folder.clone(); let snapshot = current.clone();
    // Transcription needs this lock during a recording, so release it for the write.
    let live = ["connecting", "recording", "paused"].contains(&current.status.as_str());
    let held = (!live).then_some(current);
    let (mut next, edit) = tokio::task::spawn_blocking(move || library::save_edit(&folder, &snapshot, expected_version, &edit).map(|next| (next, edit)))
        .await.map_err(|_| "The edit could not finish. Reload the meeting.")??;
    let mut current = match held { Some(current) => current, None => s.meeting.lock().await };
    // Keep turns that arrived during the write. The recording's next save includes them.
    if live { next = library::edited(&current, expected_version, &edit)?; }
    let renamed=current.title!=next.title;
    *current = next.clone();
    if ["complete", "interrupted"].contains(&next.status.as_str()) {
        super::searchable_archive::changed(app.clone());
    }
    let _ = app.emit("cloud-meeting", &next);
    let _ = app.emit("cloud-library", json!({"id":id,"edit_version":next.edit_version}));
    let backup_app=app.clone();let backup_id=id.clone();
    if next.deleted_at.is_none() && ["complete","interrupted"].contains(&next.status.as_str()) { tauri::async_runtime::spawn(async move { super::backup::edited(backup_app,backup_id,renamed).await; }); }
    Ok(next)
}

#[tauri::command]
pub async fn cloud_search(app: AppHandle, query: String, limit: usize) -> Result<Value, String> {
    if query.chars().count() > 500 || limit == 0 || limit > 200 { return Err("Use a search under 500 characters and a limit of 1–200.".into()); }
    let meetings = all(&app).await?;
    Ok(json!({"items":library::search(&meetings,&query,limit)}))
}

#[tauri::command]
pub async fn cloud_audio(app: AppHandle, id: String, channel: String, playback: Option<bool>) -> Result<Value, String> {
    if !["me", "remote", "both"].contains(&channel.as_str()) { return Err("Choose both, me, or remote audio.".into()); }
    let s = get(&app, &id).await?;
    let _write = s.write_lock.lock().await;
    let m = s.meeting.lock().await.clone();
    library::idle(&m)?;
    if m.deleted_at.is_some() { return Err("Restore this recording before playing it.".into()); }
    let folder = s.folder.clone();
    let temporary=playback.unwrap_or(false);
    let export = folder.join(if temporary {"playback-temp"} else {"exports"});
    tokio::fs::create_dir_all(&export).await.map_err(|_| "Could not create the audio export folder.")?;
    let ticket=uuid::Uuid::new_v4().to_string();
    let output = if temporary {export.join(format!("{ticket}.wav"))} else {export.join(format!("audio-{}-{}.wav",m.edit_version,channel))};
    let use_mix=temporary && channel=="both" && m.trim_start==0.0 && m.trim_end.is_none() && m.redactions.is_empty();
    let snapshot=m.clone();let source=channel.clone();
    let (output,audio_source)=tokio::task::spawn_blocking(move||{
        if use_mix{
            let mp3=output.with_extension("mp3");
            if library::drive_audio::preview_mix(&folder,&mp3)? {return Ok::<_,String>((mp3,"drive_mix"));}
        }
        if !output.is_file(){library::render_audio(&snapshot,&folder,&source,&output)?;}
        let origin=if folder.join(library::drive_audio::RECEIPT).exists() && !library::drive_audio::has_local_audio(&folder) {"drive_tracks"}else{"local"};
        Ok((output,origin))
    }).await.map_err(|_|"Could not prepare playback audio.")??;
    Ok(json!({"meeting_id":id,"audio_source":audio_source,"playback_ticket":if temporary{Some(ticket)}else{None},"path":output,"channel":channel,"start":m.trim_start,"end":m.trim_end.unwrap_or(m.duration),"duration":m.trim_end.unwrap_or(m.duration)-m.trim_start,"edit_version":m.edit_version,"redacted":!m.redactions.is_empty()}))
}

pub async fn copy(text: &str) -> Result<(), String> {
    // A Finder-launched app can inherit the C locale, which pbcopy interprets as MacRoman.
    let mut child=tokio::process::Command::new("/usr/bin/pbcopy")
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().map_err(|_| "Could not open the clipboard.")?;
    let mut input=child.stdin.take().ok_or("Clipboard input unavailable.")?;
    input.write_all(text.as_bytes()).await.map_err(|_| "Could not copy to the clipboard.")?;drop(input);
    if !child.wait().await.map_err(|_| "Clipboard copy failed.")?.success() { return Err("Clipboard copy failed.".into()); }
    Ok(())
}

#[tauri::command]
pub async fn cloud_share(app: AppHandle, id: String, content: String, format: String, clipboard: bool) -> Result<Value, String> {
    let s=get(&app,&id).await?;
    let _write=s.write_lock.lock().await;
    let m=s.meeting.lock().await.clone();
    let text=library::export_text(&m,&content,&format)?;
    if clipboard && content == "transcript" && text.trim().is_empty() {
        return Err("No transcript text is available to copy.".into());
    }
    let folder=s.folder.join("exports");
    tokio::fs::create_dir_all(&folder).await.map_err(|_| "Could not create the exports folder.")?;
    let path=folder.join(format!("{}-{}.{}",content,m.edit_version,if format=="markdown"{"md"}else{"txt"}));
    library::atomic_text(&path,&text)?;
    if clipboard { copy(&text).await?; }
    let result=json!({"meeting_id":id,"text":text,"path":path,"copied":clipboard,"content":content,"format":format});
    let _=app.emit("cloud-shared",json!({"id":id,"copied":clipboard,"content":content}));
    Ok(result)
}

// The player can release only a generated preview, never an export or original.
pub fn prepare_playback(app:&AppHandle){
    use tauri::Listener;
    let Ok(root)=root(app) else{return};
    if let Ok(entries)=std::fs::read_dir(&root){
        for entry in entries.flatten().filter(|e|e.file_type().is_ok_and(|t|t.is_dir()) && super::safe_id(&e.file_name().to_string_lossy()).is_ok()){
            let dir=entry.path();
            if let Ok(children)=std::fs::read_dir(&dir){
                for child in children.flatten().filter(|e|e.file_type().is_ok_and(|t|t.is_dir()) && e.file_name().to_string_lossy().starts_with(".drive-work-")){
                    let _=std::fs::remove_dir_all(child.path());
                }
            }
            let preview=dir.join("playback-temp");
            if std::fs::symlink_metadata(&preview).is_ok_and(|m|m.is_dir()){
                if let Ok(files)=std::fs::read_dir(&preview){
                    for f in files.flatten(){
                        let p=f.path();
                        if p.extension().is_some_and(|x|x=="wav" || x=="mp3") && p.file_stem().and_then(|v|v.to_str()).is_some_and(|s|super::safe_id(s).is_ok()){let _=std::fs::remove_file(p);}
                    }
                }
            }
        }
    }
    app.listen("cloud-playback-released",move|event|{
        let Ok((id,ticket))=serde_json::from_str::<(String,String)>(event.payload()) else{return};
        if super::safe_id(&id).is_err() || super::safe_id(&ticket).is_err(){return;}
        let dir=root.join(id).join("playback-temp");
        if std::fs::symlink_metadata(&dir).is_ok_and(|m|m.is_dir()){for ext in ["mp3","wav"]{let _=std::fs::remove_file(dir.join(format!("{ticket}.{ext}")));}}
    });
}
