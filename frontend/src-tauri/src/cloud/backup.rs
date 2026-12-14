use super::{
    get,
    library::{self, drive_audio},
};
static CONFIG: Mutex<()> = Mutex::new(());
static TRANSFER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub automatic: bool,
    pub folder: Option<String>,
    #[serde(default)]
    pub drive_account: Option<String>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            automatic: true,
            folder: None,
            drive_account: None,
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Backup {
    pub meeting_id: String,
    #[serde(default)]
    pub title: String,
    pub status: String,
    pub progress: u8,
    pub destination: Option<String>,
    pub error: Option<String>,
    pub edit_version: u64,
    #[serde(default)]
    pub drive_audio: bool,
    #[serde(default)]
    pub cloud_upload_verified: bool,
    #[serde(default)] pub combined_verified:bool,
    #[serde(default)] pub audio_filenames:Vec<String>,
}
static RUNNING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
fn running() -> &'static Mutex<HashSet<String>> {
    RUNNING.get_or_init(|| Mutex::new(HashSet::new()))
}
fn data(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|_| "Could not find backup settings.".into())
}
fn settings(app: &AppHandle) -> Result<Settings, String> {
    let path = data(app)?.join("backup-settings.json");
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| "Backup settings could not be read. Choose the folder again.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(_) => Err("Could not read backup settings.".into()),
    }
}
fn destination(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let folder = std::fs::canonicalize(path).map_err(|_| {
        "That folder is unavailable. Open Google Drive and choose an available folder."
    })?;
    let cloud = app
        .path()
        .home_dir()
        .map_err(|_| "Could not find Google Drive folders.")?
        .join("Library/CloudStorage");
    let relative = folder
        .strip_prefix(&cloud)
        .map_err(|_| "Choose a folder inside Google Drive for desktop.")?;
    let account = relative
        .components()
        .next()
        .ok_or("Choose a folder inside a Google Drive account.")?
        .as_os_str()
        .to_string_lossy();
    if !account.starts_with("GoogleDrive-") || !folder.is_dir() {
        return Err("Choose a folder inside Google Drive for desktop.".into());
    }
    Ok(folder)
}
fn publish(app: &AppHandle, state: &Backup) -> Result<(), String> {
    let folder = data(app)?.join("backup-state");
    std::fs::create_dir_all(&folder).map_err(|_| "Could not save backup progress.")?;
    library::atomic_json(&folder.join(format!("{}.json", state.meeting_id)), state)?;
    let _ = app.emit("cloud-backup", state);
    Ok(())
}

fn visible(settings: &Settings) -> Value {
    json!({"automatic":settings.automatic,"folder":settings.folder,"drive_account":settings.drive_account,"drive_path":drive_audio::display_path()})
}
#[tauri::command]
pub fn cloud_backup_settings(app: AppHandle) -> Result<Value, String> {
    Ok(visible(&settings(&app)?))
}
#[tauri::command]
pub async fn cloud_backup_connect(app: AppHandle) -> Result<Value, String> {
    let email = tokio::task::spawn_blocking(drive_audio::connect)
        .await
        .map_err(|_| "Couldn’t connect to Drive.")??;
    let result = json!({"account":email,"folder":drive_audio::display_path()});
    let _ = app.emit("cloud-drive-connected", &result);
    Ok(result)
}
#[tauri::command]
pub async fn cloud_backup_configure(
    app: AppHandle,
    automatic: bool,
    folder: Option<String>,
    drive_account: Option<String>,
) -> Result<Value, String> {
    let drive_account = match drive_account {
        Some(email) if email.is_empty() => None,
        Some(email) => {
            let expected = email.clone();
            tokio::task::spawn_blocking(move || drive_audio::verify_account(&expected))
                .await
                .map_err(|_| "Couldn’t verify Drive.")??;
            Some(email)
        }
        None => settings(&app)?.drive_account,
    };
    let _lock = CONFIG.lock().unwrap();
    if drive_account.is_some() && folder.as_ref().is_some_and(|s| !s.is_empty()) {
        return Err("Choose Drive audio or a local backup folder.".into());
    }
    let folder = folder
        .filter(|s| !s.is_empty())
        .map(|p| destination(&app, &p).map(|p| p.to_string_lossy().into_owned()))
        .transpose()?;
    let next = Settings {
        automatic,
        folder,
        drive_account,
    };
    library::atomic_json(&data(&app)?.join("backup-settings.json"), &next)?;
    let next = visible(&next);
    let _ = app.emit("cloud-backup-settings", &next);
    Ok(next)
}
#[tauri::command]
pub async fn cloud_backup_choose_folder(app: AppHandle) -> Result<Value, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a Google Drive folder for PartyLine backups")
        .pick_folder(move |folder| {
            let _ = send.send(folder);
        });
    let Some(folder) = receive
        .await
        .map_err(|_| "The folder chooser closed unexpectedly.")?
    else {
        return Ok(json!({"cancelled":true}));
    };
    let path = folder
        .into_path()
        .map_err(|_| "Choose a local Google Drive folder.")?;
    let current = settings(&app)?;
    Ok(
        json!({"cancelled":false,"settings":cloud_backup_configure(app,current.automatic,Some(path.to_string_lossy().into_owned()),None).await?}),
    )
}
#[tauri::command]
pub fn cloud_backup_status(app: AppHandle) -> Result<Value, String> {
    let folder = data(&app)?.join("backup-state");
    let mut states = Vec::new();
    if folder.is_dir() {
        for entry in std::fs::read_dir(folder)
            .map_err(|_| "Could not read backup status.")?
            .flatten()
        {
            if let Ok(bytes) = std::fs::read(entry.path()) {
                if let Ok(mut state) = serde_json::from_slice::<Backup>(&bytes) {
                    if ["queued", "copying", "uploading", "verifying"]
                        .contains(&state.status.as_str())
                        && !running().lock().unwrap().contains(&state.meeting_id)
                    {
                        state.status = "interrupted".into();
                        state.error =
                            Some("PartyLine closed during backup. Retry this recording.".into());
                    }
                    if state.drive_audio && super::safe_id(&state.meeting_id).is_ok() {
                        if let Some((name,mixed))=drive_audio::receipt_status(&super::root(&app)?.join(&state.meeting_id)){
                            state.destination=Some(format!("{}/{}",drive_audio::display_path(),name));
                            state.combined_verified=mixed && state.cloud_upload_verified;
                        }
                    }
                    states.push(state);
                }
            }
        }
    }
    Ok(
        json!({"items":states,"sync_note":"Check combined_verified for the private mix and cloud_upload_verified for the original tracks. Copied refers to a local sync folder."}),
    )
}
#[tauri::command]
pub async fn cloud_backup_start(app: AppHandle, id: String) -> Result<Value, String> {
    let config = settings(&app)?;
    let direct = config.drive_account.is_some();
    let target = if direct {
        None
    } else {
        Some(destination(
            &app,
            config
                .folder
                .as_deref()
                .ok_or("Choose Google Drive storage in Settings first.")?,
        )?)
    };
    let s = get(&app, &id).await?;
    let m = s.meeting.lock().await.clone();
    library::idle(&m)?;
    if m.deleted_at.is_some() {
        return Err("Restore the recording before backing it up.".into());
    }
    if direct && (m.status != "complete" || m.recovery_needed || m.capture.recording) {
        return Err("Finish or recover the recording before moving its audio.".into());
    }
    {
        let mut active = running().lock().unwrap();
        if !active.insert(id.clone()) {
            return Err("This recording is already being backed up.".into());
        }
    }
    let initial = Backup {
        meeting_id: id.clone(),
        title: m.title.clone(),
        status: "queued".into(),
        progress: 0,
        destination: None,
        error: None,
        edit_version: m.edit_version,
        drive_audio: direct,
        cloud_upload_verified: false,combined_verified:false,audio_filenames:Vec::new(),
    };
    if let Err(error) = publish(&app, &initial) {
        running().lock().unwrap().remove(&id);
        return Err(error);
    }
    let first = initial.clone();
    tauri::async_runtime::spawn(async move {
        let mut state = initial;
        let result:Result<(),String> = async {
            if let Some(email)=config.drive_account.clone(){
                let _slot=TRANSFER.acquire().await.map_err(|_|"Drive queue unavailable.")?;
                if settings(&app)?!=config{return Err("Drive settings changed. Retry this recording.".into())}
                {
                    let current=s.meeting.lock().await;
                    library::idle(&current)?;
                    if current.deleted_at.is_some() || current.status!="complete" || current.recovery_needed || current.capture.recording || current.id!=id {
                        return Err("Recording changed before upload. Review it and retry.".into());
                    }
                }
                let base={let m=s.meeting.lock().await;drive_audio::meeting_name(&m.title,&m.created_at)};
                state.status="uploading".into();state.progress=1;state.destination=Some(format!("{}/{base}",drive_audio::display_path()));publish(&app,&state)?;
                let (mut current,client,dir)=(state.clone(),app.clone(),s.folder.clone());
                let receipt=tokio::task::spawn_blocking(move||drive_audio::prepare(&dir,&email,&base,|percent|{
                    current.progress=percent;if percent>=80 {current.status="verifying".into();}
                    let _=publish(&client,&current);
                })).await.map_err(|_|"Drive upload was interrupted.")??;
                let _write=s.write_lock.lock().await;
                let m=s.meeting.lock().await;
                library::idle(&m)?;
                if m.deleted_at.is_some() || m.status!="complete" || m.recovery_needed || m.capture.recording || m.id!=id {
                    return Err("Recording changed during upload. Local audio kept.".into());
                }
                state.destination=Some(format!("{}/{}",drive_audio::display_path(),receipt.directory()));
                let names=receipt.filenames();
                let mixed=receipt.has_mix();
                let (client,dir)=(app.clone(),s.folder.clone());
                tokio::task::spawn_blocking(move||{
                    let _lock=CONFIG.lock().unwrap();
                    if settings(&client)?!=config{return Err("Storage changed. Local audio kept.".into());}
                    drive_audio::release(&dir,&receipt)
                }).await.map_err(|_|"Could not finish Drive storage.")??;
                state.cloud_upload_verified=true;
                state.combined_verified=mixed;
                state.audio_filenames=names.into();
                return Ok(());
            }
            let target=target.ok_or("Choose a folder first.")?;
            let _guard=s.write_lock.lock().await;let snapshot=s.meeting.lock().await.clone();
            library::idle(&snapshot)?;if snapshot.deleted_at.is_some(){return Err("The recording moved to Trash before backup started.".to_string());}
            state.edit_version=snapshot.edit_version;
            state.title=snapshot.title.clone();
            let directory=target.join(&id);safe_directory(&directory)?;
            let destination=directory.join(format!("revision-{}",snapshot.edit_version));safe_directory(&destination)?;
            state.destination=Some(destination.to_string_lossy().into_owned());state.status="copying".into();state.progress=5;publish(&app,&state)?;
            for (index,(channel,name)) in [("me","microphone.wav"),("remote","mac-audio.wav")].into_iter().enumerate(){
                let from=s.folder.clone();let to=destination.join(name);let copy=snapshot.clone();
                tokio::task::spawn_blocking(move||library::render_audio(&copy,&from,channel,&to)).await.map_err(|_|"Audio backup could not finish.".to_string())??;
                state.progress=40+index as u8*40;publish(&app,&state)?;
            }
            let transcript=library::export_text(&snapshot,"transcript","markdown")?;
            library::atomic_text(&destination.join("transcript.md"),&transcript)?;
            let notes=if snapshot.notes_need_review{"Notes need review after recording edits.".to_owned()}else{snapshot.notes.clone()};
            library::atomic_text(&destination.join("notes.md"),&notes)?;
            library::atomic_json(&destination.join("recording.json"),&json!({"id":snapshot.id,"title":snapshot.title,"created_at":snapshot.created_at,"edit_version":snapshot.edit_version,"start":snapshot.trim_start,"end":snapshot.trim_end.unwrap_or(snapshot.duration),"redactions_applied":!snapshot.redactions.is_empty(),"notes_need_review":snapshot.notes_need_review}))?;
            library::atomic_json(&directory.join("latest.json"),&json!({"revision":snapshot.edit_version,"folder":format!("revision-{}",snapshot.edit_version)}))?;
            Ok::<(),String>(())
        }.await;
        match result {
            Ok(()) => {
                state.status = if direct { "verified" } else { "copied" }.into();
                state.progress = 100;
            }
            Err(error) => {
                state.status = "failed".into();
                state.error = Some(error);
            }
        }
        let _ = publish(&app, &state);
        running().lock().unwrap().remove(&id);
    });
    Ok(json!({"accepted":true,"backup":first}))
}
fn safe_directory(path: &std::path::Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_dir() => {
            Err("Backup destination contains an unsafe path. Choose another folder.".into())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path).map_err(|_| "Could not create the backup folder.".into())
        }
        Err(_) => Err("Could not inspect the backup folder.".into()),
    }
}
// A text edit must never opt an older recording into lossy conversion.
pub async fn edited(app: AppHandle, id: String, renamed:bool) {
    if renamed && settings(&app).is_ok_and(|s|s.automatic && s.drive_account.is_some()){
        if let Ok(s)=get(&app,&id).await {
            if s.folder.join(drive_audio::RECEIPT).is_file(){
                let _=cloud_backup_start(app,id).await;
            }
        }
        return;
    }
    if settings(&app).is_ok_and(|s| s.drive_account.is_none() && s.folder.is_some()) {
        automatic(app, id).await;
    }
}
pub async fn automatic(app: AppHandle, id: String) {
    let Ok(config) = settings(&app) else { return };
    if !config.automatic
        || (config.folder.is_none() && config.drive_account.is_none())
        || running().lock().unwrap().contains(&id)
    {
        return;
    }
    let direct = config.drive_account.is_some();
    if direct {
        let Ok(s) = get(&app, &id).await else { return };
        let m = s.meeting.lock().await;
        if m.deleted_at.is_some()
            || m.status != "complete"
            || m.recovery_needed
            || s.folder.join(drive_audio::RECEIPT).exists()
        {
            return;
        }
    }
    if let Err(error) = cloud_backup_start(app.clone(), id.clone()).await {
        if running().lock().unwrap().contains(&id) {
            return;
        }
        let title = match get(&app, &id).await {
            Ok(s) => s.meeting.lock().await.title.clone(),
            Err(_) => String::new(),
        };
        let _ = publish(
            &app,
            &Backup {
                meeting_id: id,
                title,
                status: "failed".into(),
                progress: 0,
                destination: None,
                error: Some(error),
                edit_version: 0,
                drive_audio: direct,
                cloud_upload_verified: false,combined_verified:false,audio_filenames:Vec::new(),
            },
        );
    }
}
pub fn resume(app: AppHandle) {
    if !settings(&app).is_ok_and(|s| s.automatic && s.drive_account.is_some()) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let Ok(list) = cloud_backup_status(app.clone()) else {
            return;
        };
        for row in list["items"].as_array().into_iter().flatten() {
            if row["drive_audio"] == true
                && (row["status"] == "interrupted" || row["status"] == "failed")
            {
                if let Some(id) = row["meeting_id"].as_str() {
                    let _ = cloud_backup_start(app.clone(), id.to_owned()).await;
                }
            }
        }
    });
}
