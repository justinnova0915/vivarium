use rodio::{Decoder, OutputStreamBuilder, Sink, Source};
use rustfft::{num_complex::Complex, Fft, FftPlanner};
use serde::Serialize;
use std::f32::consts::PI;
use std::fs::File;
use std::io::BufReader;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const FFT_SIZE: usize = 2048;
const BINS: usize = FFT_SIZE / 2;
const LR_WIN: usize = 512;
const SMOOTHING: f32 = 0.7;
const MIN_DB: f32 = -100.0;
const MAX_DB: f32 = -30.0;

enum Cmd {
    Load(String),
    Play,
    Pause,
    Seek(f64),
    Stop,
}

#[derive(Clone, Serialize)]
pub struct AudioState {
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub ended: bool,
}

#[derive(Clone, Serialize)]
pub struct AudioAnalysis {
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub ended: bool,
    pub level_l: f32,
    pub level_r: f32,
    pub wave_l: Vec<f32>,
    pub wave_r: Vec<f32>,
    pub scope: Vec<f32>,
    pub spectrum: Vec<f32>,
}

impl Default for AudioAnalysis {
    fn default() -> Self {
        Self {
            playing: false,
            position: 0.0,
            duration: 0.0,
            ended: false,
            level_l: 0.0,
            level_r: 0.0,
            wave_l: vec![0.0; LR_WIN],
            wave_r: vec![0.0; LR_WIN],
            scope: vec![0.0; 240],
            spectrum: vec![0.0; 16],
        }
    }
}

struct SharedTap {
    ring_l: [f32; FFT_SIZE],
    ring_r: [f32; FFT_SIZE],
    idx: usize,
    level_l: f32,
    level_r: f32,
    prev_mag: [f32; BINS],
}

impl Default for SharedTap {
    fn default() -> Self {
        Self {
            ring_l: [0.0; FFT_SIZE],
            ring_r: [0.0; FFT_SIZE],
            idx: 0,
            level_l: 0.0,
            level_r: 0.0,
            prev_mag: [0.0; BINS],
        }
    }
}

struct MeterSource<S> {
    inner: S,
    channels: u16,
    ch_idx: u16,
    cur_l: f32,
    cur_r: f32,
    sum_l: f32,
    sum_r: f32,
    count: u32,
    tap: Arc<Mutex<SharedTap>>,
}

impl<S: Source<Item = f32>> MeterSource<S> {
    fn new(inner: S, tap: Arc<Mutex<SharedTap>>) -> Self {
        let channels = inner.channels().max(1);
        Self {
            inner,
            channels,
            ch_idx: 0,
            cur_l: 0.0,
            cur_r: 0.0,
            sum_l: 0.0,
            sum_r: 0.0,
            count: 0,
            tap,
        }
    }
}

impl<S: Source<Item = f32>> Iterator for MeterSource<S> {
    type Item = f32;

    fn next(&mut self) -> Option<Self::Item> {
        let sample = self.inner.next()?;
        if self.channels == 1 {
            self.cur_l = sample;
            self.cur_r = sample;
            self.sum_l += sample * sample;
            self.sum_r += sample * sample;
            self.count += 1;
        } else if self.ch_idx == 0 {
            self.cur_l = sample;
            self.sum_l += sample * sample;
        } else if self.ch_idx == 1 {
            self.cur_r = sample;
            self.sum_r += sample * sample;
            self.count += 1;
        }

        let is_frame_end = self.ch_idx + 1 == self.channels;
        self.ch_idx = (self.ch_idx + 1) % self.channels;

        if is_frame_end {
            if let Ok(mut t) = self.tap.lock() {
                let i = t.idx;
                t.ring_l[i] = self.cur_l;
                t.ring_r[i] = self.cur_r;
                t.idx = (i + 1) % FFT_SIZE;

                if self.count >= 512 {
                    t.level_l = (self.sum_l / self.count as f32).sqrt().min(1.0);
                    t.level_r = (self.sum_r / self.count as f32).sqrt().min(1.0);
                    self.sum_l = 0.0;
                    self.sum_r = 0.0;
                    self.count = 0;
                }
            }
        }

        Some(sample)
    }
}

impl<S: Source<Item = f32>> Source for MeterSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }
    fn channels(&self) -> u16 {
        self.inner.channels()
    }
    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        self.inner.try_seek(pos)
    }
}

fn open_decoder(path: &str) -> Option<Decoder<BufReader<File>>> {
    let file = File::open(path).ok()?;
    let len = file.metadata().ok().map(|m| m.len());
    let mut builder = Decoder::builder()
        .with_data(BufReader::new(file))
        .with_seekable(true);
    if let Some(len) = len {
        builder = builder.with_byte_len(len);
    }
    builder.build().ok()
}

fn build_blackman_window() -> [f32; FFT_SIZE] {
    let mut w = [0.0_f32; FFT_SIZE];
    let alpha = 0.16_f32;
    let a0 = 0.5 * (1.0 - alpha);
    let a1 = 0.5;
    let a2 = 0.5 * alpha;
    let n_f = FFT_SIZE as f32;
    for (i, slot) in w.iter_mut().enumerate() {
        let x = i as f32 / n_f;
        *slot = a0 - a1 * (2.0 * PI * x).cos() + a2 * (4.0 * PI * x).cos();
    }
    w
}

fn compute_analysis(
    st: &AudioState,
    tap: &Arc<Mutex<SharedTap>>,
    fft: &Arc<dyn Fft<f32>>,
    window: &[f32; FFT_SIZE],
    buf: &mut Vec<Complex<f32>>,
) -> AudioAnalysis {
    let (ring_l, ring_r, idx, level_l, level_r) = {
        let t = tap.lock().unwrap();
        (t.ring_l, t.ring_r, t.idx, t.level_l, t.level_r)
    };

    let mut wave_l = Vec::with_capacity(LR_WIN);
    let mut wave_r = Vec::with_capacity(LR_WIN);
    let lr_start = (idx + FFT_SIZE - LR_WIN) % FFT_SIZE;
    for n in 0..LR_WIN {
        let k = (lr_start + n) % FFT_SIZE;
        wave_l.push(ring_l[k]);
        wave_r.push(ring_r[k]);
    }

    buf.clear();
    let mut mono = [0.0_f32; FFT_SIZE];
    for n in 0..FFT_SIZE {
        let k = (idx + n) % FFT_SIZE;
        let m = 0.5 * (ring_l[k] + ring_r[k]);
        mono[n] = m;
        buf.push(Complex::new(m * window[n], 0.0));
    }

    let mut scope = Vec::with_capacity(240);
    for x in 0..240 {
        let i = (x * FFT_SIZE) / 240;
        scope.push(if st.playing { mono[i] } else { 0.0 });
    }

    let mut spectrum = vec![0.0_f32; 16];
    if st.playing {
        fft.process(buf);
        let inv_n = 1.0_f32 / (FFT_SIZE as f32);
        let mut byte_bins = [0.0_f32; BINS];

        let mut t = tap.lock().unwrap();
        for k in 0..BINS {
            let mag = buf[k].norm() * inv_n;
            let smoothed = SMOOTHING * t.prev_mag[k] + (1.0 - SMOOTHING) * mag;
            t.prev_mag[k] = smoothed;
            let db = if smoothed > 0.0 {
                20.0 * smoothed.log10()
            } else {
                MIN_DB
            };
            byte_bins[k] = ((db - MIN_DB) / (MAX_DB - MIN_DB)).clamp(0.0, 1.0);
        }
        drop(t);

        for b in 0..16 {
            let lo = (2.0_f32 * 350.0_f32.powf(b as f32 / 16.0)).floor() as usize;
            let hi = (2.0_f32 * 350.0_f32.powf((b + 1) as f32 / 16.0))
                .floor()
                .max((lo + 1) as f32) as usize;
            let lo = lo.min(BINS - 1);
            let hi = hi.max(lo + 1).min(BINS);
            let mut sum = 0.0_f32;
            for k in lo..hi {
                sum += byte_bins[k];
            }
            spectrum[b] = sum / (hi - lo) as f32;
        }
    }

    AudioAnalysis {
        playing: st.playing,
        position: st.position,
        duration: st.duration,
        ended: st.ended,
        level_l: if st.playing { level_l } else { 0.0 },
        level_r: if st.playing { level_r } else { 0.0 },
        wave_l,
        wave_r,
        scope,
        spectrum,
    }
}

pub struct AudioPlayer {
    tx: Sender<Cmd>,
    state: Arc<Mutex<AudioState>>,
    latest_analysis: Arc<Mutex<AudioAnalysis>>,
}

impl AudioPlayer {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<Cmd>();
        let state = Arc::new(Mutex::new(AudioState {
            playing: false,
            position: 0.0,
            duration: 0.0,
            ended: false,
        }));
        let latest_analysis = Arc::new(Mutex::new(AudioAnalysis::default()));
        let tap = Arc::new(Mutex::new(SharedTap::default()));

        let state_bg = Arc::clone(&state);
        let analysis_bg = Arc::clone(&latest_analysis);
        let tap_bg = Arc::clone(&tap);

        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);
        let window = build_blackman_window();

        thread::spawn(move || {
            let Ok(stream) = OutputStreamBuilder::open_default_stream() else {
                eprintln!("[audio] Failed to open default output device");
                return;
            };
            let handle = stream.mixer();
            let mut sink: Option<Sink> = None;
            let mut current_path: Option<String> = None;
            let mut seek_offset: f64 = 0.0;
            let mut fft_buf = Vec::with_capacity(FFT_SIZE);

            loop {
                while let Ok(cmd) = rx.try_recv() {
                    match cmd {
                        Cmd::Load(path) => {
                            if let Some(s) = sink.take() {
                                s.stop();
                            }
                            if let Ok(mut t) = tap_bg.lock() {
                                *t = SharedTap::default();
                            }
                            current_path = Some(path.clone());
                            seek_offset = 0.0;
                            if let Some(source) = open_decoder(&path) {
                                let dur = source
                                    .total_duration()
                                    .map(|d| d.as_secs_f64())
                                    .unwrap_or(0.0);
                                let metered = MeterSource::new(
                                    source,
                                    Arc::clone(&tap_bg),
                                );
                                let new_sink = Sink::connect_new(handle);
                                new_sink.append(metered);
                                sink = Some(new_sink);
                                let mut st = state_bg.lock().unwrap();
                                st.playing = true;
                                st.position = 0.0;
                                st.duration = dur;
                                st.ended = false;
                            }
                        }
                        Cmd::Play => {
                            if let Some(s) = &sink {
                                s.play();
                                state_bg.lock().unwrap().playing = true;
                            }
                        }
                        Cmd::Pause => {
                            if let Some(s) = &sink {
                                s.pause();
                                state_bg.lock().unwrap().playing = false;
                                if let Ok(mut t) = tap_bg.lock() {
                                    t.level_l = 0.0;
                                    t.level_r = 0.0;
                                }
                            }
                        }
                        Cmd::Seek(secs) => {
                            let target_secs = secs.max(0.0);
                            let target = Duration::from_secs_f64(target_secs);
                            let was_playing = state_bg.lock().unwrap().playing;

                            let mut seek_ok = false;
                            if target_secs > 0.0 {
                                if let Some(s) = &sink {
                                    if s.try_seek(target).is_ok() {
                                        seek_ok = true;
                                        seek_offset = 0.0;
                                        let mut st = state_bg.lock().unwrap();
                                        st.position = target_secs;
                                        st.ended = false;
                                    }
                                }
                            }

                            if !seek_ok {
                                if let Some(path) = current_path.clone() {
                                    if let Some(s) = sink.take() {
                                        s.stop();
                                    }
                                    if let Ok(mut t) = tap_bg.lock() {
                                        *t = SharedTap::default();
                                    }
                                    if let Some(source) = open_decoder(&path) {
                                        let dur = source
                                            .total_duration()
                                            .map(|d| d.as_secs_f64())
                                            .unwrap_or(0.0);

                                        let mut f32_source = source;
                                        if target_secs > 0.0 {
                                            if let Err(e) = f32_source.try_seek(target) {
                                                eprintln!(
                                                    "[audio] try_seek({target_secs:.2}s) failed on {path}: {e:?} — skipping samples instead"
                                                );
                                                let skip_samples = (target_secs
                                                    * f32_source.sample_rate() as f64
                                                    * f32_source.channels() as f64)
                                                    as u64;
                                                for _ in 0..skip_samples {
                                                    if f32_source.next().is_none() {
                                                        break;
                                                    }
                                                }
                                            }
                                        }

                                        let metered =
                                            MeterSource::new(f32_source, Arc::clone(&tap_bg));
                                        let new_sink = Sink::connect_new(handle);
                                        if !was_playing {
                                            new_sink.pause();
                                        }
                                        new_sink.append(metered);
                                        sink = Some(new_sink);
                                        seek_offset = target_secs;
                                        let mut st = state_bg.lock().unwrap();
                                        st.playing = was_playing;
                                        st.position = target_secs;
                                        st.duration = dur;
                                        st.ended = false;
                                    }
                                }
                            }
                        }
                        Cmd::Stop => {
                            if let Some(s) = sink.take() {
                                s.stop();
                            }
                            current_path = None;
                            seek_offset = 0.0;
                            if let Ok(mut t) = tap_bg.lock() {
                                *t = SharedTap::default();
                            }
                            let mut st = state_bg.lock().unwrap();
                            st.playing = false;
                            st.position = 0.0;
                            st.duration = 0.0;
                            st.ended = false;
                        }
                    }
                }

                let snapshot = {
                    let mut st = state_bg.lock().unwrap();
                    if let Some(s) = &sink {
                        if s.empty() {
                            if st.playing {
                                st.playing = false;
                                st.ended = true;
                            }
                        } else {
                            st.position = seek_offset + s.get_pos().as_secs_f64();
                            st.playing = !s.is_paused();
                        }
                    }
                    st.clone()
                };

                let analysis = compute_analysis(&snapshot, &tap_bg, &fft, &window, &mut fft_buf);
                if let Ok(mut out) = analysis_bg.lock() {
                    *out = analysis;
                }

                thread::sleep(Duration::from_millis(2));
            }
        });

        Self {
            tx,
            state,
            latest_analysis,
        }
    }

    pub fn load(&self, path: String) {
        let _ = self.tx.send(Cmd::Load(path));
    }

    pub fn play(&self) {
        let _ = self.tx.send(Cmd::Play);
    }

    pub fn pause(&self) {
        let _ = self.tx.send(Cmd::Pause);
    }

    pub fn seek(&self, secs: f64) {
        let _ = self.tx.send(Cmd::Seek(secs));
    }

    pub fn stop(&self) {
        let _ = self.tx.send(Cmd::Stop);
    }

    pub fn get_state(&self) -> AudioState {
        self.state.lock().unwrap().clone()
    }

    pub fn get_analysis(&self) -> AudioAnalysis {
        self.latest_analysis.lock().unwrap().clone()
    }
}