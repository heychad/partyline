use partyline_recording_check::{echo::clean_file, Frame, Live, Track, RATE, FRAME, recover_wav};
#[test]
fn three_hours_survive_transcription_blackout_and_scheduling_stalls() {
    let dir=tempfile::tempdir().unwrap();
    let paths=[dir.path().join("mic.wav"),dir.path().join("mac.wav")];
    let mut tracks=[Track::create(&paths[0]).unwrap(),Track::create(&paths[1]).unwrap()];
    let data:Vec<f32>=(0..FRAME).map(|n|if n%2==0{0.25}else{-0.25}).collect();
    let mut sent=[0u64;2];
    // Three hours of real 48 kHz PCM is written at accelerated speed. The first
    // channel's network is unavailable throughout; the other reconnects at 2 h.
    // Bursts stand for delayed scheduling, with no timer needed to drain them.
    for frame in 0..108_000 {
        for i in 0..2 {tracks[i].push(&data,|f| {
            assert_eq!(f.start,frame as f64/10.0);sent[i]+=1;i==1 && frame>=72_000
        }).unwrap();}
        if frame%600==0 {for t in &mut tracks{t.checkpoint().unwrap();}}
    }
    assert_eq!(tracks[0].skipped_samples,10800*RATE as u64);
    assert_eq!(tracks[1].skipped_samples,7200*RATE as u64);
    for t in tracks {assert_eq!(t.samples,10800*RATE as u64);t.finish(|_|false).unwrap();}
    assert_eq!(sent,[108_000,108_000]);
    for path in paths {
        let mut r=hound::WavReader::open(path).unwrap();assert_eq!(r.duration() as u64,10800*RATE as u64);
        r.seek(r.duration()-FRAME as u32).unwrap();assert!(r.samples::<i16>().all(|s|s.unwrap().abs()==8192));
    }
}
#[test]
fn checkpoints_tail_silence_and_crash_header_recovery() {
    let dir=tempfile::tempdir().unwrap();let path=dir.path().join("mic.wav");
    let mut t=Track::create(&path).unwrap();t.push(&[1.0,-1.0,f32::NAN],|_|false).unwrap();t.checkpoint().unwrap();
    assert_eq!(hound::WavReader::open(&path).unwrap().duration(),3);
    t.silence_until(1.0,|_|false).unwrap();t.finish(|_|false).unwrap();
    {use std::io::{Seek,SeekFrom,Write};let mut f=std::fs::OpenOptions::new().write(true).open(&path).unwrap();f.seek(SeekFrom::Start(40)).unwrap();f.write_all(&6u32.to_le_bytes()).unwrap();}
    assert_eq!(recover_wav(&path).unwrap(),1.0);assert!(path.with_extension("wav.before-recovery").exists());
    let samples:Vec<_>=hound::WavReader::open(&path).unwrap().samples::<i16>().map(Result::unwrap).collect();
    assert_eq!(&samples[..3],&[32767,-32767,0]);assert!(samples[3..].iter().all(|v|*v==0));assert_eq!(recover_wav(&path).unwrap(),1.0);
}
#[test]
fn audio_write_errors_are_not_reported_as_success() {
    let d=tempfile::tempdir().unwrap();assert!(Track::create(d.path()).is_err());
}
/// Returns the PCM sent on each connection, with the time its first frame starts.
fn stream(frames: Vec<Frame>) -> Vec<(f64, Vec<u8>)> {
    let mut connections:Vec<(f64,Vec<u8>)>=vec![];let mut expected=0.0;
    for frame in frames {
        let mut next=Some(frame);
        while let Some(frame)=next.take() {
            if connections.is_empty(){connections.push((frame.start,vec![]));expected=frame.start;}
            let send=match frame.after(expected) {
                Live::Send(frame)=>frame,
                Live::Fill{silence,next:retry}=>{next=Some(retry);silence}
                Live::Restart(frame)=>{connections.push((frame.start,vec![]));frame}
            };
            // AssemblyAI closes the session for frames outside 20 to 1000 ms.
            assert!((1920..=96_000).contains(&send.pcm.len()));
            expected=send.end();connections.last_mut().unwrap().1.extend(send.pcm);
        }
    }
    connections
}
#[test]
fn skipped_live_audio_becomes_silence_on_the_same_connection() {
    let dir=tempfile::tempdir().unwrap();
    // Each frame holds its own index, so a shifted or repeated frame is visible.
    let record=|name:&str,total:usize,skipped:std::ops::Range<usize>| {
        let mut track=Track::create(&dir.path().join(name)).unwrap();let mut frames=vec![];
        for index in 0..total {
            track.push(&[(index+1) as f32/i16::MAX as f32;FRAME],|f|{
                if skipped.contains(&index) {return false;}
                frames.push(f);true
            }).unwrap();
        }
        frames
    };
    let sent=stream(record("short.wav",400,130..327));
    assert_eq!(sent.len(),1);assert_eq!(sent[0].1.len(),400*FRAME*2);
    for (index,frame) in sent[0].1.chunks(FRAME*2).enumerate() {
        let value=if (130..327).contains(&index){0}else{index as i16+1};
        assert!(frame.chunks(2).all(|b|i16::from_le_bytes([b[0],b[1]])==value),"frame {index}");
    }
    // 120 seconds is filled. One more frame starts a new connection at its own time.
    assert_eq!(stream(record("limit.wav",1300,50..1250)).len(),1);
    let sent=stream(record("long.wav",1300,50..1251));
    assert_eq!(sent.len(),2);assert_eq!(sent[1].0,125.1);assert_eq!(sent[1].1.len(),49*FRAME*2);
}
/// Speech-like noise: bursts of changing volume, different for each seed.
fn voice(seed: u64, seconds: usize) -> Vec<f32> {
    let mut state=seed;let mut low=0.0f32;let mut level=0.0f32;
    (0..seconds*RATE as usize).map(|n|{
        state^=state<<13;state^=state>>7;state^=state<<17;
        if n%9_600==0 {level=(state%100) as f32/250.0;}
        low+=0.2*((state%2_000) as f32/1_000.0-1.0-low);low*level
    }).collect()
}
fn write(path: &std::path::Path, audio: &[f32]) {
    let mut track=Track::create(path).unwrap();track.push(audio,|_|true).unwrap();track.finish(|_|true).unwrap();
}
fn power(path: &std::path::Path, seconds: std::ops::Range<u32>) -> f64 {
    let mut wav=hound::WavReader::open(path).unwrap();wav.seek(seconds.start*RATE).unwrap();
    let count=(seconds.end-seconds.start)*RATE;
    10.0*(wav.samples::<i16>().take(count as usize).map(|s|(s.unwrap() as f64).powi(2)).sum::<f64>()/count as f64+1.0).log10()
}
#[test]
fn speaker_echo_is_removed_and_the_user_is_kept() {
    let dir=tempfile::tempdir().unwrap();let path=|name:&str|dir.path().join(name);
    // The other person talks throughout. The user talks only from 20 to 30 seconds.
    let mac=voice(11,30);let mut user=voice(29,30);user[..20*RATE as usize].fill(0.0);
    write(&path("mac.wav"),&mac);
    // The microphone can run behind or ahead of the Mac audio.
    for shift in [-9_600i64,1_000,21_600] {
        let microphone:Vec<f32>=(0..mac.len() as i64).map(|n|{
            let heard=|delay:i64|mac.get((n-shift-delay) as usize).copied().unwrap_or(0.0);
            user[n as usize]+0.3*heard(0)+0.1*heard(700)
        }).collect();
        write(&path("mic.wav"),&microphone);
        clean_file(&path("mic.wav"),&path("mac.wav"),&path("clean.wav")).unwrap();
        let removed=power(&path("mic.wav"),10..20)-power(&path("clean.wav"),10..20);
        let lost=power(&path("mic.wav"),20..30)-power(&path("clean.wav"),20..30);
        assert!(removed>20.0,"shift {shift}: removed {removed:.1} dB");
        assert!(lost<6.0,"shift {shift}: lost {lost:.1} dB of the user");
        assert_eq!(hound::WavReader::open(path("clean.wav")).unwrap().duration() as usize,mac.len());
    }
    // With headphones there is no echo, so the user must come through.
    write(&path("mic.wav"),&user);
    clean_file(&path("mic.wav"),&path("mac.wav"),&path("clean.wav")).unwrap();
    let lost=power(&path("mic.wav"),20..30)-power(&path("clean.wav"),20..30);
    assert!(lost<3.0,"headphones: lost {lost:.1} dB of the user");
}
