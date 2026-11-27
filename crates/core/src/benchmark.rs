//! Explicit, bounded same-audio comparisons. Credentials never enter serialized plans.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use crate::{connections::{Capability, Connection, Discovery}, engine::{CancellationToken, TranscribeOptions, Transcriber}, providers, settings::UploadFormat, testing::Recording};

pub const JOB_LIMIT: usize = 64;
pub const CANDIDATE_LIMIT: usize = 4096;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Campaign {
    pub entries: Vec<Progress>,
    pub sample_group: u64,
    // Restored runtime IDs never grant authority to reuse a recording.
    #[serde(skip_deserializing)]
    pub source_test_id: Option<u64>,
    #[serde(skip_deserializing)]
    pub recording_id: Option<u64>,
    #[serde(skip)]
    sample_session: Option<String>,
    #[serde(skip)]
    credentials: Option<CredentialBindings>,
}

// Only this disk envelope includes credential fingerprints. Campaign serialization is IPC-safe.
#[derive(Serialize, Deserialize)]
struct CampaignArchive {
    #[serde(flatten)]
    campaign: Campaign,
    #[serde(default)]
    credentials: Option<CredentialBindings>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub job: Job,
    pub status: Status,
    pub sample_group: u64,
    pub ms: Option<u64>,
    pub real_time_factor: Option<f64>,
}

fn same_job(a: &Job, b: &Job) -> bool {
    a.model == b.model && same_target(&a.target, &b.target)
}

pub fn same_target(a: &Target, b: &Target) -> bool {
    a.id == b.id && a.provider == b.provider && a.base_url == b.base_url
}

fn credential_id(target: &Target) -> String {
    serde_json::to_string(&(&target.id, &target.provider, &target.base_url)).unwrap()
}

impl Campaign {
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > 8 * 1024 * 1024 { return Err("Saved progress exceeds the storage limit".into()); }
        let archive: CampaignArchive = serde_json::from_slice(bytes).map_err(|_| "Saved progress is invalid")?;
        let mut campaign = archive.campaign;
        campaign.credentials = archive.credentials;
        if campaign.entries.len() > CANDIDATE_LIMIT { return Err("Saved progress has too many candidates".into()); }
        Ok(campaign)
    }

    pub fn to_bytes(&self) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&CampaignArchive { campaign: self.clone(), credentials: self.credentials.clone() })
            .map_err(|_| "Cannot encode saved progress".into())
    }

    pub fn bind_sample(&mut self, source: u64, recording: u64, session: &str, acknowledge: bool) -> Result<(), String> {
        if self.recording_id == Some(recording) && self.sample_session.as_deref() == Some(session) {
            self.source_test_id = Some(source);
            return Ok(());
        }
        if !self.entries.is_empty() && !acknowledge {
            return Err("Original sample unavailable or changed. Explicitly acknowledge a separate sample group or clear saved progress.".into());
        }
        self.sample_group += 1;
        self.source_test_id = Some(source);
        self.recording_id = Some(recording);
        self.sample_session = Some(session.into());
        Ok(())
    }

    /// Existing entries without a binding (including older archives) fail closed.
    pub fn bind_credential(&mut self, target: &Target, key: &str) -> bool {
        let id = credential_id(target);
        if self.entries.iter().any(|e| same_target(&e.job.target, target)) {
            return self.credentials.as_ref().is_some_and(|c| c.check(&id, Some(key)).is_ok());
        }
        let credentials = self.credentials.get_or_insert_with(|| CredentialBindings::new(&crate::api::new_key()));
        credentials.bind(&id, key);
        true
    }

    pub fn reset_target(&mut self, index: usize) -> Result<(), String> {
        let target = self.entries.get(index).ok_or("Unknown campaign target")?.job.target.clone();
        self.entries.retain(|e| !same_target(&e.job.target, &target));
        if let Some(credentials) = &mut self.credentials { credentials.fingerprints.remove(&credential_id(&target)); }
        Ok(())
    }

    pub fn merge(&mut self, jobs: &[Job]) -> Result<(), String> {
        let mut next = self.entries.clone();
        for job in jobs {
            if !next.iter().any(|e| same_job(&e.job, job)) {
                let mut job = job.clone(); job.estimate = None;
                next.push(Progress { job, status: Status::Queued, sample_group: 0, ms: None, real_time_factor: None });
            }
        }
        if next.len() > CANDIDATE_LIMIT { return Err("Saved queue limit is 4096 candidates; clear progress to start another campaign".into()); }
        self.entries = next;
        Ok(())
    }

    pub fn candidates(&self, retry: bool) -> Vec<Job> {
        self.available_candidates(retry, &self.entries.iter().map(|e| e.job.target.clone()).collect::<Vec<_>>()).0
    }

    pub fn available_candidates(&self, retry: bool, available: &[Target]) -> (Vec<Job>, usize) {
        let mut skipped = 0;
        let mut jobs = Vec::new();
        for entry in self.entries.iter().filter(|e| if retry { matches!(e.status, Status::Error | Status::Cancelled | Status::Running) }
            else { e.status == Status::Queued }) {
            if !available.iter().any(|t| same_target(t, &entry.job.target)) { skipped += 1; }
            else if jobs.len() < JOB_LIMIT { jobs.push(entry.job.clone()); }
        }
        (jobs, skipped)
    }

    pub fn observe(&mut self, run: &Run) {
        for row in &run.rows {
            if matches!(row.status, Status::Queued | Status::Running) || (row.status == Status::Cancelled && row.ms.is_none()) { continue; }
            if let Some(entry) = self.entries.iter_mut().find(|e| same_job(&e.job, &row.job)) {
                entry.status = row.status.clone();
                entry.sample_group = self.sample_group;
                entry.ms = row.ms;
                entry.real_time_factor = row.real_time_factor;
            }
        }
    }

    /// Persist this before entering the adapter; a crash then has an uncertain outcome,
    /// never permission to repeat a potentially billable request automatically.
    pub fn begin_attempt(&mut self, job: &Job) {
        if let Some(entry) = self.entries.iter_mut().find(|e| same_job(&e.job, job)) {
            entry.status = Status::Running;
            entry.sample_group = self.sample_group;
            entry.ms = None;
            entry.real_time_factor = None;
        }
    }
}

/// Private salted credential identity. Never expose through IPC or logs.
/// Only CampaignArchive persists these bindings, inside encrypted storage.
#[derive(Clone, Serialize, Deserialize)]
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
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
    fn unavailable_targets_do_not_consume_batch_slots_or_change_progress() {
        let missing = target("openrouter");
        let mut available = missing.clone(); available.id = "other-account".into();
        let mut moved = missing.clone(); moved.base_url = "https://moved.example/v1".into();
        let models = (0..137).map(|i| format!("model-{i:03}")).collect::<Vec<_>>();
        let mut campaign = Campaign::default();
        campaign.merge(&jobs(&missing, None, &models).unwrap()).unwrap();
        campaign.merge(&jobs(&available, None, &models).unwrap()).unwrap();
        for retry in [false, true] {
            for entry in &mut campaign.entries { entry.status = if retry { Status::Error } else { Status::Queued }; }
            let before = serde_json::to_value(&campaign).unwrap();
            let (batch, skipped) = campaign.available_candidates(retry, &[moved.clone(), available.clone()]);
            assert_eq!(batch.len(), 64); assert_eq!(skipped, 137);
            assert!(batch.iter().all(|j| j.target.id == available.id));
            assert_eq!(serde_json::to_value(&campaign).unwrap(), before);
            let (empty, skipped) = campaign.available_candidates(retry, &[]);
            assert!(empty.is_empty()); assert_eq!(skipped, 274);
        }
    }

    #[test]
    fn credential_replacement_requires_target_reset_and_fingerprints_stay_disk_only() {
        let a = target("groq"); let mut b = a.clone(); b.id = "other-account".into();
        let mut campaign = Campaign::default();
        assert!(campaign.bind_credential(&a, "account-A-private-key"));
        assert!(campaign.bind_credential(&b, "other-private-key"));
        campaign.merge(&jobs(&a, None, &[]).unwrap()).unwrap();
        campaign.merge(&jobs(&b, None, &[]).unwrap()).unwrap();
        campaign.entries[0].status = Status::Success;
        let bytes = campaign.to_bytes().unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("private-key"));
        let mut recovered = Campaign::from_bytes(&bytes).unwrap();
        assert!(recovered.bind_credential(&a, "account-A-private-key"));
        assert!(!recovered.bind_credential(&a, "account-B-private-key"));
        assert!(recovered.bind_credential(&b, "other-private-key"));
        let (next, skipped) = recovered.available_candidates(false, &[b.clone()]);
        assert_eq!(next.len(), 2); assert_eq!(skipped, 1);
        let ui = serde_json::to_string(&recovered).unwrap();
        for forbidden in ["credentials", "fingerprints", "plan_id", "private-key"] { assert!(!ui.contains(forbidden)); }
        let mut session = crate::testing::Session::default(); session.campaign = Some(recovered.clone());
        assert!(!serde_json::to_string(&session.snapshot()).unwrap().contains("fingerprints"));
        recovered.reset_target(0).unwrap();
        assert!(recovered.entries.iter().all(|e| e.job.target.id == b.id));
        assert!(recovered.bind_credential(&a, "account-B-private-key"));
        recovered.merge(&jobs(&a, None, &[]).unwrap()).unwrap();
        assert!(recovered.entries.iter().filter(|e| e.job.target.id == a.id).all(|e| e.status == Status::Queued));
        // Older saved progress must not silently become progress for today's key.
        let mut legacy = Campaign::from_bytes(ui.as_bytes()).unwrap();
        assert!(!legacy.bind_credential(&a, "account-A-private-key"));
    }

    #[test]
    fn sample_binding_uses_recording_and_process_identity_not_result_id() {
        let mut campaign = Campaign::default();
        campaign.bind_sample(7, 3, "process-one", false).unwrap();
        campaign.merge(&plan().jobs).unwrap();
        campaign.bind_sample(9, 3, "process-one", false).unwrap();
        assert_eq!(campaign.sample_group, 1); assert_eq!(campaign.source_test_id, Some(9));
        assert!(campaign.bind_sample(9, 4, "process-one", false).is_err());
        assert!(campaign.bind_sample(9, 3, "process-two", false).is_err());
        let mut restored = Campaign::from_bytes(&campaign.to_bytes().unwrap()).unwrap();
        assert_eq!(restored.recording_id, None);
        assert!(restored.bind_sample(9, 3, "process-one", false).is_err());
    }
    #[test]
    fn campaign_batches_merge_and_restart_without_duplicate_requests_or_audio_authority() {
        let candidates = jobs(&target("openrouter"), None, &(0..137).map(|i| format!("model-{i:03}")).collect::<Vec<_>>()).unwrap();
        let mut campaign = Campaign::default();
        campaign.bind_sample(1, 1, "session", false).unwrap(); campaign.merge(&candidates).unwrap();
        let mut seen = std::collections::HashSet::new();
        for count in [64, 64, 9] {
            let mut p = plan(); p.jobs = campaign.candidates(false); assert_eq!(p.jobs.len(), count);
            let mut run = Run::new(p);
            run.execute(&audio(), &CancellationToken::default(), |job, bytes, _| {
                assert_eq!(bytes, &audio().wav); assert!(seen.insert(job.model.clone())); Ok("private transcript".into())
            }, |run| campaign.observe(run));
            campaign.merge(&candidates).unwrap();
        }
        assert_eq!(seen.len(), 137); assert!(campaign.candidates(false).is_empty()); assert!(campaign.candidates(true).is_empty());
        let bytes = campaign.to_bytes().unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("private transcript"));
        let mut restored = Campaign::from_bytes(&bytes).unwrap();
        assert_eq!(restored.source_test_id, None); assert!(restored.bind_sample(1, 1, "new-session", false).is_err());
        restored.bind_sample(1, 1, "new-session", true).unwrap(); assert_eq!(restored.sample_group, 2);
        assert!(restored.candidates(false).is_empty());
        let mut new = candidates[0].clone(); new.target.base_url = "https://different.example/v1".into();
        restored.merge(&[new.clone()]).unwrap(); assert_eq!(restored.candidates(false)[0].target.base_url, new.target.base_url);
        new.target.id = "other-account".into(); restored.merge(&[new]).unwrap(); assert_eq!(restored.candidates(false).len(), 2);
    }

    #[test]
    fn campaign_cancellation_failures_and_interrupted_attempts_require_explicit_retry() {
        let mut campaign = Campaign::default(); campaign.bind_sample(1, 1, "session", false).unwrap(); campaign.merge(&plan().jobs).unwrap();
        let mut run = Run::new(plan()); let cancel = CancellationToken::default();
        run.execute(&audio(), &cancel, |_, _, token| { token.cancel(); Err("private failure".into()) }, |run| campaign.observe(run));
        assert_eq!(campaign.entries[0].status, Status::Cancelled);
        assert_eq!(campaign.entries[1].status, Status::Queued);
        assert_eq!(campaign.candidates(false).len(), 1); assert_eq!(campaign.candidates(true).len(), 1);
        let mut retry = plan(); retry.jobs = campaign.candidates(true);
        Run::new(retry).execute(&audio(), &CancellationToken::default(), |_, _, _| Err("safe failure".into()), |run| campaign.observe(run));
        assert_eq!(campaign.entries[0].status, Status::Error);
        let attempted = campaign.entries[0].job.clone(); campaign.begin_attempt(&attempted);
        let restored = Campaign::from_bytes(&campaign.to_bytes().unwrap()).unwrap();
        assert_eq!(restored.candidates(false).len(), 1); assert_eq!(restored.candidates(true).len(), 1);
        let mut cancelled = Run::new(plan()); let token = CancellationToken::default(); token.cancel();
        cancelled.execute(&audio(), &token, |_, _, _| panic!("unstarted request"), |_| {});
        let mut pending = Campaign::default(); pending.merge(&plan().jobs).unwrap(); pending.observe(&cancelled);
        assert_eq!(pending.candidates(false).len(), 2);
        let mut stopped_before_adapter = Run::new(plan()); let token = CancellationToken::default();
        stopped_before_adapter.execute(&audio(), &token, |_, _, _| panic!("storage failure must prevent upload"), |run| {
            pending.observe(run); token.cancel();
        });
        assert_eq!(pending.candidates(false).len(), 2);
        let mut failed_retry = Run::new(plan());
        let previous = restored.entries[0].status.clone();
        let mut restored = restored;
        failed_retry.execute(&audio(), &token, |_, _, _| panic!("cancelled retry ran"), |run| restored.observe(run));
        assert_eq!(restored.entries[0].status, previous, "unstarted retry must not reset previous attempts to pending");
        assert!(Campaign::from_bytes(b"invalid").is_err());
    }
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
