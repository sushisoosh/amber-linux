//! Recognize while speaking: a long dictation is cut at real pauses, and each finished part
//! is recognized while the user keeps talking, so after the stop only the last part is left
//! to wait for. Port of Amber for Android's `ChunkPlanner` and `ChunkedTranscription.join`,
//! tests included.

use crate::settings::{EngineKind, Settings};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    #[default]
    Off,
    Chunks,
    Deepgram,
}

pub fn mode(s: &Settings, layout: &crate::local::Layout, running: Option<&str>) -> Mode {
    match s.engine {
        EngineKind::Local if s.local.chunking => {
            // Stock Whisper always pays for a full encoder window, even on a short chunk.
            match crate::imports::resolve(layout, running.unwrap_or(&s.local.model)) {
                Ok(m) if m.short_context || m.is_onnx() => Mode::Chunks,
                _ => Mode::Off,
            }
        }
        EngineKind::Server if s.server.live != Mode::Off && !s.server.model.trim().is_empty() => {
            let Ok(target) = crate::connections::resolve_speech(s) else { return Mode::Off };
            match s.server.live {
                Mode::Chunks if target.provider.speech_api.is_some() => Mode::Chunks,
                Mode::Deepgram if target.provider.id == crate::providers::DEEPGRAM.id
                    && target.base_url == crate::providers::DEEPGRAM.base_url && s.server.model == "nova-3" => Mode::Deepgram,
                _ => Mode::Off,
            }
        }
        _ => Mode::Off,
    }
}

/// A choice to send partial audio/text to one account does not transfer to another.
pub fn bind_consent(old: &Settings, next: &mut Settings) {
    let destination = |target: Result<crate::connections::Resolved<'_>, String>| {
        target.ok().map(|t| (t.provider.id, t.base_url, t.connection.map(|c| c.id.clone())))
    };
    if next.engine != old.engine || next.server.model != old.server.model
        || destination(crate::connections::resolve_speech(next)) != destination(crate::connections::resolve_speech(old)) {
        next.server.live = Mode::Off;
    }
    if !next.cleanup.smart || next.cleanup.engine != old.cleanup.engine || next.cleanup.model != old.cleanup.model
        || next.cleanup.local_model != old.cleanup.local_model
        || destination(crate::connections::resolve_cleanup(next)) != destination(crate::connections::resolve_cleanup(old)) {
        next.cleanup.early = false;
    }
}

/// Keep all inputs to the live worker and the final pass consistent. Delivery, history,
/// and other unrelated preferences can still change while recording.
pub fn pipeline_changed(old: &Settings, next: &Settings) -> bool {
    old.engine != next.engine || old.server != next.server || old.local != next.local
        || old.connections != next.connections || old.cleanup != next.cleanup
        || old.language != next.language || old.vocabulary != next.vocabulary
        || old.instructions != next.instructions || old.snippets != next.snippets || old.profiles != next.profiles
}

pub fn can_clean_early(s: &Settings, recognized: &str) -> bool {
    s.cleanup.early && s.cleanup.smart && !s.terminal.enabled && s.profiles.is_empty()
        && crate::instructions::match_start(&s.instructions, recognized).is_none()
        && crate::estimate::cleanup_wanted(s, None, Some(recognized), true)
}

/// Decides where a running recording can be cut. Cuts land only in real pauses, in the
/// middle of the pause, so no word is split. A chunk must be long enough to carry context
/// ([min_chunk_ms]); a chunk without a pause is cut at [max_chunk_ms] - Whisper's window is
/// 30 s - at the quietest moment of its last stretch.
///
/// Fed one frame at a time with the sample count recorded so far, the frame's level and
/// whether it is speech; returns the finished chunk.
pub struct ChunkPlanner {
    sample_rate: u32,
    frame_ms: u32,
    min_chunk_ms: u64,
    pause_ms: u32,
    max_chunk_ms: u64,
    /// How far back from [max_chunk_ms] a forced cut looks for the quietest frame.
    quiet_search_ms: u64,
    /// Where the current chunk began, in samples since the start of the recording.
    pub chunk_start: usize,
    /// The current chunk contains speech; pure silence is never cut off on its own.
    pub speech_since_cut: bool,
    silence_ms: u32,
    quietest_rms: f32,
    quietest_at: usize,
}

/// Samples [start] until [end] (exclusive) of the recording.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chunk {
    pub start: usize,
    pub end: usize,
}

impl ChunkPlanner {
    pub fn new(sample_rate: u32, min_chunk_ms: u64) -> Self {
        Self::with_limits(sample_rate, min_chunk_ms, 25_000, 2_000)
    }

    pub fn with_limits(sample_rate: u32, min_chunk_ms: u64, max_chunk_ms: u64, quiet_search_ms: u64) -> Self {
        ChunkPlanner {
            sample_rate,
            frame_ms: 20,
            min_chunk_ms,
            pause_ms: 450,
            max_chunk_ms,
            quiet_search_ms,
            chunk_start: 0,
            speech_since_cut: false,
            silence_ms: 0,
            quietest_rms: f32::MAX,
            quietest_at: 0,
        }
    }

    pub fn frame_samples(&self) -> usize {
        (self.sample_rate * self.frame_ms / 1000) as usize
    }

    /// Only speculate after a pause cut (never a forced cut in continuous speech).
    pub fn paused(&self) -> bool {
        !self.speech_since_cut && self.silence_ms >= 500
    }

    pub fn on_frame(&mut self, total_samples: usize, rms: f32, speech: bool) -> Option<Chunk> {
        if speech {
            self.speech_since_cut = true;
            self.silence_ms = 0;
        } else {
            self.silence_ms += self.frame_ms;
        }

        let chunk_ms = self.ms(total_samples - self.chunk_start);
        if chunk_ms >= self.max_chunk_ms - self.quiet_search_ms && rms < self.quietest_rms {
            self.quietest_rms = rms;
            self.quietest_at = total_samples;
        }

        if !self.speech_since_cut && chunk_ms >= self.max_chunk_ms {
            // Long silence (holding without speaking): nothing to recognize - skip past it.
            self.chunk_start = total_samples;
            self.quietest_rms = f32::MAX;
            return None;
        }

        let cut = if self.speech_since_cut && chunk_ms >= self.min_chunk_ms && self.silence_ms >= self.pause_ms {
            total_samples - self.samples(self.silence_ms / 2)
        } else if chunk_ms >= self.max_chunk_ms {
            if self.quietest_at > self.chunk_start { self.quietest_at } else { total_samples }
        } else {
            return None;
        };

        let chunk = Chunk { start: self.chunk_start, end: cut };
        self.chunk_start = cut;
        // A forced cut can land in speech, so what follows may still be speech.
        self.speech_since_cut = self.ms(total_samples - cut) > 0 && self.silence_ms == 0;
        self.silence_ms = 0;
        self.quietest_rms = f32::MAX;
        self.quietest_at = 0;
        Some(chunk)
    }

    fn ms(&self, samples: usize) -> u64 {
        samples as u64 * 1000 / self.sample_rate as u64
    }

    fn samples(&self, ms: u32) -> usize {
        (ms as u64 * self.sample_rate as u64 / 1000) as usize
    }
}

/// Speech or pause, frame by frame: above the quietest level heard so far (capped), the same
/// rule `audio::has_speech` judges a whole recording with.
#[derive(Default)]
pub struct FrameVad {
    floor: Option<f32>,
}

impl FrameVad {
    pub fn is_speech(&mut self, rms: f32) -> bool {
        let floor = self.floor.map_or(rms, |f| f.min(rms)).min(0.02);
        self.floor = Some(floor);
        rms > (floor * 4.0).clamp(0.006, 0.03)
    }
}

/// Joins chunk texts with single spaces; a chunk never starts with stray punctuation.
pub fn join(parts: &[String]) -> String {
    parts.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).fold(String::new(), |acc, part| {
        if acc.is_empty() {
            part.to_string()
        } else if part.starts_with([',', '.', ';', ':', '!', '?']) {
            acc + part
        } else {
            acc + " " + part
        }
    })
}

/// What was recognized while the user was still speaking.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Parts {
    pub texts: Vec<String>,
    /// Where the tail begins, in samples of the recording.
    pub cut_at: usize,
    /// A part failed: the parts are worthless as a set, the whole recording goes instead.
    pub failed: bool,
    /// The language the first part was recognized in, kept for the rest.
    pub language: Option<String>,
    /// The engine the parts went to, for the history and statistics.
    pub engine: String,
    /// A comparison needs one actual route for every part, not just the final engine label.
    route: Option<crate::estimate::Route>,
    mixed_routes: bool,
}

impl Parts {
    pub fn record_route(&mut self, route: crate::estimate::Route) {
        if self.mixed_routes { return; }
        if self.route.as_ref().is_some_and(|old| old.key() != route.key()) {
            self.mixed_routes = true;
            self.route = None;
        } else {
            self.route = Some(route);
        }
    }

    /// None means no speech tail; an attempted tail with an unknown route must be excluded
    /// by the caller, not passed here as if no request took place.
    pub fn execution_route(&self, tail: Option<&crate::estimate::Route>) -> Option<crate::estimate::Route> {
        let route = self.route.as_ref()?;
        if self.failed || self.mixed_routes || tail.is_some_and(|tail| tail.key() != route.key()) { return None; }
        Some(route.clone())
    }

    /// Worth using for a recording of [total] samples: something recognized, nothing failed.
    pub fn usable(&self, total: usize) -> bool {
        !self.failed && self.cut_at > 0 && self.cut_at <= total && !self.texts.is_empty()
    }

    /// The whole dictation: the parts and the tail, each cleaned on its own - Whisper's
    /// hallucinated credits are recognized only as a whole part, not inside the joined text.
    pub fn with_tail(&self, tail: Option<&str>) -> String {
        let mut all: Vec<String> = self.texts.iter().map(|t| crate::text::clean(t)).collect();
        if let Some(t) = tail {
            all.push(crate::text::clean(t));
        }
        join(&all)
    }
}

/// Whisper names the language it detected ("german"); the next request wants the code.
/// The language a long dictation's later parts are recognized in, from what its first part
/// was heard in ([detected], Whisper's name): with languages chosen ([among]) only one of
/// them - a cloud service detects freely and may hear Turkish - else the first chosen.
pub fn part_language(detected: Option<&str>, among: &[String]) -> Option<String> {
    let code = detected.and_then(language_code).map(str::to_string);
    match code {
        Some(c) if among.is_empty() || among.contains(&c) => Some(c),
        _ => among.first().cloned(),
    }
}

pub fn language_code(name: &str) -> Option<&'static str> {
    const NAMES: &[(&str, &str)] = &[
        ("english", "en"),
        ("german", "de"),
        ("french", "fr"),
        ("spanish", "es"),
        ("italian", "it"),
        ("dutch", "nl"),
        ("polish", "pl"),
        ("turkish", "tr"),
        ("portuguese", "pt"),
        ("russian", "ru"),
        ("ukrainian", "uk"),
        ("czech", "cs"),
        ("swedish", "sv"),
        ("danish", "da"),
        ("norwegian", "no"),
        ("finnish", "fi"),
        ("greek", "el"),
        ("hungarian", "hu"),
        ("romanian", "ro"),
        ("croatian", "hr"),
        ("serbian", "sr"),
        ("arabic", "ar"),
        ("japanese", "ja"),
        ("chinese", "zh"),
        ("korean", "ko"),
    ];
    let lower = name.trim().to_lowercase();
    NAMES.iter().find(|(n, c)| *n == lower || *c == lower).map(|(_, c)| *c)
}

/// What the next chunk gets as its prompt: the user's words and the end of the text so far -
/// Whisper's prompt holds about 224 tokens, and the end is what carries the sentence.
pub fn prompt(vocabulary: &str, so_far: &[String]) -> String {
    const PROMPT_CHARS: usize = 200;
    let text = join(so_far);
    let skip = text.chars().count().saturating_sub(PROMPT_CHARS);
    let tail: String = text.chars().skip(skip).collect();
    [vocabulary.trim(), tail.trim()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_model_capability_and_consent_gate_live_requests() {
        let dir = tempfile::tempdir().unwrap();
        let layout = crate::local::Layout { root: dir.path().into() };
        let mode = |s: &Settings, layout: &crate::local::Layout| super::mode(s, layout, None);
        let mut s: Settings = serde_json::from_str(r#"{"server":{"provider":"groq"},"cleanup":{"smart":true}}"#).unwrap();
        assert_eq!(s.server.live, Mode::Off);
        assert!(!s.cleanup.early);
        for id in ["futo-multilingual-244", "parakeet-v2-int8", "parakeet-v3-int8", "moonshine-tiny-int8", "moonshine-base-int8"] {
            s.local.model = id.into();
            assert_eq!(mode(&s, &layout), Mode::Chunks, "{id}");
        }
        s.local.chunking = false;
        assert_eq!(mode(&s, &layout), Mode::Off);
        s.local.chunking = true;
        s.local.model = "base-q5_1".into();
        assert_eq!(mode(&s, &layout), Mode::Off);
        assert_eq!(super::mode(&s, &layout, Some("futo-multilingual-74")), Mode::Chunks);
        s.engine = EngineKind::Server;
        assert_eq!(mode(&s, &layout), Mode::Off);
        s.server.live = Mode::Chunks;
        assert_eq!(mode(&s, &layout), Mode::Chunks);
        s.server.live = Mode::Deepgram;
        s.server.model = "nova-3".into();
        assert_eq!(mode(&s, &layout), Mode::Off, "a model name cannot authorize a different service");
        s.server.provider = "deepgram".into();
        assert_eq!(mode(&s, &layout), Mode::Deepgram);
        s.server.connection_id = Some("conn_missing".into());
        assert_eq!(mode(&s, &layout), Mode::Off);
        s.server.live = Mode::Chunks;
        assert_eq!(mode(&s, &layout), Mode::Off);
    }

    #[test]
    fn live_consent_does_not_follow_endpoint_or_account_changes() {
        let mut s = Settings::default().for_linux(false);
        s.engine = EngineKind::Server;
        s.server.provider = "custom".into();
        s.server.base_url = "https://example.org/one".into();
        s.server.live = Mode::Chunks;
        s.cleanup.engine = EngineKind::Server;
        s.cleanup.smart = true;
        s.cleanup.provider = "custom".into(); // inherits the speech base
        s.cleanup.early = true;
        let mut next = s.clone();
        next.history = !s.history;
        bind_consent(&s, &mut next);
        assert!(!pipeline_changed(&s, &next));
        next.server.base_url = "https://example.org/two".into();
        bind_consent(&s, &mut next);
        assert_eq!(next.server.live, Mode::Off);
        assert!(!next.cleanup.early);
        assert!(pipeline_changed(&s, &next));
        let mut next = s.clone();
        next.connections.push(crate::connections::Connection { id: "conn_a".into(), name: "Another account".into(), provider: "custom".into(), base_url: s.server.base_url.clone() });
        next.server.connection_id = Some("conn_a".into());
        bind_consent(&s, &mut next);
        assert_eq!(next.server.live, Mode::Off);
    }

    #[test]
    fn instructions_keep_live_speech_but_never_transform_partial_requests() {
        let dir = tempfile::tempdir().unwrap();
        let layout = crate::local::Layout { root: dir.path().into() };
        let mut s = Settings::default().for_linux(false);
        s.cleanup.smart = true;
        s.instructions.push(crate::instructions::Instruction { id: "bash".into(), name: "Bash".into(), keyword: "bash".into(),
            prompt: crate::instructions::BASH_PROMPT.into(), enabled: true, output: crate::instructions::InstructionOutput::Shell });
        assert_eq!(mode(&s, &layout, None), Mode::Chunks);
        assert!(!can_clean_early(&s, "ordinary sentence"));
        s.cleanup.early = true;
        assert!(can_clean_early(&s, "ordinary sentence"));
        assert!(!can_clean_early(&s, "bash list"));
        let mut parts = Parts::default();
        parts.texts.push("bash list".into());
        let full = parts.with_tail(Some("all files"));
        assert_eq!(crate::instructions::match_start(&s.instructions, &full).unwrap().body, "list all files");
    }

    #[test]
    fn the_parts_keep_a_language_that_was_chosen() {
        let among = ["de".to_string(), "en".to_string()];
        assert_eq!(part_language(Some("english"), &among).as_deref(), Some("en"));
        // A cloud service detects freely: Turkish was not chosen, the first chosen one is.
        assert_eq!(part_language(Some("turkish"), &among).as_deref(), Some("de"));
        assert_eq!(part_language(None, &among).as_deref(), Some("de"));
        // "auto": whatever was heard, or keep asking.
        assert_eq!(part_language(Some("turkish"), &[]).as_deref(), Some("tr"));
        assert_eq!(part_language(None, &[]), None);
    }

    const RATE: u32 = 16_000;
    const FRAME: usize = (RATE / 50) as usize;

    fn seconds(s: f64) -> usize {
        (s * 50.0) as usize
    }

    /// Feeds frames of speech or silence; returns the chunks and the samples fed.
    fn feed(planner: &mut ChunkPlanner, pattern: &[(bool, usize)], start: usize) -> (Vec<Chunk>, usize) {
        let mut chunks = Vec::new();
        let mut samples = start;
        for &(speech, frames) in pattern {
            for _ in 0..frames {
                samples += FRAME;
                if let Some(c) = planner.on_frame(samples, if speech { 2_000.0 } else { 50.0 }, speech) {
                    chunks.push(c);
                }
            }
        }
        (chunks, samples)
    }

    #[test]
    fn cuts_in_the_middle_of_a_pause_once_the_chunk_is_long_enough() {
        let mut planner = ChunkPlanner::new(RATE, 4_000);
        let (chunks, _) = feed(&mut planner, &[(true, seconds(5.0)), (false, seconds(0.6))], 0);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].start, 0);
        // The pause reaches 450 ms after 23 frames (460 ms); the cut goes 230 ms back into
        // the middle of the pause: 5 s of speech + 230 ms.
        assert_eq!(chunks[0].end, 5 * RATE as usize + 230 * RATE as usize / 1000);
    }

    #[test]
    fn a_short_phrase_followed_by_a_pause_is_not_cut_off_on_its_own() {
        let mut planner = ChunkPlanner::new(RATE, 4_000);
        let (chunks, _) = feed(&mut planner, &[(true, seconds(2.0)), (false, seconds(0.8)), (true, seconds(1.0))], 0);
        assert!(chunks.is_empty(), "too short to carry context: {chunks:?}");
    }

    #[test]
    fn a_breath_shorter_than_the_pause_does_not_cut() {
        let mut planner = ChunkPlanner::new(RATE, 4_000);
        let (chunks, _) = feed(&mut planner, &[(true, seconds(5.0)), (false, seconds(0.3)), (true, seconds(2.0))], 0);
        assert!(chunks.is_empty());
    }

    #[test]
    fn speech_without_any_pause_is_cut_at_the_quietest_moment_before_the_limit() {
        let mut planner = ChunkPlanner::with_limits(RATE, 4_000, 10_000, 2_000);
        let mut chunks = Vec::new();
        let mut samples = 0;
        for i in 0..seconds(11.0) {
            samples += FRAME;
            // One quieter (but still speech) frame at 9 s.
            let rms = if i == seconds(9.0) { 900.0 } else { 2_000.0 };
            if let Some(c) = planner.on_frame(samples, rms, true) {
                chunks.push(c);
            }
        }
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].end, (seconds(9.0) + 1) * FRAME);
    }

    #[test]
    fn long_silence_without_speech_is_skipped_not_chunked() {
        let mut planner = ChunkPlanner::with_limits(RATE, 4_000, 10_000, 2_000);
        let (chunks, end) = feed(&mut planner, &[(false, seconds(12.0))], 0);
        assert!(chunks.is_empty());
        assert!(planner.chunk_start > 0 && planner.chunk_start <= end);
        assert!(!planner.speech_since_cut);
    }

    #[test]
    fn a_pause_cut_leaves_no_speech_pending_new_speech_does() {
        let mut planner = ChunkPlanner::new(RATE, 4_000);
        feed(&mut planner, &[(true, seconds(5.0)), (false, seconds(0.6))], 0);
        assert!(!planner.speech_since_cut);
        planner.on_frame(seconds(6.0) * FRAME, 2_000.0, true);
        assert!(planner.speech_since_cut);
    }

    #[test]
    fn chunk_texts_join_with_single_spaces_and_keep_punctuation_attached() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(join(&s(&["Hallo Welt", ", wie geht's?"])), "Hallo Welt, wie geht's?");
        assert_eq!(join(&s(&[" Erster Satz. ", "", "Zweiter Satz."])), "Erster Satz. Zweiter Satz.");
    }

    #[test]
    fn the_prompt_carries_the_words_and_the_end_of_the_text() {
        assert_eq!(prompt("", &[]), "");
        assert_eq!(prompt("Tauri", &["Das ist".into()]), "Tauri Das ist");
        let long = "ä".repeat(300);
        let p = prompt("", &[long]);
        assert_eq!(p.chars().count(), 200, "cut by characters, not bytes");
    }

    #[test]
    fn parts_join_with_the_tail_each_cleaned() {
        let parts = Parts { texts: vec![" Das ist".into(), "ein Test.".into()], cut_at: 100, ..Parts::default() };
        assert!(parts.usable(200) && !parts.usable(50));
        assert_eq!(parts.with_tail(Some(" und noch mehr.")), "Das ist ein Test. und noch mehr.");
        // A credit Whisper invents on the quiet tail is dropped, not glued to the text.
        assert_eq!(parts.with_tail(Some(" Untertitel der Amara.org-Community")), "Das ist ein Test.");
        assert_eq!(parts.with_tail(None), "Das ist ein Test.");
        assert!(!Parts { failed: true, ..parts.clone() }.usable(200));
        assert!(!Parts { texts: vec![], ..parts }.usable(200));
    }

    #[test]
    fn live_comparisons_require_actual_uniform_routes_with_or_without_a_tail() {
        let settings = crate::settings::Settings::default();
        let route = crate::estimate::local_speech(&settings, "cpu", "first", 4);
        let other = crate::estimate::local_speech(&settings, "cpu", "second", 4);
        let mut parts = Parts::default();
        parts.engine = "local cpu/first".into();
        assert_eq!(parts.execution_route(None), None, "never infer a route from an engine label");
        parts.record_route(route.clone());
        parts.record_route(route.clone());
        assert_eq!(parts.execution_route(None), Some(route.clone()), "no-tail runs retain the chunk route");
        assert_eq!(parts.execution_route(Some(&route)), Some(route.clone()));
        assert_eq!(parts.execution_route(Some(&other)), None, "a different tail is not the whole dictation");
        parts.record_route(other);
        parts.record_route(route.clone());
        assert_eq!(parts.execution_route(None), None, "returning to a previous model cannot hide mixed parts");
        assert_eq!(parts.execution_route(Some(&route)), None);
    }

    #[test]
    fn language_names_become_codes() {
        assert_eq!(language_code("german"), Some("de"));
        assert_eq!(language_code(" English "), Some("en"));
        assert_eq!(language_code("de"), Some("de"));
        assert_eq!(language_code("klingon"), None);
    }

    #[test]
    fn the_frame_vad_tells_voice_from_room_noise() {
        let mut vad = FrameVad::default();
        assert!(!vad.is_speech(0.002));
        assert!(!vad.is_speech(0.004));
        assert!(vad.is_speech(0.08));
        assert!(!vad.is_speech(0.003));
    }
}
