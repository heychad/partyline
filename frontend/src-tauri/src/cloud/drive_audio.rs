//! Private audio storage. No sync-folder state is accepted as proof of upload.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub const RECEIPT: &str = "drive-audio.json";
pub const TRACKS: [&str; 2] = ["microphone", "mac-audio"];
const RCLONE: &str = "/opt/homebrew/bin/rclone";
const FFMPEG: &str = "/opt/homebrew/bin/ffmpeg";
const OFFLINE: &str =
    "Couldn’t reach Google Drive. Check your connection and reconnect PartyLine in Settings.";
// FFmpeg 9.0 and older leave up to 46 samples of end padding when a track ends just past an
// MP3 frame. Anything shorter than the source, or a whole frame longer, is wrong.
const MP3_FRAME: u64 = 1152;
const MISMATCH: &str = "Drive audio could not be verified. Check both tracks in Drive and retry.";
const CONVERT: &str = "Couldn’t verify the MP3 audio. Check FFmpeg and free space, then retry.";

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct DigestInfo {
    bytes: u64,
    sha256: String,
}
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Track {
    source: DigestInfo,
    frames: u32,
    rate: u32,
    mp3: DigestInfo,
    file_id: String,
}
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Combined {
    mp3: DigestInfo,
    frames: u32,
    rate: u32,
    file_id: String,
}
const MIX: &str = "Combined.mp3";
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Receipt {
    #[serde(default)]
    folder_id: String,
    #[serde(default)]
    folder_name: String,
    #[serde(default)]
    combined: Option<Combined>,
    meeting_id: String,
    account: String,
    tracks: [Track; 2],
}
fn digest(path: &Path) -> Result<DigestInfo, String> {
    if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        return Err(MISMATCH.into());
    }
    let mut f = fs::File::open(path).map_err(|_| MISMATCH)?;
    let mut sha = Sha256::new();
    let mut buf = vec![0; 128 * 1024];
    let mut bytes = 0;
    loop {
        let n = f.read(&mut buf).map_err(|_| MISMATCH)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        sha.update(&buf[..n]);
    }
    if bytes == 0 {
        return Err(MISMATCH.into());
    }
    Ok(DigestInfo {
        bytes,
        sha256: format!("{:x}", sha.finalize()),
    })
}
fn info(path: &Path) -> Result<(u32, u32), String> {
    let reader = hound::WavReader::open(path).map_err(|_| CONVERT)?;
    let spec = reader.spec();
    if spec.channels != 1
        || spec.bits_per_sample != 16
        || reader.duration() == 0
        || ![16000, 22050, 24000, 32000, 44100, 48000].contains(&spec.sample_rate)
        || fs::metadata(path).map_err(|_| CONVERT)?.len() != reader.duration() as u64 * 2 + 44
    {
        return Err("This WAV needs review. PartyLine kept the original.".into());
    }
    Ok((reader.duration(), spec.sample_rate))
}
fn cli() -> Command {
    let mut c = Command::new(RCLONE);
    c.stdin(Stdio::null()).stderr(Stdio::null()).args([
        "--contimeout",
        "15s",
        "--timeout",
        "90s",
        "--retries",
        "2",
        "--low-level-retries",
        "3",
    ]);
    c
}
fn json(c: &mut Command) -> Result<Value, String> {
    let out = c
        .output()
        .map_err(|_| "Install rclone to use Google Drive audio.")?;
    if !out.status.success() {
        return Err(OFFLINE.into());
    }
    serde_json::from_slice(&out.stdout).map_err(|_| OFFLINE.into())
}
// A moved archive keeps its ID. Check it in its actual parent, then scope all
// file operations to that ID so a replacement with the same name cannot take over.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct Location {
    parent_id: String,
    folder_id: String,
    display_path: String,
}
const LOCATION_ERROR: &str = "Check the private Drive folder location. Local audio is safe.";
static LOCATION: std::sync::OnceLock<Result<Option<Location>, String>> = std::sync::OnceLock::new();
fn parse_location(bytes: &[u8]) -> Result<Location, String> {
    let loc: Location = serde_json::from_slice(bytes).map_err(|_| LOCATION_ERROR)?;
    let valid_id = |s: &str| {
        (10..=256).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    };
    if !valid_id(&loc.parent_id)
        || !valid_id(&loc.folder_id)
        || loc.folder_id == loc.parent_id
        || !loc.display_path.starts_with("My Drive/")
        || loc.display_path.len() > 1024
        || loc.display_path.chars().any(char::is_control)
        || loc
            .display_path
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(LOCATION_ERROR.into());
    }
    Ok(loc)
}
pub fn initialize_location(dir: Option<PathBuf>) {
    LOCATION.get_or_init(|| {
        let p = dir.ok_or(LOCATION_ERROR)?.join("drive-location.json");
        match fs::read(p) {
            Ok(bytes) => parse_location(&bytes).map(Some),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(LOCATION_ERROR.into()),
        }
    });
}
fn location() -> Result<Option<&'static Location>, String> {
    match LOCATION.get() {
        None | Some(Ok(None)) => Ok(None),
        Some(Ok(Some(loc))) => Ok(Some(loc)),
        Some(Err(err)) => Err(err.clone()),
    }
}
pub fn display_path() -> &'static str {
    match location() {
        Ok(Some(loc)) => &loc.display_path,
        Ok(None) => "My Drive/PartyLine",
        Err(_) => "Drive folder unavailable",
    }
}
fn data_cli() -> Result<Command, String> {
    let mut c = cli();
    if let Some(loc) = location()? {
        c.args(["--drive-root-folder-id", &loc.folder_id]);
    }
    Ok(c)
}
fn list_with(mut c: Command, remote: &str, dirs: bool) -> Result<Value, String> {
    c.args([
        "lsjson",
        remote,
        "--metadata",
        "--drive-metadata-owner",
        "read",
        "--drive-metadata-permissions",
        "read",
    ]);
    if dirs {
        c.arg("--dirs-only");
    } else {
        c.args(["--files-only", "--hash", "--hash-type", "sha256"]);
    }
    json(&mut c)
}
fn owner(row: &Value) -> Result<String, String> {
    let msg =
        "Google Drive storage must be private. Check the PartyLine folder’s sharing settings.";
    let metadata = &row["Metadata"];
    let permissions: Vec<Value> =
        serde_json::from_str(metadata["permissions"].as_str().ok_or(msg)?).map_err(|_| msg)?;
    if permissions.len() != 1
        || permissions[0]["type"] != "user"
        || permissions[0]["role"] != "owner"
    {
        return Err(msg.into());
    }
    metadata["owner"]
        .as_str()
        .filter(|s| s.contains('@'))
        .map(str::to_owned)
        .ok_or_else(|| msg.into())
}
fn folder_owner(parent: &str, name: &str) -> Result<String, String> {
    let list = list_with(data_cli()?, parent, true)?;
    checked_folder(&list, name, None)
}
fn checked_folder(list: &Value, name: &str, expected: Option<&str>) -> Result<String, String> {
    let mut rows = list
        .as_array()
        .ok_or(MISMATCH)?
        .iter()
        .filter(|v| v["Name"] == name);
    let row = rows.next().ok_or(MISMATCH)?;
    if expected.is_some_and(|id| row["ID"] != id)
        || rows.next().is_some()
        || row["IsDir"] != true
        || row.get("OrigID").is_some_and(|v| v != &row["ID"])
    {
        return Err(MISMATCH.into());
    }
    owner(row)
}
pub fn account() -> Result<String, String> {
    if let Some(loc) = location()? {
        let mut c = cli();
        c.args(["--drive-root-folder-id", &loc.parent_id]);
        let rows = list_with(c, "partyline:", true)?;
        return checked_folder(
            &rows,
            loc.display_path.rsplit('/').next().ok_or(LOCATION_ERROR)?,
            Some(&loc.folder_id),
        );
    }
    folder_owner("partyline:", "PartyLine")
}
pub fn connect() -> Result<String, String> {
    let moved = location()?.is_some();
    if list_with(cli(), "partyline:", true).is_ok() {
        if !moved {
            run(cli().args(["mkdir", "partyline:PartyLine"]), OFFLINE)?;
        }
        return account();
    }
    let list = cli()
        .arg("listremotes")
        .output()
        .map_err(|_| "Install rclone to connect Drive.")?;
    if !list.status.success() {
        return Err(OFFLINE.into());
    }
    let mut c = cli();
    if String::from_utf8_lossy(&list.stdout)
        .lines()
        .any(|l| l == "partyline:")
    {
        c.args(["config", "reconnect", "partyline:", "--auto-confirm"]);
    } else {
        c.args([
            "config",
            "create",
            "partyline",
            "drive",
            "scope",
            "drive.file",
            "--no-output",
        ]);
    }
    if !c.stdout(Stdio::null()).status().is_ok_and(|s| s.success()) {
        return Err(OFFLINE.into());
    }
    if !moved {
        run(cli().args(["mkdir", "partyline:PartyLine"]), OFFLINE)?;
    }
    account()
}
pub fn verify_account(expected: &str) -> Result<(), String> {
    if !account()?.eq_ignore_ascii_case(expected) {
        return Err("Drive account changed. Reconnect the original account.".into());
    }
    Ok(())
}
fn run(c: &mut Command, err: &str) -> Result<(), String> {
    if !c
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
    {
        return Err(err.into());
    }
    Ok(())
}
fn ffmpeg_program() -> PathBuf {
    let bundled = std::env::current_exe()
        .ok()
        .map(|p| p.with_file_name("ffmpeg"));
    // Use the same encoder for retries, including transfers begun before an app upgrade.
    let program = if Path::new(FFMPEG).is_file() {
        PathBuf::from(FFMPEG)
    } else {
        bundled.unwrap_or_else(|| PathBuf::from(FFMPEG))
    };
    program
}
fn ffmpeg(input: &Path) -> Command {
    let mut c = Command::new(ffmpeg_program());
    c.args(["-nostdin", "-n", "-v", "error", "-xerror", "-i"])
        .arg(input)
        .args(["-map", "0:a:0", "-map_metadata", "-1"]);
    c
}
fn encode(wav: &Path, mp3: &Path) -> Result<Track, String> {
    let (frames, rate) = info(wav)?;
    let source = digest(wav)?;
    run(
        ffmpeg(wav)
            .args(["-c:a", "libmp3lame", "-b:a", "64k", "-write_xing", "1"])
            .arg(mp3),
        CONVERT,
    )?;
    validate_mp3(mp3, frames, rate)?;
    Ok(Track {
        source,
        frames,
        rate,
        mp3: digest(mp3)?,
        file_id: String::new(),
    })
}
fn id(folder: &Path) -> Result<String, String> {
    let name = folder
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(MISMATCH)?;
    if uuid::Uuid::parse_str(name)
        .map_err(|_| MISMATCH)?
        .to_string()
        != name
        || !fs::symlink_metadata(folder).is_ok_and(|m| m.is_dir())
    {
        return Err(MISMATCH.into());
    }
    Ok(name.into())
}
fn scratch(folder: &Path) -> Result<tempfile::TempDir, String> {
    tempfile::Builder::new()
        .prefix(".drive-work-")
        .tempdir_in(folder)
        .map_err(|_| "Could not prepare temporary audio. Check disk space.".into())
}
const PENDING: &str = "drive-pending.json";
const RENAME_ERROR: &str = "Couldn’t rename the MP3s in Drive. Retry the backup.";
const CONFLICT: &str = "Another file has the same name in Drive. Rename the other file and retry.";

// Uploads use fixed staging names until Drive has supplied the file IDs.
// Afterwards a title edit, interrupted rename or legacy layout must all play.
fn audio_row<'a>(rows: &'a Value, id: &str, staging: &str) -> Result<&'a Value, String> {
    let entries = rows.as_array().ok_or(MISMATCH)?;
    let mut matches = entries.iter().filter(|v| {
        if id.is_empty() {
            v["Name"] == staging
        } else {
            v["ID"] == id
        }
    });
    let row = matches.next().ok_or(MISMATCH)?;
    let name = row["Name"].as_str().ok_or(MISMATCH)?;
    if matches.next().is_some()
        || !name.ends_with(".mp3")
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err(MISMATCH.into());
    }
    if entries.iter().filter(|v| v["Name"] == name).count() != 1 {
        return Err(CONFLICT.into());
    }
    Ok(row)
}

impl Receipt {
    pub fn filenames(&self) -> [String; 3] {
        ["Combined", "Microphone", "Mac audio"]
            .map(|part| format!("{} — {part}.mp3", self.folder_name))
    }
}

// Build the entire plan before moving anything. A stale name may be read,
// but a conflicting name must never be used as a destination.
fn moves(rows: &Value, r: &Receipt) -> Result<Vec<(String, String)>, String> {
    let mix = r.combined.as_ref().ok_or(MISMATCH)?;
    let ids = [&mix.file_id, &r.tracks[0].file_id, &r.tracks[1].file_id];
    let entries = rows.as_array().ok_or(MISMATCH)?;
    let mut plan = Vec::new();
    for (id, new) in ids.into_iter().zip(r.filenames()) {
        if id.is_empty()
            || new.len() > 255
            || new.contains('/')
            || new.chars().any(char::is_control)
        {
            return Err(MISMATCH.into());
        }
        let old = audio_row(rows, id, "")?["Name"].as_str().ok_or(MISMATCH)?;
        if entries.iter().any(|e| {
            e["ID"] != id.as_str()
                && e["Name"]
                    .as_str()
                    .is_some_and(|s| s.to_lowercase() == new.to_lowercase())
        }) {
            return Err(CONFLICT.into());
        }
        if old != new {
            plan.push((old.to_owned(), new));
        }
    }
    Ok(plan)
}

fn align_files(rows: &Value, r: &Receipt) -> Result<(), String> {
    for (old, new) in moves(rows, r)? {
        run(
            folder_cli(&r.folder_id)?
                .args(["moveto", "--immutable"])
                .arg(format!("partyline:{old}"))
                .arg(format!("partyline:{new}")),
            RENAME_ERROR,
        )?;
    }
    Ok(())
}

fn match_remote(rows: &Value, receipt: &mut Receipt) -> Result<(), String> {
    for (name, t) in TRACKS.iter().zip(&mut receipt.tracks) {
        let row = audio_row(rows, &t.file_id, &format!("{name}.mp3"))?;
        let remote_id = row["ID"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(MISMATCH)?;
        let hashes = &row["Hashes"];
        let hash = hashes
            .get("sha256")
            .or_else(|| hashes.get("SHA-256"))
            .and_then(Value::as_str);
        if owner(row)? != receipt.account
            || row.get("OrigID").is_some_and(|v| v != &row["ID"])
            || row["IsDir"] != false
            || row["Size"].as_u64() != Some(t.mp3.bytes)
            || hash != Some(&t.mp3.sha256)
            || (!t.file_id.is_empty() && t.file_id != remote_id)
        {
            return Err(MISMATCH.into());
        }
        t.file_id = remote_id.into();
    }
    if receipt.tracks[0].file_id == receipt.tracks[1].file_id {
        return Err(MISMATCH.into());
    }
    Ok(())
}
// The Drive folder ID, not the title, identifies a recording.
fn parent_path() -> Result<&'static str, String> {
    Ok(if location()?.is_some() {
        "partyline:"
    } else {
        "partyline:PartyLine"
    })
}
fn path_for(name: &str) -> Result<String, String> {
    if name.is_empty()
        || name.contains('/')
        || name == "."
        || name == ".."
        || name.chars().any(char::is_control)
    {
        return Err(MISMATCH.into());
    }
    let top = parent_path()?;
    Ok(if top.ends_with(':') {
        format!("{top}{name}")
    } else {
        format!("{top}/{name}")
    })
}
fn folder_cli(id: &str) -> Result<Command, String> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(MISMATCH.into());
    }
    let mut c = cli();
    c.args(["--drive-root-folder-id", id]);
    Ok(c)
}
fn folder_entry(
    rows: &Value,
    name: &str,
    expected: &str,
    account: &str,
) -> Result<(String, String), String> {
    let mut matches = rows.as_array().ok_or(MISMATCH)?.iter().filter(|v| {
        if expected.is_empty() {
            v["Name"] == name
        } else {
            v["ID"] == expected
        }
    });
    let row = matches.next().ok_or(MISMATCH)?;
    let id = row["ID"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(MISMATCH)?;
    let actual = row["Name"].as_str().ok_or(MISMATCH)?;
    if matches.next().is_some()
        || row["IsDir"] != true
        || row.get("OrigID").is_some_and(|v| v != &row["ID"])
        || owner(row)? != account
    {
        return Err(MISMATCH.into());
    }
    Ok((id.to_owned(), actual.to_owned()))
}
pub fn meeting_name(title: &str, created_at: &str) -> String {
    let date = chrono::DateTime::parse_from_rfc3339(created_at)
        .map(|d| {
            d.with_timezone(&chrono::Local)
                .format("%Y-%m-%d")
                .to_string()
        })
        .unwrap_or_default();
    let safe: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' => '∕',
            c if c.is_control() => ' ',
            _ => c,
        })
        .collect();
    let safe = safe.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut short = String::new();
    for c in safe.chars() {
        if short.len() + c.len_utf8() > 200 {
            break;
        }
        short.push(c);
    }
    let stem = short.trim_matches([' ', '.']);
    let stem = if stem.is_empty() { "Meeting" } else { stem };
    if date.is_empty() {
        stem.into()
    } else {
        format!("{date} — {stem}")
    }
}
fn available_name(base: &str, id: &str, rows: &Value, own: &str) -> Result<String, String> {
    let entries = rows.as_array().ok_or(MISMATCH)?;
    for name in [base.to_string(), format!("{base} ({})", &id[..8])] {
        if !entries.iter().any(|e| {
            e["ID"] != own
                && e["Name"]
                    .as_str()
                    .is_some_and(|v| v.to_lowercase() == name.to_lowercase())
        }) {
            return Ok(name);
        }
    }
    Err("Another Drive folder already uses this name. Rename the meeting and retry.".into())
}
pub fn receipt_status(folder: &Path) -> Option<(String, bool)> {
    let r = read(folder).ok()?;
    Some((
        if r.folder_name.is_empty() {
            r.meeting_id
        } else {
            r.folder_name
        },
        r.combined.is_some(),
    ))
}
impl Receipt {
    pub fn directory(&self) -> &str {
        &self.folder_name
    }
    pub fn has_mix(&self) -> bool {
        self.combined.is_some()
    }
}
fn resolve(r: &mut Receipt) -> Result<(), String> {
    let list = list_with(data_cli()?, parent_path()?, true)?;
    (r.folder_id, r.folder_name) = folder_entry(&list, &r.meeting_id, &r.folder_id, &r.account)?;
    Ok(())
}
fn align_name(folder: &Path, r: &mut Receipt, base: &str) -> Result<(), String> {
    let rows = list_with(data_cli()?, parent_path()?, true)?;
    let (id, current) = folder_entry(&rows, &r.meeting_id, &r.folder_id, &r.account)?;
    let name = available_name(base, &r.meeting_id, &rows, &id)?;
    if name != current {
        // Persist the stable ID *before* moving, including on the first upload.
        // Recovery can still find the folder if the process exits mid-rename.
        super::atomic_json(&folder.join("drive-folder.json"), &id)?;
        checked_folder(&rows, &current, Some(&id))?;
        run(
            data_cli()?
                .args(["moveto", "--immutable"])
                .arg(path_for(&current)?)
                .arg(path_for(&name)?),
            "Couldn’t rename the private Drive folder. Retry the backup.",
        )?;
        let updated = list_with(data_cli()?, parent_path()?, true)?;
        if checked_folder(&updated, &name, Some(&id))? != r.account {
            return Err(MISMATCH.into());
        }
    }
    r.folder_id = id;
    r.folder_name = name;
    Ok(())
}
fn validate_mp3(mp3: &Path, frames: u32, rate: u32) -> Result<(), String> {
    let mut child = ffmpeg(mp3)
        .args(["-f", "s16le", "-ac", "1", "-ar", &rate.to_string(), "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| CONVERT)?;
    let bytes = io::copy(&mut child.stdout.take().ok_or(CONVERT)?, &mut io::sink());
    let bytes = bytes.map_err(|_| CONVERT)?;
    let expected = frames as u64 * 2;
    if !child.wait().is_ok_and(|s| s.success())
        || !(expected..expected + MP3_FRAME * 2).contains(&bytes)
    {
        return Err(CONVERT.into());
    }
    Ok(())
}
fn decode(mp3: &Path, wav: &Path, frames: u32, rate: u32) -> Result<(), String> {
    run(
        ffmpeg(mp3)
            .args(["-af", &format!("atrim=end_sample={frames}")])
            .args(["-c:a", "pcm_s16le", "-fflags", "+bitexact"])
            .arg(wav),
        CONVERT,
    )?;
    if info(wav)? != (frames, rate) {
        return Err(CONVERT.into());
    }
    Ok(())
}
fn mix(inputs: [&Path; 2], out: &Path, tracks: &[Track; 2]) -> Result<Combined, String> {
    let frames = tracks[0].frames.max(tracks[1].frames);
    let rate = tracks[0].rate;
    if rate != tracks[1].rate {
        return Err(CONVERT.into());
    }
    let mut c = Command::new(ffmpeg_program());
    c.args(["-v","error","-nostdin","-xerror","-n","-i"]).arg(inputs[0]).arg("-i").arg(inputs[1])
     .args(["-filter_complex","[0:a:0][1:a:0]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95:attack=5:release=50:level=0:latency=1[mix]","-map","[mix]","-map_metadata","-1","-c:a","libmp3lame","-b:a","64k","-write_xing","1"]).arg(out);
    run(&mut c, CONVERT)?;
    validate_mp3(out, frames, rate)?;
    Ok(Combined {
        frames,
        rate,
        mp3: digest(out)?,
        file_id: String::new(),
    })
}
fn check_mix(rows: &Value, r: &Receipt, m: &Combined) -> Result<String, String> {
    let row = audio_row(rows, &m.file_id, MIX)?;
    let id = row["ID"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(MISMATCH)?;
    if row["IsDir"] != false
        || owner(row)? != r.account
        || row.get("OrigID").is_some_and(|v| v != &row["ID"])
        || (!m.file_id.is_empty() && m.file_id != id)
        || r.tracks.iter().any(|t| t.file_id == id)
        || row["Size"].as_u64() != Some(m.mp3.bytes)
        || row["Hashes"]["sha256"] != m.mp3.sha256
        || m.frames != r.tracks[0].frames.max(r.tracks[1].frames)
        || m.rate != r.tracks[0].rate
    {
        return Err(MISMATCH.into());
    }
    Ok(id.to_owned())
}
fn fetch(
    r: &Receipt,
    rows: &Value,
    file_id: &str,
    hash: &DigestInfo,
    path: &Path,
) -> Result<(), String> {
    let name = audio_row(rows, file_id, "")?["Name"]
        .as_str()
        .ok_or(MISMATCH)?;
    run(
        folder_cli(&r.folder_id)?
            .arg("copyto")
            .arg(format!("partyline:{name}"))
            .arg(path),
        OFFLINE,
    )?;
    if digest(path)? != *hash {
        return Err(MISMATCH.into());
    }
    Ok(())
}
fn upload(id: &str, file: &Path, name: &str) -> Result<(), String> {
    run(
        folder_cli(id)?
            .args(["copyto", "--immutable", "--checksum"])
            .arg(file)
            .arg(format!("partyline:{name}")),
        "Drive upload failed. Check your connection and available space, then retry.",
    )
}
fn verified(r: &mut Receipt) -> Result<Value, String> {
    verify_account(&r.account)?;
    resolve(r)?;
    let rows = list_with(folder_cli(&r.folder_id)?, "partyline:", false)?;
    match_remote(&rows, r)?;
    Ok(rows)
}
fn read(folder: &Path) -> Result<Receipt, String> {
    read_at(folder, RECEIPT)
}
fn read_at(folder: &Path, filename: &str) -> Result<Receipt, String> {
    let r: Receipt =
        serde_json::from_slice(&fs::read(folder.join(filename)).map_err(|_| MISMATCH)?)
            .map_err(|_| MISMATCH)?;
    if r.meeting_id != id(folder)? {
        return Err(MISMATCH.into());
    }
    Ok(r)
}
// An interrupted recording may be the only usable source for recovery. Its
// verified Drive copy must never be treated as permission to discard the WAVs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Originals {
    Keep,
    RemoveAfterVerification,
}

pub fn upload_policy(m: &super::model::Meeting, id: &str) -> Result<Originals, String> {
    super::idle(m)?;
    if m.deleted_at.is_some() {
        return Err("Restore the recording before backing it up.".into());
    }
    if m.id != id || m.capture.recording {
        return Err("Wait for recording to stop before backing up.".into());
    }
    match m.status.as_str() {
        "interrupted" => Ok(Originals::Keep),
        "complete" if m.recovery_needed => Ok(Originals::Keep),
        "complete" => Ok(Originals::RemoveAfterVerification),
        _ => Err("Wait for recording to stop before backing up.".into()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trigger {
    Stopped,
    Startup,
    Retry,
}

pub fn should_queue(
    m: &super::model::Meeting,
    folder: &Path,
    trigger: Trigger,
) -> bool {
    let Some(id) = folder.file_name().and_then(|s| s.to_str()) else { return false };
    let Ok(policy) = upload_policy(m, id) else { return false };
    if trigger == Trigger::Retry {
        // A crashed transfer can have a saved receipt but unfinished cleanup.
        return true;
    }
    if folder.join(RECEIPT).exists() {
        return false;
    }
    // Never sweep the old completed library into Drive on startup.
    if trigger == Trigger::Startup && policy != Originals::Keep {
        return false;
    }
    // Starting capture can fail before either device has written a sample.
    // If only one track survived, queue it so preflight can show the error.
    TRACKS.iter().any(|name| {
        fs::symlink_metadata(folder.join(format!("{name}.wav")))
            .is_ok_and(|m| m.is_file() && m.len() > 44)
    })
}

pub fn has_local_audio(folder: &Path) -> bool {
    TRACKS.iter().all(|name| {
        let path = folder.join(format!("{name}.wav"));
        fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) && info(&path).is_ok()
    })
}


pub fn prepare(
    folder: &Path,
    email: &str,
    base: &str,
    mut progress: impl FnMut(u8),
) -> Result<Receipt, String> {
    let meeting_id = id(folder)?;
    if !folder.join(RECEIPT).try_exists().map_err(|_| MISMATCH)? && !has_local_audio(folder) {
        return Err("Both audio tracks are needed for Drive. Check the saved audio before retrying. Local files kept.".into());
    }
    verify_account(email)?;
    let tmp = scratch(folder)?;
    let saved = folder.join(RECEIPT).try_exists().map_err(|_| MISMATCH)?;
    let pending = folder.join(PENDING).try_exists().map_err(|_| MISMATCH)?;
    let mut checked = None;
    let mut r = if saved || pending {
        let mut r = if pending {
            read_at(folder, PENDING)?
        } else {
            read(folder)?
        };
        if r.account != email {
            return Err(MISMATCH.into());
        }
        let anchor = folder.join("drive-folder.json");
        if r.folder_id.is_empty() && anchor.try_exists().map_err(|_| MISMATCH)? {
            r.folder_id = serde_json::from_slice(&fs::read(anchor).map_err(|_| MISMATCH)?)
                .map_err(|_| MISMATCH)?;
        }
        let rows = verified(&mut r)?;
        if pending {
            check_mix(&rows, &r, r.combined.as_ref().ok_or(MISMATCH)?)?;
            if saved {
                let old = read(folder)?;
                if old.tracks != r.tracks
                    || old.account != r.account
                    || (!old.folder_id.is_empty() && old.folder_id != r.folder_id)
                    || (old.combined.is_some() && old.combined != r.combined)
                {
                    return Err(MISMATCH.into());
                }
            } else {
                for (name, t) in TRACKS.iter().zip(&r.tracks) {
                    if digest(&folder.join(format!("{name}.wav")))? != t.source {
                        return Err(MISMATCH.into());
                    }
                }
            }
        }
        checked = Some(rows);
        r
    } else {
        let anchor = folder.join("drive-folder.json");
        let list = list_with(data_cli()?, parent_path()?, true)?;
        let (folder_id, folder_name) = if anchor.try_exists().map_err(|_| MISMATCH)? {
            let known: String = serde_json::from_slice(&fs::read(&anchor).map_err(|_| MISMATCH)?)
                .map_err(|_| MISMATCH)?;
            folder_entry(&list, &meeting_id, &known, email)?
        } else {
            // A UUID staging folder also resumes incomplete uploads from earlier builds.
            run(
                data_cli()?.arg("mkdir").arg(path_for(&meeting_id)?),
                OFFLINE,
            )?;
            let list = list_with(data_cli()?, parent_path()?, true)?;
            let pair = folder_entry(&list, &meeting_id, "", email)?;
            super::atomic_json(&anchor, &pair.0)?;
            pair
        };
        let mut tracks = Vec::new();
        for (i, name) in TRACKS.iter().enumerate() {
            let file = format!("{name}.mp3");
            let mp3 = tmp.path().join(&file);
            let track = encode(&folder.join(format!("{name}.wav")), &mp3)?;
            progress(10 + i as u8 * 25);
            upload(&folder_id, &mp3, &file)?;
            progress(25 + i as u8 * 25);
            tracks.push(track);
        }
        Receipt {
            meeting_id,
            account: email.into(),
            tracks: tracks.try_into().map_err(|_| MISMATCH)?,
            folder_id,
            folder_name,
            combined: None,
        }
    };
    if r.combined.is_none() {
        let inputs = if saved {
            let pair = TRACKS.map(|name| tmp.path().join(format!("{name}.mp3")));
            for (i, source) in pair.iter().enumerate() {
                fetch(
                    &r,
                    checked.as_ref().ok_or(MISMATCH)?,
                    &r.tracks[i].file_id,
                    &r.tracks[i].mp3,
                    source,
                )?;
            }
            pair
        } else {
            TRACKS.map(|name| folder.join(format!("{name}.wav")))
        };
        let path = tmp.path().join(MIX);
        let combined = mix([&inputs[0], &inputs[1]], &path, &r.tracks)?;
        progress(69);
        upload(&r.folder_id, &path, MIX)?;
        r.combined = Some(combined);
    }
    progress(82);
    let rows = list_with(folder_cli(&r.folder_id)?, "partyline:", false)?;
    match_remote(&rows, &mut r)?;
    let mix_id = check_mix(&rows, &r, r.combined.as_ref().ok_or(MISMATCH)?)?;
    r.combined.as_mut().ok_or(MISMATCH)?.file_id = mix_id;
    // Persist all IDs before any names change. Keep the WAVs and the previous
    // receipt until save_verified() has checked the current recording under its lock.
    if !pending && (!saved || read(folder)?.combined.is_none()) {
        super::atomic_json(&folder.join(PENDING), &r)?;
    }
    align_name(folder, &mut r, base)?;
    align_files(&rows, &r)?;
    let final_rows = verified(&mut r)?;
    if !moves(&final_rows, &r)?.is_empty() {
        return Err(RENAME_ERROR.into());
    }
    check_mix(&final_rows, &r, r.combined.as_ref().ok_or(MISMATCH)?)?;
    progress(96);
    Ok(r)
}
pub fn preview_mix(folder: &Path, target: &Path) -> Result<bool, String> {
    if !folder.join(RECEIPT).is_file() || has_local_audio(folder) {
        return Ok(false);
    }
    let mut r = read(folder)?;
    let Some(mix) = r.combined.clone() else {
        return Ok(false);
    };
    verify_account(&r.account)?;
    resolve(&mut r)?;
    let rows = list_with(folder_cli(&r.folder_id)?, "partyline:", false)?;
    if check_mix(&rows, &r, &mix).is_err() {
        return Ok(false);
    }
    let tmp = scratch(folder)?;
    let path = tmp.path().join(MIX);
    if fetch(&r, &rows, &mix.file_id, &mix.mp3, &path).is_err() {
        return Ok(false);
    }
    fs::rename(path, target).map_err(|_| "Could not prepare Drive playback.")?;
    Ok(true)
}

// Only reached while holding the meeting and settings locks after a fresh online check.
pub fn save_verified(folder: &Path, r: &Receipt, originals: Originals) -> Result<(), String> {
    if id(folder)? != r.meeting_id || r.tracks.iter().any(|t| t.file_id.is_empty()) {
        return Err(MISMATCH.into());
    }
    let saved = folder.join(RECEIPT).try_exists().map_err(|_| MISMATCH)?;
    if saved {
        let old = read(folder)?;
        if old.tracks != r.tracks
            || old.account != r.account
            || (!old.folder_id.is_empty() && old.folder_id != r.folder_id)
            || (old.combined.is_some() && old.combined != r.combined)
        {
            return Err(MISMATCH.into());
        }
    }
    if r.combined.as_ref().is_none_or(|mix| mix.file_id.is_empty()) {
        return Err(MISMATCH.into());
    }
    let mut paths = Vec::new();
    for (name, t) in TRACKS.iter().zip(&r.tracks) {
        let path = folder.join(format!("{name}.wav"));
        if saved && !path.try_exists().map_err(|_| MISMATCH)? {
            continue;
        }
        if digest(&path)? != t.source {
            return Err("Audio changed during upload. Retry the recording.".into());
        }
        paths.push(path);
    }
    super::atomic_json(&folder.join(RECEIPT), r)?;
    if read(folder)? != *r {
        return Err(MISMATCH.into());
    }
    fs::File::open(folder)
        .and_then(|d| d.sync_all())
        .map_err(|_| "Couldn’t save the Drive receipt.")?;
    if let Err(err) = fs::remove_file(folder.join(PENDING)) {
        if err.kind() != io::ErrorKind::NotFound {
            return Err("Retry the backup to finish saving the Drive filenames.".into());
        }
    }
    let _ = fs::remove_file(folder.join("drive-folder.json"));
    if originals == Originals::RemoveAfterVerification {
        for path in paths {
            fs::remove_file(path)
                .map_err(|_| "Drive verified. Retry to remove remaining local audio.")?;
        }
    }
    Ok(())
}
pub struct Sources {
    pub folder: PathBuf,
    _work: Option<tempfile::TempDir>,
}
pub fn sources(folder: &Path, channel: &str) -> Result<Sources, String> {
    let needed = |i: usize| {
        channel == "both" || (i == 0 && channel == "me") || (i == 1 && channel == "remote")
    };
    if !folder.join(RECEIPT).exists() || has_local_audio(folder) {
        return Ok(Sources {
            folder: folder.to_owned(),
            _work: None,
        });
    }
    let mut r = read(folder)?;
    let rows = verified(&mut r)?;
    let tmp = scratch(folder)?;
    for (_, (name, t)) in TRACKS
        .iter()
        .zip(&r.tracks)
        .enumerate()
        .filter(|(i, _)| needed(*i))
    {
        let mp3 = tmp.path().join(format!("{name}.mp3"));
        fetch(&r, &rows, &t.file_id, &t.mp3, &mp3)?;
        let wav = tmp.path().join(format!("{name}.wav"));
        decode(&mp3, &wav, t.frames, t.rate)?;
    }
    Ok(Sources {
        folder: tmp.path().to_owned(),
        _work: Some(tmp),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn moved_archive_is_pinned_to_its_private_folder_id() {
        let input = json!({"folder_id":"folder_987654321","parent_id":"parent_123456789","display_path":"My Drive/vault/resources/call-recordings"});
        let loc = parse_location(&serde_json::to_vec(&input).unwrap()).unwrap();
        assert_eq!(
            loc.display_path.rsplit('/').next().unwrap(),
            "call-recordings"
        );
        let row = json!({"ID":loc.folder_id,"Name":"call-recordings","IsDir":true,"Metadata":{"owner":"test@example.com","permissions":"[{\"role\":\"owner\",\"type\":\"user\"}]" }});
        let list = json!([row]);
        assert_eq!(
            checked_folder(&list, "call-recordings", Some(&loc.folder_id)).unwrap(),
            "test@example.com"
        );
        assert!(checked_folder(&list, "call-recordings", Some("different_id")).is_err());
        assert!(checked_folder(&list, "PartyLine", Some(&loc.folder_id)).is_err());
        assert!(
            checked_folder(&json!([row, row]), "call-recordings", Some(&loc.folder_id)).is_err()
        );
        for (field, bad) in [
            ("folder_id", "../x"),
            ("parent_id", ""),
            ("display_path", "My Drive/../x"),
        ] {
            let mut v = input.clone();
            v[field] = json!(bad);
            assert!(parse_location(&serde_json::to_vec(&v).unwrap()).is_err());
        }
    }
    fn interrupted() -> (tempfile::TempDir, PathBuf, Receipt, super::super::model::Meeting) {
        let (tmp, folder, mut r) = test_dir();
        let mut m = super::super::model::Meeting::new("Workshop".into(), vec![]);
        m.id = r.meeting_id.clone();
        m.status = "interrupted".into();
        for (i, name) in TRACKS.iter().enumerate() {
            let wav = folder.join(format!("{name}.wav"));
            let mut writer = hound::WavWriter::create(&wav, hound::WavSpec {
                channels: 1, sample_rate: 48000, bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            }).unwrap();
            for _ in 0..4800 {
                writer.write_sample(123i16).unwrap();
            }
            writer.finalize().unwrap();
            r.tracks[i].source = digest(&wav).unwrap();
            r.tracks[i].frames = 4800;
        }
        r.combined.as_mut().unwrap().frames = 4800;
        (tmp, folder, r, m)
    }

    #[test]
    fn interrupted_audio_is_discovered_without_a_transfer_and_stays_available_offline() {
        let (_tmp, dir, r, m) = interrupted();
        let json = serde_json::to_vec(&m).unwrap();
        fs::write(dir.join("meeting.json"), &json).unwrap();
        assert!(should_queue(&m, &dir, Trigger::Stopped));
        assert!(should_queue(&m, &dir, Trigger::Startup));
        let mode = upload_policy(&m, &r.meeting_id).unwrap();
        assert_eq!(mode, Originals::Keep);
        super::super::atomic_json(&dir.join(PENDING), &r).unwrap();
        assert!(should_queue(&m, &dir, Trigger::Retry));
        save_verified(&dir, &r, mode).unwrap();
        assert!(!dir.join(PENDING).exists());
        assert_eq!(receipt_status(&dir), Some((r.folder_name.clone(), true)));
        assert!(!should_queue(&m, &dir, Trigger::Startup));
        assert!(!should_queue(&m, &dir, Trigger::Stopped));
        assert!(should_queue(&m, &dir, Trigger::Retry));
        save_verified(&dir, &r, mode).unwrap();
        assert_eq!(fs::read(dir.join("meeting.json")).unwrap(), json);
        assert!(has_local_audio(&dir));
        for (i, name) in TRACKS.iter().enumerate() {
            assert_eq!(digest(&dir.join(format!("{name}.wav"))).unwrap(), r.tracks[i].source);
        }
        for channel in ["both", "me", "remote"] {
            assert_eq!(sources(&dir, channel).unwrap().folder, dir);
        }
        assert!(!preview_mix(&dir, &dir.join("preview.mp3")).unwrap());
    }

    #[test]
    fn active_trashed_recovering_and_wrong_meetings_cannot_upload_or_retry() {
        let (_tmp, dir, r, mut m) = interrupted();
        let reject = |m: &super::super::model::Meeting| {
            assert!(upload_policy(m, &r.meeting_id).is_err());
            for trigger in [Trigger::Stopped, Trigger::Startup, Trigger::Retry] {
                assert!(!should_queue(m, &dir, trigger));
            }
        };
        for status in ["connecting", "recording", "paused", "finishing", "processing"] {
            m.status = status.into();
            reject(&m);
        }
        m.status = "interrupted".into();
        m.capture.recording = true;
        reject(&m);
        m.capture.recording = false;
        m.deleted_at = Some("today".into());
        reject(&m);
        m.deleted_at = None;
        m.recovery.status = "running".into();
        reject(&m);
        m.recovery.status = "idle".into();
        m.id = uuid::Uuid::new_v4().to_string();
        reject(&m);
    }

    #[test]
    fn completed_recordings_stay_opt_in_and_transcript_gaps_keep_the_originals() {
        let (_tmp, dir, r, mut m) = interrupted();
        m.status = "complete".into();
        assert_eq!(upload_policy(&m, &m.id).unwrap(), Originals::RemoveAfterVerification);
        assert!(should_queue(&m, &dir, Trigger::Stopped));
        assert!(!should_queue(&m, &dir, Trigger::Startup));
        m.recovery_needed = true;
        assert!(should_queue(&m, &dir, Trigger::Stopped));
        assert_eq!(upload_policy(&m, &m.id).unwrap(), Originals::Keep);
        let mut bad = r.clone();
        bad.combined = None;
        assert!(save_verified(&dir, &bad, Originals::Keep).is_err());
        assert!(!dir.join(RECEIPT).exists() && has_local_audio(&dir));
        save_verified(&dir, &r, Originals::Keep).unwrap();
        assert!(has_local_audio(&dir));
    }

    #[test]
    fn missing_tracks_never_create_a_verified_backup() {
        let (_tmp, dir, _, m) = interrupted();
        fs::remove_file(dir.join("microphone.wav")).unwrap();
        assert!(should_queue(&m, &dir, Trigger::Startup));
        assert!(prepare(&dir, "test@example.com", "Title", |_| panic!())
            .unwrap_err().contains("Both audio tracks"));
        assert!(!dir.join(RECEIPT).exists() && dir.join("mac-audio.wav").exists());
        fs::remove_file(dir.join("mac-audio.wav")).unwrap();
        assert!(!should_queue(&m, &dir, Trigger::Startup));
    }


    fn test_dir() -> (tempfile::TempDir, PathBuf, Receipt) {
        let tmp = tempfile::tempdir().unwrap();
        let meeting_id = uuid::Uuid::new_v4().to_string();
        let folder = tmp.path().join(&meeting_id);
        fs::create_dir(&folder).unwrap();
        let tracks = TRACKS.map(|name| {
            let p = folder.join(format!("{name}.wav"));
            fs::write(&p, name).unwrap();
            let d = digest(&p).unwrap();
            Track {
                source: d.clone(),
                frames: 1,
                rate: 48000,
                mp3: d,
                file_id: name.into(),
            }
        });
        (
            tmp,
            folder,
            Receipt {
                meeting_id,
                account: "test@example.com".into(),
                combined: Some(Combined {
                    file_id: "mix".into(),
                    mp3: tracks[0].mp3.clone(),
                    frames: 1,
                    rate: 48000,
                }),
                folder_id: "folder".into(),
                folder_name: "title".into(),
                tracks,
            },
        )
    }
    fn online(r: &Receipt) -> Value {
        Value::Array(r.tracks.iter().map(|t|json!({"ID":t.file_id,"Name":format!("{}.mp3",t.file_id),"IsDir":false,"Hashes":{"sha256":t.mp3.sha256},"Size":t.mp3.bytes,"Metadata":{"owner":r.account,"permissions":"[{\"type\":\"user\",\"role\":\"owner\"}]"}})).collect())
    }
    fn online_mix(r: &Receipt) -> Value {
        let mut rows = online(r);
        let mix = r.combined.as_ref().unwrap();
        let mut row = rows[0].clone();
        row["ID"] = json!(mix.file_id);
        row["Name"] = json!(MIX);
        row["Size"] = json!(mix.mp3.bytes);
        row["Hashes"]["sha256"] = json!(mix.mp3.sha256);
        rows.as_array_mut().unwrap().push(row);
        rows
    }
    #[test]
    fn dated_audio_renames_are_resumable_and_keep_ids() {
        let (_temp, folder, mut r) = test_dir();
        r.folder_name = "2026-12-14 — Design ∕ review".into();
        let mut rows = online_mix(&r);
        let plan = moves(&rows, &r).unwrap();
        assert_eq!(plan.len(), 3);
        assert_eq!(
            plan[0],
            (
                "Combined.mp3".into(),
                "2026-12-14 — Design ∕ review — Combined.mp3".into()
            )
        );
        assert_eq!(plan[1].1, "2026-12-14 — Design ∕ review — Microphone.mp3");
        assert_eq!(plan[2].1, "2026-12-14 — Design ∕ review — Mac audio.mp3");
        super::super::atomic_json(&folder.join(PENDING), &r).unwrap();
        for (i, (old, new)) in plan.into_iter().enumerate() {
            let item = rows
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|item| item["Name"] == old)
                .unwrap();
            item["Name"] = json!(new);
            let mut resumed = read_at(&folder, PENDING).unwrap();
            match_remote(&rows, &mut resumed).unwrap();
            check_mix(&rows, &resumed, resumed.combined.as_ref().unwrap()).unwrap();
            assert_eq!(resumed, r);
            assert_eq!(moves(&rows, &resumed).unwrap().len(), 2 - i);
            assert!(folder.join("microphone.wav").exists());
        }
        r.folder_name = "New title".into();
        assert_eq!(moves(&rows, &r).unwrap().len(), 3);
        assert_eq!(
            audio_row(&rows, &r.tracks[0].file_id, "").unwrap()["Name"],
            "2026-12-14 — Design ∕ review — Microphone.mp3"
        );
    }
    #[test]
    fn reject_ambiguous_replaced_or_unsafe_audio() {
        let (_temp, _folder, mut r) = test_dir();
        r.folder_name = "Review".into();
        let mut rows = online_mix(&r);
        let mut t = rows[0].clone();
        t["ID"] = json!("unrelated");
        t["Name"] = json!("Review — Mac audio.mp3");
        rows.as_array_mut().unwrap().push(t);
        assert!(moves(&rows, &r).is_err());
        rows[3]["Name"] = rows[0]["Name"].clone();
        assert!(match_remote(&rows, &mut r).is_err());
        rows[0]["Name"] = json!("../other.mp3");
        assert!(match_remote(&rows, &mut r).is_err());
        rows[0]["Name"] = json!("Review — Microphone.mp3");
        rows[0]["ID"] = json!("other");
        assert!(match_remote(&rows, &mut r).is_err());
        rows[2]["Name"] = json!("Review — Combined.mp3");
        rows[2]["ID"] = json!("replacement");
        assert!(check_mix(&rows, &r, r.combined.as_ref().unwrap()).is_err());
    }
    #[test]
    fn staging_only_binds_original_names_and_releases_after_verification() {
        let (_tmp, folder, mut r) = test_dir();
        let mut rows = online_mix(&r);
        for t in &mut r.tracks {
            t.file_id.clear()
        }
        r.combined.as_mut().unwrap().file_id.clear();
        match_remote(&rows, &mut r).unwrap();
        let id = check_mix(&rows, &r, r.combined.as_ref().unwrap()).unwrap();
        r.combined.as_mut().unwrap().file_id = id;
        super::super::atomic_json(&folder.join(PENDING), &r).unwrap();
        rows[0]["Name"] = json!("Arbitrary.mp3");
        assert!(audio_row(&rows, "", "microphone.mp3").is_err());
        save_verified(&folder, &r, Originals::RemoveAfterVerification).unwrap();
        assert!(!folder.join(PENDING).exists());
        assert_eq!(read(&folder).unwrap(), r);
        let base = meeting_name(&"字".repeat(250), "2026-12-14T14:00:00Z");
        r.folder_name = format!("{base} (12345678)");
        assert!(r
            .filenames()
            .iter()
            .all(|s| s.len() <= 255 && s.ends_with(".mp3")));
    }

    #[test]
    fn both_remote_files_must_match_and_be_private() {
        let (_tmp, folder, r) = test_dir();
        match_remote(&online(&r), &mut r.clone()).unwrap();
        for p in [
            "/1/ID",
            "/1/Hashes/sha256",
            "/0/Size",
            "/0/Metadata/owner",
            "/1/Metadata/permissions",
            "/0/Name",
        ] {
            let mut v = online(&r);
            *v.pointer_mut(p).unwrap() = json!("wrong");
            assert!(match_remote(&v, &mut r.clone()).is_err());
        }
        let mut v = online(&r);
        v.as_array_mut().unwrap().pop();
        assert!(match_remote(&v, &mut r.clone()).is_err());
        let mut v = online(&r);
        let dup = v[0].clone();
        v.as_array_mut().unwrap().push(dup);
        assert!(match_remote(&v, &mut r.clone()).is_err());
        assert!(folder.join("microphone.wav").exists() && folder.join("mac-audio.wav").exists());
    }
    #[test]
    fn no_partial_cleanup_on_modified_source_or_bad_receipt() {
        let (_tmp, dir, r) = test_dir();
        fs::write(dir.join("mac-audio.wav"), "modified").unwrap();
        assert!(save_verified(&dir, &r, Originals::RemoveAfterVerification).is_err());
        assert!(dir.join("microphone.wav").exists() && !dir.join(RECEIPT).exists());
        fs::write(dir.join("mac-audio.wav"), "mac-audio").unwrap();
        fs::write(dir.join(RECEIPT), "corrupt").unwrap();
        assert!(save_verified(&dir, &r, Originals::RemoveAfterVerification).is_err());
        assert!(dir.join("microphone.wav").exists() && dir.join("mac-audio.wav").exists());
    }
    #[test]
    fn release_is_idempotent_and_preserves_exports_and_metadata() {
        let (_tmp, dir, r) = test_dir();
        fs::write(dir.join("meeting.json"), "saved").unwrap();
        fs::create_dir(dir.join("exports")).unwrap();
        fs::write(dir.join("exports/manual.wav"), "mine").unwrap();
        save_verified(&dir, &r, Originals::RemoveAfterVerification).unwrap();
        assert_eq!(read(&dir).unwrap(), r);
        fs::write(dir.join("microphone.wav"), "microphone").unwrap();
        save_verified(&dir, &r, Originals::RemoveAfterVerification).unwrap();
        assert!(!dir.join("microphone.wav").exists() && !dir.join("mac-audio.wav").exists());
        assert!(dir.join("exports/manual.wav").is_file() && dir.join("meeting.json").is_file());
    }
    #[test]
    fn encode_and_decode_preserve_timing() {
        if !Path::new(FFMPEG).exists() {
            return;
        }
        // 96768 is a whole number of MP3 frames. FFmpeg 9.0 and older decode extra samples for 1 to 46 past it.
        for frames in [96011, 96768, 96769, 96777, 96814, 96815] {
            let tmp = tempfile::tempdir().unwrap();
            let wav = tmp.path().join("voice.wav");
            let mp3 = tmp.path().join("voice.mp3");
            let mut writer = hound::WavWriter::create(
                &wav,
                hound::WavSpec {
                    channels: 1,
                    sample_rate: 48000,
                    bits_per_sample: 16,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .unwrap();
            for i in 0..frames {
                writer.write_sample(((i % 120) * 120) as i16).unwrap();
            }
            writer.finalize().unwrap();
            let t = encode(&wav, &mp3).unwrap();
            assert_eq!(t.frames, frames);
            assert!(t.mp3.bytes * 10 < t.source.bytes);
            assert!(validate_mp3(&mp3, frames + 47, 48000).is_err());
            assert!(validate_mp3(&mp3, frames - 1152, 48000).is_err());
            let out = tmp.path().join("decoded.wav");
            decode(&mp3, &out, t.frames, t.rate).unwrap();
            assert_eq!(info(&out).unwrap(), (frames, 48000));
        }
    }

    #[test]
    fn names_use_date_and_title_and_avoid_collisions() {
        let date = "2026-12-12T12:00:00-05:00";
        let base = meeting_name("Plan / review\nA", date);
        assert!(base.ends_with(" — Plan ∕ review A") && !base.contains('/'));
        assert!(path_for("../bad").is_err());
        let rows = json!([{"Name":base,"ID":"first"}]);
        assert_eq!(
            available_name(&base, "12345678", &rows, "first").unwrap(),
            base
        );
        assert_eq!(
            available_name(&base, "12345678", &rows, "other").unwrap(),
            format!("{base} (12345678)")
        );
        assert!(meeting_name(&"田".repeat(300), date).len() < 240);
    }
    #[test]
    fn renamed_folder_uses_id_and_rejects_replacement() {
        let row = json!({"ID":"pin","Name":"New title","IsDir":true,"Metadata":{"owner":"test@example.com","permissions":"[{\"type\":\"user\",\"role\":\"owner\"}]" }});
        assert_eq!(
            folder_entry(&json!([row]), "Old title", "pin", "test@example.com")
                .unwrap()
                .1,
            "New title"
        );
        assert!(folder_entry(&json!([row]), "New title", "different", "test@example.com").is_err());
    }
    #[test]
    fn combined_requires_its_own_verified_file_and_source_audio_is_preserved_on_error() {
        let (_tmp, folder, mut r) = test_dir();
        let mut rows = online(&r);
        let mut mixed = rows[0].clone();
        mixed["Name"] = json!(MIX);
        mixed["ID"] = json!("mix");
        rows.as_array_mut().unwrap().push(mixed);
        let mix = r.combined.as_ref().unwrap();
        assert_eq!(check_mix(&rows, &r, mix).unwrap(), "mix");
        for attr in ["/2/Hashes/sha256", "/2/ID", "/2/Metadata/owner", "/2/Size"] {
            let mut wrong = rows.clone();
            *wrong.pointer_mut(attr).unwrap() = json!("bad");
            assert!(check_mix(&wrong, &r, mix).is_err());
            match_remote(&wrong, &mut r.clone()).unwrap();
        }
        r.combined = None;
        assert!(save_verified(&folder, &r, Originals::RemoveAfterVerification).is_err());
        assert!(folder.join("microphone.wav").is_file() && folder.join("mac-audio.wav").is_file());
        let mut legacy = serde_json::to_value(r).unwrap();
        for k in ["combined", "folder_id", "folder_name"] {
            legacy.as_object_mut().unwrap().remove(k);
        }
        let old: Receipt = serde_json::from_value(legacy).unwrap();
        assert!(!old.has_mix() && old.folder_id.is_empty());
    }
    #[test]
    fn mix_preserves_both_speakers_and_the_longer_tail() {
        if !Path::new(FFMPEG).exists() {
            return;
        }
        let (_tmp, folder, mut r) = test_dir();
        let paths = TRACKS.map(|n| folder.join(format!("{n}.wav")));
        for (i, file) in paths.iter().enumerate() {
            let frames = if i == 0 { 48000 } else { 96000 };
            let mut wav = hound::WavWriter::create(
                file,
                hound::WavSpec {
                    channels: 1,
                    sample_rate: 48000,
                    bits_per_sample: 16,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .unwrap();
            for frame in 0..frames {
                let freq = if i == 0 { 440.0 } else { 880.0 };
                let sample = if frame / 48000 == i {
                    (12000.0 * (frame as f64 * freq * std::f64::consts::TAU / 48000.0).sin()) as i16
                } else {
                    0
                };
                wav.write_sample(sample).unwrap();
            }
            wav.finalize().unwrap();
            r.tracks[i].frames = frames as u32;
        }
        let mp3 = folder.join(MIX);
        let result = mix([&paths[0], &paths[1]], &mp3, &r.tracks).unwrap();
        assert_eq!(result.frames, 96000);
        let out = ffmpeg(&mp3).args(["-f", "s16le", "-"]).output().unwrap();
        assert!(out.status.success());
        let samples = out
            .stdout
            .chunks_exact(2)
            .map(|v| i16::from_le_bytes([v[0], v[1]]) as f64)
            .collect::<Vec<_>>();
        for (i, hz) in [440.0, 880.0].iter().enumerate() {
            let correlation = samples[i * 48000..(i + 1) * 48000]
                .iter()
                .enumerate()
                .map(|(j, x)| x * (j as f64 * hz * std::f64::consts::TAU / 48000.0).sin())
                .sum::<f64>()
                / 48000.0;
            assert!(correlation > 3500.0);
        }
    }
}
