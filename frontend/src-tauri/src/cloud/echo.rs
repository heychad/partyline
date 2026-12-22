//! Removes Mac audio that the microphone picked up from the speakers. Only the
//! copy sent for transcription is cleaned; the saved recording is untouched.
use super::{Frame, RATE};
use sonora::{
    config::{EchoCanceller, EchoCanceller3Config},
    AudioProcessing, Config, StreamConfig,
};
use std::{collections::VecDeque, path::Path};

/// The canceller works on 10 ms at a time.
const BLOCK: usize = RATE as usize / 100;
/// The two recordings can be up to 250 ms out of step, and an echo can only be
/// removed when its source is heard first. Reading Mac audio ahead ensures that.
const LEAD: u64 = RATE as u64 / 4;

pub struct Echo {
    processor: AudioProcessing,
    /// Mac audio by its first sample. Gaps between frames are silence.
    reference: VecDeque<(u64, Vec<i16>)>,
    ended: bool,
}
impl Echo {
    pub fn new() -> Self {
        // Find an echo up to about a second away: the lead, plus the delay of the
        // speakers. The default covers half a second.
        let mut tuning = EchoCanceller3Config::default();
        tuning.delay.num_filters = 10;
        // The defaults silence most of the user's words when both people talk.
        // Transcription tolerates more leftover echo than a listener would.
        let suppressor = &mut tuning.suppressor;
        for tuning in [&mut suppressor.normal_tuning, &mut suppressor.nearend_tuning] {
            (tuning.mask_lf.enr_transparent, tuning.mask_lf.enr_suppress) = (5.0, 7.5);
            (tuning.mask_hf.enr_transparent, tuning.mask_hf.enr_suppress) = (3.0, 4.5);
        }
        Self {
            processor: AudioProcessing::builder()
                .config(Config {
                    echo_canceller: Some(EchoCanceller::default()),
                    ..Default::default()
                })
                .echo_canceller3_config(tuning)
                .capture_config(StreamConfig::new(RATE, 1))
                .render_config(StreamConfig::new(RATE, 1))
                .build(),
            reference: VecDeque::new(),
            ended: false,
        }
    }
    /// Add Mac audio, or `None` when no more will arrive.
    pub fn hear(&mut self, frame: Option<Frame>) {
        match frame {
            Some(frame) => self.reference.push_back((position(frame.start), samples(&frame.pcm))),
            None => self.ended = true,
        }
    }
    /// Whether enough Mac audio has arrived to clean this microphone frame.
    pub fn ready(&self, frame: &Frame) -> bool {
        self.ended
            || self.reference.back().is_some_and(|(start, audio)| {
                start + audio.len() as u64 >= position(frame.end()) + LEAD
            })
    }
    pub fn clean(&mut self, mut frame: Frame) -> Frame {
        let mut at = position(frame.start);
        for bytes in frame.pcm.chunks_mut(BLOCK * 2) {
            let mut microphone = samples(bytes);
            let count = microphone.len();
            microphone.resize(BLOCK, 0);
            let mac = self.mac_audio(at + LEAD);
            let mut cleaned = [0; BLOCK];
            // On an error the original microphone audio is sent.
            if self.processor.process_render_i16(&mac, &mut [0; BLOCK]).is_ok()
                && self.processor.process_capture_i16(&microphone, &mut cleaned).is_ok()
            {
                for (pair, sample) in bytes.chunks_exact_mut(2).zip(cleaned) {
                    pair.copy_from_slice(&sample.to_le_bytes());
                }
            }
            at += count as u64;
        }
        frame
    }
    fn mac_audio(&mut self, from: u64) -> [i16; BLOCK] {
        while self.reference.front().is_some_and(|(start, audio)| start + audio.len() as u64 <= from) {
            self.reference.pop_front();
        }
        let mut block = [0; BLOCK];
        for (start, audio) in &self.reference {
            if *start >= from + BLOCK as u64 {
                break;
            }
            let skip = from.saturating_sub(*start) as usize;
            let into = start.saturating_sub(from) as usize;
            for (to, sample) in block[into..].iter_mut().zip(&audio[skip..]) {
                *to = *sample;
            }
        }
        block
    }
}
fn position(seconds: f64) -> u64 {
    (seconds * RATE as f64).round() as u64
}
fn samples(pcm: &[u8]) -> Vec<i16> {
    pcm.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
}

/// Clean a saved microphone recording into a new file of the same length.
pub fn clean_file(microphone: &Path, mac_audio: &Path, output: &Path) -> Result<(), String> {
    const ERROR: &str = "Could not remove speaker echo from the saved audio.";
    let mut microphone = hound::WavReader::open(microphone).map_err(|_| ERROR)?;
    let mut mac_audio = hound::WavReader::open(mac_audio).map_err(|_| ERROR)?;
    let spec = microphone.spec();
    if spec != mac_audio.spec() || spec.sample_rate != RATE || spec.channels != 1 || spec.bits_per_sample != 16 {
        return Err(ERROR.into());
    }
    let mut writer = hound::WavWriter::create(output, spec).map_err(|_| ERROR)?;
    let mut echo = Echo::new();
    let (mut mic_at, mut mac_at) = (0, 0);
    while let Some(frame) = read(&mut microphone, &mut mic_at)? {
        while !echo.ready(&frame) {
            echo.hear(read(&mut mac_audio, &mut mac_at)?);
        }
        for sample in samples(&echo.clean(frame).pcm) {
            writer.write_sample(sample).map_err(|_| ERROR)?;
        }
    }
    writer.finalize().map_err(|_| ERROR.into())
}
fn read(reader: &mut hound::WavReader<impl std::io::Read>, at: &mut u64) -> Result<Option<Frame>, String> {
    let start = *at as f64 / RATE as f64;
    let mut pcm = Vec::with_capacity(super::FRAME * 2);
    for sample in reader.samples::<i16>().take(super::FRAME) {
        pcm.extend(sample.map_err(|_| "Could not read the saved audio.")?.to_le_bytes());
        *at += 1;
    }
    Ok((!pcm.is_empty()).then_some(Frame { pcm, start }))
}
