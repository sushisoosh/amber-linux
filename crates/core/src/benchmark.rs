//! Explicit, bounded same-audio comparisons. Credentials never enter serialized plans.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use crate::{connections::{Capability, Connection, Discovery}, engine::{CancellationToken, TranscribeOptions, Transcriber}, providers, settings::UploadFormat, testing::Recording};

pub const JOB_LIMIT: usize = 64;
pub const CANDIDATE_LIMIT: usize = 4096;

/// Private, per-plan credential identity. Never serialize or log these fingerprints.
/// The random plan ID salts them; pending plans retain no plaintext credentials.
#[derive(Clone)]
pub struct CredentialBindings {
    plan_id: String,
    fingerprints: HashMap<String, [u8; 32]>,
}

impl CredentialBindings {
    pub fn new(plan_id: &str) -> Self { Self { plan_id: plan_id.into(), fingerprints: HashMap::new() } }

    fn fingerprint(&self, target_id: &str, key: &str) -> [u8; 32] {
        let mut hash = Sha256::new();
        for field in ["amber-benchmark-credential-v1", &self.plan_id, target_id, key] {
            hash.update((field.len() as u64).to_le_bytes());
            hash.update(field.as_bytes());
        }
        hash.finalize().into()
    }

    pub fn bind(&mut self, target_id: &str, key: &str) {
        self.fingerprints.insert(target_id.into(), self.fingerprint(target_id, key));
    }

    pub fn check(&self, target_id: &str, key: Option<&str>) -> Result<(), String> {
        if key.is_some_and(|key| !key.is_empty() && self.fingerprints.get(target_id) == Some(&self.fingerprint(target_id, key))) { return Ok(()); }
        Err("A selected credential changed or was removed. Build and confirm a new plan.".into())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub connection: Option<Connection>,
}

pub fn supported(provider: &providers::Provider) -> bool {
    provider.speech_api.is_some() || provider.cleanup_api == Some(providers::CleanupApi::OpenAi)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job { pub target: Target, pub model: String, pub estimate: Option<CostEstimate> }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostEstimate {
    pub usd: f64,
    pub usd_per_hour: f64,
    pub wav_seconds: f64,
    pub billed_seconds: f64,
    pub minimum_seconds: u64,
    pub source: String,
    pub checked_at: String,
}

/// Only direct Groq duration pricing is verified. Do not reuse rates for resellers,
/// token-priced audio, or similarly named manual models. Source checked 2026-11-27.
pub fn estimate(job: &Job, wav: &[u8]) -> Option<CostEstimate> {
    if job.target.provider != "groq" || job.target.base_url != providers::GROQ.base_url || wav.len() <= 44 { return None; }
    let usd_per_hour = match job.model.as_str() {
        "whisper-large-v3-turbo" => 0.04,
        "whisper-large-v3" => 0.111,
        _ => return None,
    };
    // Retained recordings are Amber's prepared 16-kHz, mono PCM16 WAV, including padding.
    let wav_seconds = (wav.len() - 44) as f64 / 32_000.0;
    let billed_seconds = wav_seconds.max(10.0);
    Some(CostEstimate { usd: billed_seconds * usd_per_hour / 3600.0, usd_per_hour, wav_seconds, billed_seconds,
        minimum_seconds: 10, source: "https://console.groq.com/docs/speech-to-text".into(), checked_at: "2026-11-27".into() })
}

/// Cleanup classification is positive text evidence, not negative audio evidence.
/// Manual models are explicit opt-in; unsupported transports still fail closed.
pub fn jobs(target: &Target, catalog: Option<&Discovery>, manual: &[String]) -> Result<Vec<Job>, String> {
    let provider = providers::by_id(&target.provider).ok_or("Unknown provider")?;
    if !supported(provider) { return Err("This provider has no supported audio transport".into()); }
    providers::check_base_url(&target.base_url)?;
    let mut models: Vec<String> = provider.models.iter().map(|m| m.id.into()).collect();
    if let Some(catalog) = catalog {
        models.extend(catalog.models.iter().filter(|m| m.capabilities.contains(&Capability::Speech)).map(|m| m.id.clone()));
    }
    for model in manual {
        if model.is_empty() || model.len() > 200 || !model.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-:/@+".contains(&c)) {
            return Err("Manual model IDs must be 1-200 ASCII model-ID characters".into());
        }
        models.push(model.clone());
    }
    models.sort();
    models.dedup();
    if models.len() > CANDIDATE_LIMIT { return Err("Too many candidates: disable discovery and enter manual IDs".into()); }
    Ok(models.into_iter().map(|model| Job { target: target.clone(), model, estimate: None }).collect())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub id: String,
    pub source_test_id: u64,
    pub audio_ms: u64,
    pub audio_bytes: usize,
    pub jobs: Vec<Job>,
    pub notices: Vec<String>,
}

impl Plan {
    /// IPC supplies indices, never endpoint/model objects. Preserve reviewed candidate order.
    pub fn select(&self, indices: &[usize]) -> Result<Self, String> {
        if indices.is_empty() || indices.len() > JOB_LIMIT { return Err("Select between 1 and 64 models".into()); }
        let mut indices = indices.to_vec();
        indices.sort_unstable();
        if indices.windows(2).any(|pair| pair[0] == pair[1]) || indices.iter().any(|&i| i >= self.jobs.len()) {
            return Err("Invalid candidate selection. Build a new plan.".into());
        }
        let mut selected = self.clone();
        selected.jobs = indices.into_iter().map(|i| self.jobs[i].clone()).collect();
        Ok(selected)
    }

    pub fn validate(&self, audio: &Recording) -> Result<(), String> {
        if self.jobs.is_empty() || self.jobs.len() > JOB_LIMIT { return Err("Choose between 1 and 64 compatible models".into()); }
        if audio.wav.is_empty() || audio.wav.len() > crate::testing::AUDIO_BYTES_LIMIT || audio.prepared_audio_ms == 0 {
            return Err("The sample is empty or exceeds the testing audio limit".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status { Queued, Running, Success, Error, Cancelled }

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub job: Job,
    pub status: Status,
    pub ms: Option<u64>,
    pub real_time_factor: Option<f64>,
    pub transcript: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run { pub plan: Plan, pub rows: Vec<Row>, pub finished: bool }

impl Run {
    pub fn new(plan: Plan) -> Self {
        let rows = plan.jobs.iter().cloned().map(|job| Row { job, status: Status::Queued, ms: None,
            real_time_factor: None, transcript: String::new(), error: None }).collect();
        Self { plan, rows, finished: false }
    }

    /// One call per job, no protocol retries, fallback, cleanup or settings mutation.
    pub fn execute(&mut self, audio: &Recording, cancel: &CancellationToken,
        mut request: impl FnMut(&Job, &[u8], &CancellationToken) -> Result<String, String>,
        mut publish: impl FnMut(&Self)) {
        for index in 0..self.rows.len() {
            if cancel.is_cancelled() { break; }
            self.rows[index].status = Status::Running;
            publish(self);
            if cancel.is_cancelled() { break; }
            let start = std::time::Instant::now();
            let result = request(&self.rows[index].job, &audio.wav, cancel);
            let row = &mut self.rows[index];
            row.ms = Some(start.elapsed().as_millis() as u64);
            if cancel.is_cancelled() { break; }
            match result {
                Ok(text) if !text.trim().is_empty() => {
                    row.status = Status::Success;
                    row.real_time_factor = Some(row.ms.unwrap() as f64 / audio.prepared_audio_ms as f64);
                    row.transcript = text.chars().take(16_000).collect();
                    if row.transcript.len() < text.len() { row.transcript.push_str("\n[Transcript truncated at 16,000 characters]"); }
                }
                Ok(_) => { row.status = Status::Error; row.error = Some("No transcript returned".into()); }
                Err(error) => { row.status = Status::Error; row.error = Some(error); }
            }
            publish(self);
        }
        for row in &mut self.rows {
            if matches!(row.status, Status::Queued | Status::Running) { row.status = Status::Cancelled; }
        }
        self.finished = true;
        publish(self);
    }
}

pub fn transcribe(job: &Job, key: &str, audio: &[u8], options: &TranscribeOptions, cancel: &CancellationToken) -> Result<String, String> {
    let provider = providers::by_id(&job.target.provider).ok_or("Unknown provider")?;
    crate::engine::provider_transcriber(provider, &job.target.base_url, key, &job.model, UploadFormat::Wav)
        .and_then(|engine| engine.transcribe_cancellable(audio, options, cancel)).map_err(|e| e.message)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target(provider: &str) -> Target { Target { id: provider.into(), name: provider.into(), provider: provider.into(),
        base_url: providers::by_id(provider).unwrap().base_url.into(), connection: None } }
    fn audio() -> Recording { Recording { wav: vec![1, 2, 3], audio_ms: 1000, prepared_audio_ms: 1000,
        microphone: None, microphone_fallback: false, interrupted: false } }
    fn plan() -> Plan { Plan { id: "plan".into(), source_test_id: 1, audio_ms: 1000, audio_bytes: 3,
        jobs: jobs(&target("groq"), None, &[]).unwrap(), notices: vec![] } }
    #[test]
    fn credentials_bind_discovery_and_execution_without_exposing_keys_or_fingerprints() {
        let plan = plan();
        let mut bindings = CredentialBindings::new(&plan.id);
        for id in ["groq", "conn_saved"] {
            bindings.bind(id, "original-secret");
            assert!(bindings.check(id, Some("original-secret")).is_ok());
            for changed in [Some("replacement-secret"), None, Some("")] {
                let error = bindings.check(id, changed).unwrap_err();
                assert!(!error.contains("secret"));
            }
            assert!(bindings.clone().check(id, Some("original-secret")).is_ok());
        }
        assert!(bindings.check("unbound", Some("original-secret")).is_err());
        assert_ne!(bindings.fingerprint("groq", "original-secret"), bindings.fingerprint("conn_saved", "original-secret"));
        assert_ne!(bindings.fingerprint("groq", "original-secret"), CredentialBindings::new("other-plan").fingerprint("groq", "original-secret"));
        let json = serde_json::to_string(&Run::new(plan)).unwrap();
        for forbidden in ["original-secret", "replacement-secret", "fingerprint", "bindings", "apiKey"] { assert!(!json.contains(forbidden)); }
    }
    #[test]
    fn planning_excludes_unsupported_but_accepts_explicit_manual_models_and_bounds_candidates() {
        assert!(jobs(&target("anthropic"), None, &["manual".into()]).is_err());
        assert_eq!(jobs(&target("groq"), None, &["llama-3.3-70b-versatile".into()]).unwrap().len(), 3);
        let gemini = &providers::GEMINI.chat_models[0].id;
        assert!(jobs(&target("gemini"), None, &[gemini.to_string()]).unwrap().iter().any(|j| j.model == *gemini));
        assert_eq!(jobs(&target("groq"), None, &["whisper-large-v3".into()]).unwrap().len(), 2);
        assert!(jobs(&target("openrouter"), None, &[]).unwrap().is_empty());
        assert_eq!(jobs(&target("openrouter"), None, &(0..65).map(|i| format!("manual-{i}")).collect::<Vec<_>>()).unwrap().len(), 65);
        assert!(jobs(&target("openrouter"), None, &(0..=CANDIDATE_LIMIT).map(|i| format!("manual-{i}")).collect::<Vec<_>>()).is_err());
        let mut p = plan(); p.jobs.clear(); assert!(p.validate(&audio()).is_err());
    }
    #[test]
    fn sequential_same_bytes_errors_do_not_rank_and_no_retries() {
        let mut run = Run::new(plan()); let mut calls = 0;
        run.execute(&audio(), &CancellationToken::default(), |_, bytes, _| {
            assert_eq!(bytes, &[1, 2, 3]); calls += 1;
            if calls == 1 { Err("Safe error".into()) } else { Ok("Transcript".into()) }
        }, |_| {});
        assert_eq!(calls, 2); assert!(run.finished);
        assert!(run.rows[0].real_time_factor.is_none());
        assert!(run.rows[1].real_time_factor.is_some());
        assert_eq!(run.rows[1].transcript, "Transcript");
    }
    #[test]
    fn cancellation_stops_active_result_and_queue() {
        let mut run = Run::new(plan()); let cancel = CancellationToken::default(); let mut calls = 0;
        run.execute(&audio(), &cancel, |_, _, token| { calls += 1; token.cancel(); Ok("Late result".into()) }, |_| {});
        assert_eq!(calls, 1);
        assert!(run.rows.iter().all(|r| r.status == Status::Cancelled && r.transcript.is_empty() && r.real_time_factor.is_none()));
        run.execute(&audio(), &cancel, |_, _, _| panic!("cancelled queue ran"), |_| {});
    }

    #[test]
    fn discovery_only_adds_classified_speech_and_manual_selection_is_explicit() {
        use crate::connections::DiscoveredModel;
        let catalog = Discovery { truncated: false, notice: String::new(), models: vec![
            DiscoveredModel { id: "audio".into(), label: "Audio".into(), capabilities: vec![Capability::Speech], note: String::new() },
            DiscoveredModel { id: "text".into(), label: "Text".into(), capabilities: vec![Capability::Cleanup], note: String::new() },
            DiscoveredModel { id: "unknown".into(), label: "Unknown".into(), capabilities: vec![], note: String::new() },
        ] };
        let target = target("openrouter");
        assert_eq!(jobs(&target, Some(&catalog), &[]).unwrap().iter().map(|j| j.model.as_str()).collect::<Vec<_>>(), ["audio"]);
        assert_eq!(jobs(&target, Some(&catalog), &["text".into()]).unwrap().len(), 2);
        assert_eq!(jobs(&target, Some(&catalog), &["unknown".into()]).unwrap().len(), 2);
        let json = serde_json::to_string(&Run::new(plan())).unwrap();
        for forbidden in ["apiKey", "wav", "secret"] { assert!(!json.contains(forbidden)); }
    }

    #[test]
    fn transport_uses_same_wav_once_and_never_exposes_error_body() {
        use crate::engine::testserver::serve;
        let (base, received) = serve(vec![(200, "application/json", br#"{"data":[]}"#.to_vec()),
            (429, "application/json", br#"{"error":"private server response secret-key"}"#.to_vec())]);
        let job = Job { target: Target { id: "custom".into(), name: "Test".into(), provider: "custom".into(), base_url: base,
            connection: None }, model: "explicit-speech".into(), estimate: None };
        let error = transcribe(&job, "secret-key", &audio().wav, &TranscribeOptions::new("auto", ""), &CancellationToken::default()).unwrap_err();
        assert!(!error.contains("secret") && !error.contains("private"));
        let _catalog = received.recv().unwrap();
        let upload = received.recv().unwrap();
        assert!(upload.body.windows(3).any(|b| b == [1, 2, 3]));
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn selection_is_an_exact_bounded_subset_without_duplicate_or_forged_jobs() {
        let mut p = plan();
        p.jobs = jobs(&target("openrouter"), None, &(0..100).map(|i| format!("model-{i:03}")).collect::<Vec<_>>()).unwrap();
        let selected = p.select(&[90, 3]).unwrap();
        assert_eq!(selected.jobs.iter().map(|j| j.model.as_str()).collect::<Vec<_>>(), ["model-003", "model-090"]);
        assert_eq!(selected.jobs[0].target, p.jobs[3].target);
        assert_eq!(p.jobs.len(), 100);
        for indices in [vec![], vec![0, 0], vec![100], vec![usize::MAX], (0..65).collect()] { assert!(p.select(&indices).is_err()); }
        assert_eq!(p.select(&(0..64).collect::<Vec<_>>()).unwrap().jobs.len(), 64);
    }

    #[test]
    fn verified_groq_estimates_use_padded_wav_duration_and_minimum_not_speech_duration() {
        let job = jobs(&target("groq"), None, &[]).unwrap().into_iter().find(|j| j.model.ends_with("turbo")).unwrap();
        let short = crate::audio::encode_wav(&vec![0.0; 19_200], 16_000);
        let cost = estimate(&job, &short).unwrap();
        assert_eq!(cost.wav_seconds, 1.2);
        assert_eq!(cost.billed_seconds, 10.0);
        assert!((cost.usd - 0.04 * 10.0 / 3600.0).abs() < 1e-12);
        let long = crate::audio::encode_wav(&vec![0.0; 16_000 * 60], 16_000);
        assert!((estimate(&job, &long).unwrap().usd - 0.04 / 60.0).abs() < 1e-12);
        let mut other = job.clone(); other.model = "whisper-large-v3".into();
        assert_eq!(estimate(&other, &long).unwrap().usd_per_hour, 0.111);
        other.target = target("openai"); other.model = "whisper-1".into();
        assert!(estimate(&other, &long).is_none());
        other = job.clone(); other.target.base_url = "https://reseller.example/v1".into();
        assert!(estimate(&other, &long).is_none());
        other = job; other.model = "unknown".into(); assert!(estimate(&other, &long).is_none());
        assert!(estimate(&other, &[]).is_none());
    }
}
