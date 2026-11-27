//! Isolated test recordings and explicitly saved, encrypted comparison tables.
//! This module has no text delivery or ordinary history path.

use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use amber_core::engine::CancellationToken;
use amber_core::settings::{EngineKind, Settings};
use amber_core::testing::{Phase, Recording, Result as TestResult, Session, TableChange, TableTransaction, Tables};
use tauri::{AppHandle, Emitter, Manager};

use crate::capture::{self, Recorder};
use crate::state::Core;

#[derive(Default)]
struct Inner {
    session: Session,
    cancel: CancellationToken,
    stop: Option<mpsc::Sender<()>>,
    benchmark_plan: Option<(amber_core::benchmark::Plan, amber_core::benchmark::CredentialBindings)>,
    benchmark_revision: u64,
    campaign_loaded: bool,
}

pub struct Testing(Mutex<Inner>, PathBuf, String);

impl Testing {
    pub fn new(path: PathBuf) -> Self {
        crate::secrets::register(&path);
        crate::secrets::register(&path.with_file_name("benchmark-progress.enc"));
        let mut inner = Inner::default();
        inner.session.table_storage_path = Some(path.to_string_lossy().into_owned());
        Self(Mutex::new(inner), path, amber_core::api::new_key())
    }

    pub fn snapshot(&self) -> Session { self.0.lock().unwrap().session.snapshot() }

    fn campaign_path(&self) -> PathBuf { self.1.with_file_name("benchmark-progress.enc") }

    fn load_campaign(&self, inner: &mut Inner) -> Result<(), String> {
        if inner.campaign_loaded { return Ok(()); }
        let result = crate::secrets::read_encrypted_bounded(&self.campaign_path(), b"benchmark-progress")
            .and_then(|plain| plain.map(|plain| {
                #[cfg(target_os = "linux")]
                let plain = zeroize::Zeroizing::new(plain);
                amber_core::benchmark::Campaign::from_bytes(&plain)
            }).transpose());
        match result {
            Ok(campaign) => { inner.session.campaign = campaign; inner.campaign_loaded = true; inner.session.campaign_storage_error = None; Ok(()) }
            Err(error) => { inner.session.campaign_storage_error = Some(error.clone()); Err(error) }
        }
    }

    fn save_campaign(&self, inner: &mut Inner) -> Result<(), String> {
        let result = (|| {
            let plain = inner.session.campaign.clone().unwrap_or_default().to_bytes()?;
            #[cfg(target_os = "linux")]
            let plain = zeroize::Zeroizing::new(plain);
            if plain.len() > 8 * 1024 * 1024 { return Err("Saved progress exceeds the storage limit".into()); }
            crate::secrets::write_encrypted(&self.campaign_path(), &plain, b"benchmark-progress")
        })();
        inner.session.campaign_storage_error = result.as_ref().err().cloned();
        result
    }

    fn clear_benchmark(&self) -> Result<Session, String> {
        let mut inner = self.0.lock().unwrap();
        inner.session.clear_benchmark()?;
        inner.benchmark_plan = None;
        inner.benchmark_revision += 1;
        Ok(inner.session.snapshot())
    }

    fn prepare(&self, change: TableChange) -> Result<(TableTransaction, Session), String> {
        let mut inner = self.0.lock().unwrap();
        let transaction = inner.session.prepare_tables(change)?;
        Ok((transaction, inner.session.snapshot()))
    }

    fn finish(&self, outcome: Result<TableTransaction, String>) -> (Result<(), String>, Session) {
        let mut inner = self.0.lock().unwrap();
        let result = inner.session.finish_tables(outcome);
        (result, inner.session.snapshot())
    }
}

fn emit(app: &AppHandle, session: Session) {
    let _ = app.emit_to(crate::bubble::SETTINGS, "testing-state", session);
}

trait TableStore {
    fn read(&self) -> Result<Option<Vec<u8>>, String>;
    fn write(&self, plain: &[u8]) -> Result<(), String>;
}

struct EncryptedTables(PathBuf);

impl TableStore for EncryptedTables {
    fn read(&self) -> Result<Option<Vec<u8>>, String> {
        crate::secrets::read_encrypted_bounded(&self.0, crate::secrets::TESTING_TABLES)
    }
    fn write(&self, plain: &[u8]) -> Result<(), String> {
        crate::secrets::write_encrypted(&self.0, plain, crate::secrets::TESTING_TABLES)
    }
}

fn store_transaction(transaction: TableTransaction, reload: bool, store: &impl TableStore) -> Result<TableTransaction, String> {
    if reload {
        let tables = match store.read()? {
            Some(plain) => {
                #[cfg(target_os = "linux")]
                let plain = zeroize::Zeroizing::new(plain);
                Tables::from_bytes(&plain)?
            }
            None => return transaction.restore_missing(),
        };
        transaction.restore(tables)
    } else {
        transaction.persist(|plain| store.write(plain))
    }
}

pub async fn change_tables(app: AppHandle, change: TableChange) -> Result<(), String> {
    let reload = matches!(change, TableChange::Reload);
    let (transaction, snapshot) = app.state::<Core>().testing.prepare(change)?;
    emit(&app, snapshot);
    store_tables(app, transaction, reload).await
}

pub fn load_at_start(app: &AppHandle) -> Result<(), String> {
    {
        let core = app.state::<Core>();
        let mut inner = core.testing.0.lock().unwrap();
        let _ = core.testing.load_campaign(&mut inner);
    }
    // Reserve the initial load before any window can start a test, not when the task runs.
    let (transaction, snapshot) = app.state::<Core>().testing.prepare(TableChange::Reload)?;
    emit(app, snapshot);
    let app = app.clone();
    tauri::async_runtime::spawn(async move { let _ = store_tables(app, transaction, true).await; });
    Ok(())
}

async fn store_tables(app: AppHandle, transaction: TableTransaction, reload: bool) -> Result<(), String> {
    let core = app.state::<Core>();
    let store = EncryptedTables(core.testing.1.clone());
    let outcome = tauri::async_runtime::spawn_blocking(move || store_transaction(transaction, reload, &store))
        .await.map_err(|_| "Saved comparison storage worker failed; reload before retrying".to_string()).and_then(|r| r);
    let (result, snapshot) = core.testing.finish(outcome);
    emit(&app, snapshot);
    result
}

pub fn start(app: &AppHandle) -> Result<(), String> {
    begin(app, None)
}

pub fn replay(app: &AppHandle, source_test_id: u64) -> Result<(), String> {
    begin(app, Some(source_test_id))
}

fn benchmark_targets(core: &Core) -> Vec<amber_core::benchmark::Target> {
    use amber_core::{benchmark::{supported, Target}, providers};
    let settings = core.settings();
    let mut targets = Vec::new();
    for provider in providers::ALL {
        if !supported(provider) { continue; }
        let bases = if provider.id == "custom" {
            vec![settings.server.base_url.clone(), settings.cleanup.base_url.clone()]
        } else { vec![provider.base_url.to_string()] };
        for base in bases {
            if providers::check_base_url(&base).is_err() || core.key_for(provider.id, &base).is_none() { continue; }
            let id = format!("{}:{base}", provider.id);
            if targets.iter().any(|t: &Target| t.id == id) { continue; }
            targets.push(Target { id, name: provider.name.into(), provider: provider.id.into(), base_url: base, connection: None });
        }
    }
    for connection in &settings.connections {
        let Ok(c) = connection.normalized() else { continue };
        let Some(provider) = providers::by_id(&c.provider) else { continue };
        if !supported(provider) || core.connection_key(&c).ok().flatten().is_none() { continue; }
        targets.push(Target { id: c.id.clone(), name: c.name.clone(), provider: c.provider.clone(), base_url: c.base_url.clone(), connection: Some(c) });
    }
    targets
}

fn benchmark_key(core: &Core, target: &amber_core::benchmark::Target) -> Result<String, String> {
    let key = if let Some(c) = &target.connection { core.connection_key(c)? }
        else { core.key_for(&target.provider, &target.base_url) };
    key.ok_or_else(|| "A selected credential is no longer configured. Build a new plan.".into())
}

#[tauri::command]
pub fn get_benchmark_targets(app: AppHandle) -> Vec<amber_core::benchmark::Target> {
    benchmark_targets(&app.state::<Core>())
}

#[tauri::command]
pub fn clear_benchmark_results(app: AppHandle) -> Result<(), String> {
    let snapshot = app.state::<Core>().testing.clear_benchmark()?;
    emit(&app, snapshot);
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BenchmarkSelection { target_id: String, manual_models: Vec<String> }

#[tauri::command]
pub async fn plan_benchmark(app: AppHandle, source_test_id: u64, selections: Vec<BenchmarkSelection>, discover: bool, acknowledge_sample: Option<bool>) -> Result<amber_core::benchmark::Plan, String> {
    if selections.is_empty() || selections.len() > 80 || selections.iter().any(|s| s.manual_models.len() > 64) {
        return Err("Select 1-80 configured credentials and at most 64 models per credential".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        use amber_core::{benchmark, connections};
        let core = app.state::<Core>();
        let targets = benchmark_targets(&core);
        let (audio, revision) = {
            let mut inner = core.testing.0.lock().unwrap();
            inner.session.ensure_idle()?;
            let audio = inner.session.recording(source_test_id).ok_or("This sample has expired. Record another test.")?.1;
            inner.benchmark_plan = None;
            inner.benchmark_revision += 1;
            (audio, inner.benchmark_revision)
        };
        let mut plan = benchmark::Plan { id: amber_core::api::new_key(), source_test_id, audio_ms: audio.prepared_audio_ms,
            audio_bytes: audio.wav.len(), jobs: Vec::new(), notices: Vec::new() };
        drop(audio); // Planning must not pin audio beyond the session's retention budget.
        let mut bindings = benchmark::CredentialBindings::new(&plan.id);
        let mut seen = std::collections::HashSet::new();
        for selection in selections {
            if !seen.insert(selection.target_id.clone()) { return Err("Duplicate credential selection".into()); }
            let target = targets.iter().find(|t| t.id == selection.target_id).ok_or("A configured credential changed. Reload the comparison.")?;
            let key = {
                let _credentials = core.credential_guard();
                benchmark_key(&core, target)?
            };
            bindings.bind(&target.id, &key);
            let catalog = if discover {
                let connection = target.connection.clone().unwrap_or(connections::Connection { id: "conn_benchmark".into(),
                    name: target.name.clone(), provider: target.provider.clone(), base_url: target.base_url.clone() });
                match connections::discover(&connection, &key) {
                    Ok(catalog) => {
                        if catalog.truncated { plan.notices.push(format!("{}: catalog truncated; not all models were discovered", target.name)); }
                        Some(catalog)
                    }
                    Err(_) => { plan.notices.push(format!("{}: catalog unavailable; using presets and explicit manual models only", target.name)); None }
                }
            } else { None };
            drop(key);
            let jobs = benchmark::jobs(target, catalog.as_ref(), &selection.manual_models)?;
            if jobs.is_empty() { plan.notices.push(format!("{}: no verified speech models. Add manual IDs only after checking audio compatibility.", target.name)); }
            plan.jobs.extend(jobs);
            if plan.jobs.len() > benchmark::CANDIDATE_LIMIT {
                return Err("More than 4096 candidates. Select fewer credentials or disable discovery and enter manual IDs.".into());
            }
        }
        // Discovery may have awaited HTTP while a credential was edited. Validate every
        // selected account again, then publish atomically with respect to key changes.
        let _credentials = core.credential_guard();
        for target in targets.iter().filter(|t| seen.contains(&t.id)) {
            let key = benchmark_key(&core, target)?;
            bindings.check(&target.id, Some(&key))?;
        }
        let mut inner = core.testing.0.lock().unwrap();
        inner.session.ensure_idle()?;
        if inner.benchmark_revision != revision { return Err("This plan was cleared or superseded. Build a new plan.".into()); }
        let (recording_id, audio) = inner.session.recording(source_test_id).ok_or("This sample expired. Record another test.")?;
        for job in &mut plan.jobs { job.estimate = benchmark::estimate(job, &audio.wav); }
        core.testing.load_campaign(&mut inner)?;
        let mut campaign = inner.session.campaign.clone().unwrap_or_default();
        campaign.bind_sample(source_test_id, recording_id, &core.testing.2, acknowledge_sample.unwrap_or(false))?;
        let mut available = Vec::new();
        for target in targets.iter().filter(|t| seen.contains(&t.id)) {
            if campaign.bind_credential(target, &benchmark_key(&core, target)?) { available.push(target); }
            else { plan.notices.push(format!("{}: credential changed or old progress has no credential binding. Skipped; reset this target's saved progress before using the replacement key. Other targets can continue.", target.name)); }
        }
        plan.jobs.retain(|job| available.iter().any(|t| benchmark::same_target(t, &job.target)));
        campaign.merge(&plan.jobs)?;
        plan.jobs.retain(|job| campaign.entries.iter().any(|e| e.status == benchmark::Status::Queued && e.job.model == job.model && e.job.target.id == job.target.id && e.job.target.provider == job.target.provider && e.job.target.base_url == job.target.base_url));
        inner.session.campaign = Some(campaign);
        let saved = core.testing.save_campaign(&mut inner);
        emit(&app, inner.session.snapshot());
        saved?;
        inner.benchmark_plan = Some((plan.clone(), bindings));
        Ok(plan)
    }).await.map_err(|_| "The comparison planning worker failed".to_string())?
}

#[tauri::command]
pub fn next_benchmark_batch(app: AppHandle, source_test_id: u64, acknowledge_sample: bool, retry: bool) -> Result<amber_core::benchmark::Plan, String> {
    use amber_core::benchmark::{self, CredentialBindings, Plan};
    let core = app.state::<Core>();
    let _credentials = core.credential_guard();
    let targets = benchmark_targets(&core);
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.ensure_idle()?;
    inner.benchmark_plan = None;
    inner.benchmark_revision += 1;
    core.testing.load_campaign(&mut inner)?;
    let (recording_id, audio) = inner.session.recording(source_test_id).ok_or("Record or select a retained sample first")?;
    let mut campaign = inner.session.campaign.clone().ok_or("Build a catalog first")?;
    campaign.bind_sample(source_test_id, recording_id, &core.testing.2, acknowledge_sample)?;
    let mut notices = Vec::new();
    let mut available = Vec::new();
    let mut keys = std::collections::HashMap::new();
    for target in &targets {
        let Ok(key) = benchmark_key(&core, target) else { continue; };
        if campaign.bind_credential(target, &key) {
            available.push(target.clone()); keys.insert(target.id.clone(), key);
        } else {
            notices.push(format!("{}: credential changed or old progress has no credential binding. Skipped; reset this target's saved progress before using the replacement key. Other targets can continue.", target.name));
        }
    }
    let (jobs, skipped) = campaign.available_candidates(retry, &available);
    if skipped > 0 { notices.push(format!("{skipped} matching models skipped because their endpoint or original credential is unavailable. Their progress is unchanged; restore the configuration or explicitly reset the target.")); }
    if jobs.is_empty() { notices.push("No runnable matching candidates remain. No requests will start.".into()); }
    let mut plan = Plan { id: amber_core::api::new_key(), source_test_id, audio_ms: audio.prepared_audio_ms,
        audio_bytes: audio.wav.len(), jobs, notices };
    let mut bindings = CredentialBindings::new(&plan.id);
    for job in &mut plan.jobs {
        let target = available.iter().find(|t| benchmark::same_target(t, &job.target)).ok_or("Queued target unavailable")?;
        job.target = target.clone();
        bindings.bind(&target.id, &keys[&target.id]);
        job.estimate = benchmark::estimate(job, &audio.wav);
    }
    inner.session.campaign = Some(campaign);
    let saved = core.testing.save_campaign(&mut inner);
    emit(&app, inner.session.snapshot());
    saved?;
    inner.benchmark_plan = Some((plan.clone(), bindings));
    Ok(plan)
}

#[tauri::command]
pub fn reset_benchmark_target(app: AppHandle, entry_index: usize) -> Result<(), String> {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.ensure_idle()?;
    core.testing.load_campaign(&mut inner)?;
    inner.benchmark_plan = None;
    inner.benchmark_revision += 1;
    let previous = inner.session.campaign.clone();
    inner.session.campaign.as_mut().ok_or("No saved campaign")?.reset_target(entry_index)?;
    let result = core.testing.save_campaign(&mut inner);
    if result.is_err() { inner.session.campaign = previous; }
    else { inner.session.benchmark = None; }
    emit(&app, inner.session.snapshot());
    result
}

#[tauri::command]
pub fn clear_benchmark_campaign(app: AppHandle) -> Result<(), String> {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.ensure_idle()?;
    crate::secrets::remove_encrypted(&core.testing.campaign_path())?;
    inner.session.campaign = None;
    inner.session.campaign_storage_error = None;
    inner.campaign_loaded = true;
    inner.benchmark_plan = None;
    inner.benchmark_revision += 1;
    inner.session.benchmark = None;
    emit(&app, inner.session.snapshot());
    Ok(())
}

#[tauri::command]
pub fn start_benchmark(app: AppHandle, plan_id: String, selected_jobs: Vec<usize>, confirmed: bool) -> Result<(), String> {
    if !confirmed { return Err("Confirm paid audio uploads before starting".into()); }
    #[cfg(target_os = "linux")]
    if crate::linux_desktop::session_is_blocked() { return Err("Unlock the desktop before starting a comparison.".into()); }
    let core = app.state::<Core>();
    let credentials = core.credential_guard();
    // Resolve identities before taking the Testing mutex (settings writes use that order).
    let settings = core.settings();
    let targets = benchmark_targets(&core);
    let (plan, bindings) = {
        let inner = core.testing.0.lock().unwrap();
        inner.session.ensure_idle()?;
        let (plan, bindings) = inner.benchmark_plan.as_ref().filter(|(p, _)| p.id == plan_id)
            .ok_or("This plan expired. Build a new plan.")?;
        (plan.select(&selected_jobs)?, bindings.clone())
    };
    let mut keys = std::collections::HashMap::new();
    for job in &plan.jobs {
        if !targets.contains(&job.target) { return Err("A selected endpoint or credential changed. Build a new plan.".into()); }
        let key = benchmark_key(&core, &job.target)?;
        bindings.check(&job.target.id, Some(&key))?;
        keys.insert(job.target.id.clone(), key);
    }
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.ensure_idle()?;
    if inner.benchmark_plan.as_ref().is_none_or(|(p, _)| p.id != plan_id) { return Err("This plan expired. Build a new plan.".into()); }
    let (recording_id, audio) = inner.session.recording(plan.source_test_id).ok_or("This sample expired. Build a new plan.")?;
    plan.validate(&audio)?;
    core.testing.save_campaign(&mut inner)?;
    let id = inner.session.allocate_test_id()?;
    crate::dictation::reserve_test(&app)?;
    #[cfg(target_os = "linux")]
    if crate::linux_desktop::session_is_blocked() {
        core.dictation.release_test();
        return Err("Unlock the desktop before starting a comparison.".into());
    }
    let mut result = TestResult::new(id, crate::memory::now_ms(), &settings);
    result.source_test_id = Some(plan.source_test_id);
    result.recording_id = Some(recording_id);
    result.audio_ms = audio.audio_ms;
    result.prepared_audio_ms = audio.prepared_audio_ms;
    if let Err(error) = inner.session.begin(result) { core.dictation.release_test(); return Err(error); }
    inner.session.update(id, Phase::Recognizing);
    let run = amber_core::benchmark::Run::new(plan);
    inner.session.benchmark = Some(run.clone());
    inner.benchmark_plan = None;
    inner.cancel = CancellationToken::default();
    let cancel = inner.cancel.clone();
    let snapshot = inner.session.snapshot();
    drop(inner);
    drop(credentials);
    emit(&app, snapshot);
    let worker_app = app.clone();
    let spawned = std::thread::Builder::new().name("amber-benchmark".into()).spawn(move || {
        let app = worker_app;
        let core = app.state::<Core>();
        let _quiet = crate::diag::silence();
        let mut run = run;
        let options = amber_core::engine::TranscribeOptions::new(&settings.language, &settings.vocabulary);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run.execute(&audio, &cancel, |job, wav, cancel| {
                {
                    let mut inner = core.testing.0.lock().unwrap();
                    if let Some(campaign) = &mut inner.session.campaign { campaign.begin_attempt(job); }
                    if let Err(error) = core.testing.save_campaign(&mut inner) { cancel.cancel(); return Err(error); }
                }
                amber_core::benchmark::transcribe(job, &keys[&job.target.id], wav, &options, cancel)
            }, |run| {
                let mut inner = core.testing.0.lock().unwrap();
                inner.session.benchmark = Some(run.clone());
                if let Some(campaign) = &mut inner.session.campaign { campaign.observe(run); }
                if core.testing.save_campaign(&mut inner).is_err() { cancel.cancel(); }
                inner.session.revision += 1;
                let snapshot = inner.session.snapshot();
                drop(inner);
                emit(&app, snapshot);
            });
        }));
        if outcome.is_err() {
            for row in &mut run.rows {
                if row.status == amber_core::benchmark::Status::Running {
                    row.status = amber_core::benchmark::Status::Error;
                    row.error = Some("Comparison worker failed; no retry was attempted".into());
                }
            }
            run.finished = true;
        }
        let mut inner = core.testing.0.lock().unwrap();
        if let Some(campaign) = &mut inner.session.campaign { campaign.observe(&run); }
        let _ = core.testing.save_campaign(&mut inner);
        inner.session.benchmark = Some(run);
        inner.session.cancel();
        inner.session.settled();
        core.dictation.release_test();
        let snapshot = inner.session.snapshot();
        drop(inner);
        emit(&app, snapshot);
    });
    if spawned.is_err() {
        let mut inner = core.testing.0.lock().unwrap();
        inner.session.benchmark = None;
        inner.session.cancel(); inner.session.settled();
        core.dictation.release_test();
        let snapshot = inner.session.snapshot(); drop(inner); emit(&app, snapshot);
        return Err("Could not start comparison worker".into());
    }
    Ok(())
}

fn begin(app: &AppHandle, source_test_id: Option<u64>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if crate::linux_desktop::session_is_blocked() { return Err("Unlock the desktop before recording a test.".into()); }
    let core = app.state::<Core>();
    let credentials = core.credential_guard();
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.ensure_idle()?;
    let source = source_test_id.map(|id| inner.session.recording(id)
        .ok_or_else(|| "This recording is no longer retained. Record a new comparison.".to_string())).transpose()?;
    let settings = core.settings();
    if settings.engine == EngineKind::Server && settings.server.model.trim().is_empty() {
        return Err("Choose a specific recognition model in Engine before comparing test recordings.".into());
    }
    let id = inner.session.allocate_test_id()?;
    crate::dictation::reserve_test(app)?;
    #[cfg(target_os = "linux")]
    if crate::linux_desktop::session_is_blocked() {
        core.dictation.release_test();
        return Err("Unlock the desktop before recording a test.".into());
    }
    let mut result = TestResult::new(id, crate::memory::now_ms(), &settings);
    result.source_test_id = source_test_id;
    result.recording_id = source.as_ref().map(|(id, _)| *id);
    inner.cancel = CancellationToken::default();
    let cancel = inner.cancel.clone();
    let (stop, receiver) = mpsc::channel();
    inner.stop = source.is_none().then_some(stop);
    if let Err(error) = inner.session.begin(result.clone()) {
        core.dictation.release_test();
        return Err(error);
    }
    if source.is_some() { inner.session.update(result.id, Phase::Recognizing); }
    let snapshot = inner.session.snapshot();
    drop(inner);
    drop(credentials);
    emit(app, snapshot);

    let worker_app = app.clone();
    let spawned = std::thread::Builder::new().name("amber-testing".into()).spawn(move || {
        let app = worker_app;
        let _quiet = crate::diag::silence();
        let core = app.state::<Core>();
        let mut result = result;
        let mut audio = source.map(|(_, recording)| recording);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if audio.is_none() {
                // Close an existing meter outside its mutex; replay never opens a microphone.
                let meter = core.mic_test.lock().unwrap().take();
                drop(meter);
                audio = Some(record(&app, &settings, &mut result, receiver, &cancel)?);
            }
            recognize(&app, &settings, &mut result, audio.as_ref().unwrap(), &cancel)
        })).unwrap_or_else(|_| Err("The test worker failed unexpectedly.".into()));
        let mut inner = core.testing.0.lock().unwrap();
        if !cancel.is_cancelled() {
            result.error = outcome.err();
            inner.session.complete(result, audio);
        }
        inner.stop = None;
        inner.session.settled();
        // Keep the reservation until capture and native inference have actually returned.
        core.dictation.release_test();
        let snapshot = inner.session.snapshot();
        drop(inner);
        emit(&app, snapshot);
    });
    if let Err(e) = spawned {
        let mut inner = core.testing.0.lock().unwrap();
        inner.session.cancel();
        inner.session.settled();
        inner.stop = None;
        core.dictation.release_test();
        let snapshot = inner.session.snapshot();
        drop(inner);
        emit(app, snapshot);
        return Err(format!("Could not start the test worker: {e}"));
    }
    Ok(())
}

fn record(app: &AppHandle, settings: &Settings, result: &mut TestResult, stop: mpsc::Receiver<()>, cancel: &CancellationToken) -> Result<Arc<Recording>, String> {
    cancel.check().map_err(|e| e.message)?;
    let recorder = Recorder::start(&settings.microphone, |_| {})?;
    result.microphone = Some(recorder.device.clone());
    result.microphone_fallback = recorder.fell_back;
    // Stop/cancel during microphone opening is queued. A forgotten test has the same hard cap.
    let _ = stop.recv_timeout(Duration::from_secs(capture::MAX_SECONDS as u64));
    cancel.check().map_err(|e| e.message)?;
    let recording = recorder.finish();
    result.interrupted = recording.interrupted;
    result.audio_ms = recording.samples.len() as u64 * 1000 / recording.rate.max(1) as u64;
    if !advance(app, result.id, Phase::Recognizing) { return Err("Test cancelled.".into()); }
    if recording.interrupted && recording.samples.is_empty() {
        return Err("The microphone stopped delivering sound.".into());
    }
    let prepared = amber_core::audio::prepare(&recording.samples, recording.rate)
        .map_err(|_| "Nothing heard - is the right microphone selected?".to_string())?;
    Ok(Arc::new(Recording { wav: prepared.wav, audio_ms: result.audio_ms, prepared_audio_ms: prepared.spoken_ms,
        microphone: result.microphone.clone(), microphone_fallback: result.microphone_fallback, interrupted: result.interrupted }))
}

fn recognize(app: &AppHandle, settings: &Settings, result: &mut TestResult, audio: &Recording, cancel: &CancellationToken) -> Result<(), String> {
    cancel.check().map_err(|e| e.message)?;
    result.microphone = audio.microphone.clone();
    result.microphone_fallback = audio.microphone_fallback;
    result.interrupted = audio.interrupted;
    result.audio_ms = audio.audio_ms;
    result.prepared_audio_ms = audio.prepared_audio_ms;
    if !advance(app, result.id, Phase::Recognizing) { return Err("Test cancelled.".into()); }
    result.raw = crate::dictation::recognize_for_test(app, settings, &audio.wav, result, cancel)?;
    cancel.check().map_err(|e| e.message)?;
    if !advance(app, result.id, Phase::Cleaning) { return Err("Test cancelled.".into()); }
    crate::llm::tidy_for_test(app, settings, result, cancel);
    cancel.check().map_err(|e| e.message)?;
    if result.text.is_empty() { return Err("Nothing recognized.".into()); }
    Ok(())
}

fn advance(app: &AppHandle, id: u64, phase: Phase) -> bool {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    let updated = inner.session.update(id, phase);
    let snapshot = updated.then(|| inner.session.snapshot());
    drop(inner);
    if let Some(snapshot) = snapshot { emit(app, snapshot); }
    updated
}

pub fn stop(app: &AppHandle, id: u64) -> Result<(), String> {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    if inner.session.phase != Phase::Recording || inner.session.active.as_ref().is_none_or(|r| r.id != id) {
        return Err("This test is no longer recording.".into());
    }
    if let Some(stop) = inner.stop.take() { let _ = stop.send(()); }
    inner.session.update(id, Phase::Recognizing);
    let snapshot = inner.session.snapshot();
    drop(inner);
    emit(app, snapshot);
    Ok(())
}

pub fn cancel(app: &AppHandle) {
    cancel_session(app, None);
}

pub fn cancel_session(app: &AppHandle, id: Option<u64>) {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    if id.is_some_and(|id| inner.session.active.as_ref().is_none_or(|r| r.id != id)) { return; }
    inner.cancel.cancel();
    inner.session.cancel();
    if let Some(stop) = inner.stop.take() { let _ = stop.send(()); }
    let snapshot = inner.session.snapshot();
    drop(inner);
    emit(app, snapshot);
}

pub fn clear(app: &AppHandle, id: Option<u64>) -> Result<(), String> {
    let core = app.state::<Core>();
    let mut inner = core.testing.0.lock().unwrap();
    inner.session.clear(id)?;
    let snapshot = inner.session.snapshot();
    drop(inner);
    emit(app, snapshot);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    // This boundary deliberately never constructs Core or accesses Secret Service/DPAPI.
    #[derive(Default)]
    struct Store {
        data: Mutex<Option<Vec<u8>>>,
        fail_read: AtomicBool,
        fail_write: AtomicBool,
        fail_after_write: AtomicBool,
        writes: AtomicUsize,
    }

    impl TableStore for Store {
        fn read(&self) -> Result<Option<Vec<u8>>, String> {
            if self.fail_read.load(Ordering::SeqCst) { return Err("Mock wallet locked".into()); }
            Ok(self.data.lock().unwrap().clone())
        }
        fn write(&self, plain: &[u8]) -> Result<(), String> {
            if self.fail_write.load(Ordering::SeqCst) { return Err("Mock encrypted write failed".into()); }
            *self.data.lock().unwrap() = Some(plain.to_vec());
            self.writes.fetch_add(1, Ordering::SeqCst);
            if self.fail_after_write.load(Ordering::SeqCst) { return Err("Mock write durability could not be confirmed".into()); }
            Ok(())
        }
    }

    fn testing() -> Testing { Testing(Mutex::new(Inner::default()), PathBuf::new(), amber_core::api::new_key()) }

    #[test]
    fn clear_comparison_discards_pending_credentials_and_invalidates_inflight_planning() {
        use amber_core::benchmark::{CredentialBindings, Plan, Run};
        let testing = testing();
        let plan = Plan { id: "pending".into(), source_test_id: 1, audio_ms: 1000, audio_bytes: 4, jobs: vec![], notices: vec![] };
        let mut bindings = CredentialBindings::new(&plan.id);
        bindings.bind("groq", "private-key");
        {
            let mut inner = testing.0.lock().unwrap();
            inner.benchmark_plan = Some((plan.clone(), bindings));
            inner.benchmark_revision = 7;
            let mut run = Run::new(plan);
            run.finished = true;
            inner.session.benchmark = Some(run);
            inner.session.begin(TestResult::new(1, 0, &Settings::default())).unwrap();
        }
        let pending_snapshot = serde_json::to_string(&testing.snapshot()).unwrap();
        for forbidden in ["private-key", "fingerprints", "bindings", "benchmarkPlan"] { assert!(!pending_snapshot.contains(forbidden)); }
        assert!(testing.clear_benchmark().is_err());
        {
            let mut inner = testing.0.lock().unwrap();
            assert!(inner.benchmark_plan.is_some());
            assert_eq!(inner.benchmark_revision, 7);
            inner.session.cancel(); inner.session.settled();
        }
        let snapshot = testing.clear_benchmark().unwrap();
        assert!(snapshot.benchmark.is_none());
        let inner = testing.0.lock().unwrap();
        assert!(inner.benchmark_plan.is_none());
        assert_eq!(inner.benchmark_revision, 8, "an earlier planning worker cannot republish its plan");
        let json = serde_json::to_string(&snapshot).unwrap();
        for forbidden in ["private-key", "fingerprints", "bindings", "pending"] { assert!(!json.contains(forbidden)); }
    }

    fn change(testing: &Testing, store: &impl TableStore, change: TableChange) -> Result<(), String> {
        let reload = matches!(change, TableChange::Reload);
        let (transaction, _) = testing.prepare(change)?;
        testing.finish(store_transaction(transaction, reload, store)).0
    }

    fn add(testing: &Testing) -> u64 {
        let mut inner = testing.0.lock().unwrap();
        let id = inner.session.allocate_test_id().unwrap();
        let mut result = TestResult::new(id, 100, &Settings::default());
        result.raw = "Mock uncleaned transcript".into();
        result.text = "Mock cleaned transcript.".into();
        inner.session.begin(result.clone()).unwrap();
        inner.session.complete(result, Some(Arc::new(Recording { wav: vec![7; 16], audio_ms: 1,
            prepared_audio_ms: 1, microphone: None, microphone_fallback: false, interrupted: false })));
        id
    }

    fn save(name: &str) -> TableChange { TableChange::Save { name: name.into(), at: 200 } }

    #[test]
    fn missing_reload_keeps_rows_blocks_writes_and_recovers_when_archive_returns() {
        let store = Store::default();
        let live = testing();
        change(&live, &store, TableChange::Reload).unwrap();
        add(&live);
        change(&live, &store, save("Saved")).unwrap();
        add(&live);
        let before = live.snapshot();
        let original = store.data.lock().unwrap().take();
        for _ in 0..2 {
            assert!(change(&live, &store, TableChange::Reload).unwrap_err().contains("archive is missing"));
            assert!(change(&live, &store, save("Blocked")).is_err());
            assert!(change(&live, &store, TableChange::Delete(1)).is_err());
            let after = live.snapshot();
            assert_eq!(serde_json::to_value(&after.saved_tables).unwrap(), serde_json::to_value(&before.saved_tables).unwrap());
            assert_eq!(serde_json::to_value(&after.results).unwrap(), serde_json::to_value(&before.results).unwrap());
            assert!(!after.table_busy);
            assert!(after.table_storage_error.is_some());
            assert!(store.data.lock().unwrap().is_none());
            assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        }
        *store.data.lock().unwrap() = original;
        change(&live, &store, TableChange::Reload).unwrap();
        assert!(live.snapshot().table_storage_error.is_none());
        assert_eq!(serde_json::to_value(&live.snapshot().results).unwrap(), serde_json::to_value(&before.results).unwrap());
        assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        change(&live, &store, save("Recovered")).unwrap();
        assert_eq!(live.snapshot().saved_tables.len(), 2);
    }

    #[test]
    fn repeated_restarts_preserve_all_ten_tables_and_limit_rejection_writes_nothing() {
        let store = Store::default();
        for count in 1..=10 {
            let live = testing();
            change(&live, &store, TableChange::Reload).unwrap();
            assert_eq!(live.snapshot().saved_tables.len(), count - 1);
            add(&live);
            change(&live, &store, save(&format!("Table {count}"))).unwrap();
            assert_eq!(live.snapshot().saved_tables.len(), count);
        }
        let original = store.data.lock().unwrap().clone();
        for _ in 0..3 {
            let live = testing();
            change(&live, &store, TableChange::Reload).unwrap();
            let before = live.snapshot();
            assert_eq!(before.saved_tables.iter().map(|table| table.id).collect::<Vec<_>>(), (1..=10).rev().collect::<Vec<_>>());
            let current = add(&live);
            assert!(change(&live, &store, save("Over limit")).unwrap_err().contains("limit reached"));
            assert_eq!(serde_json::to_value(&live.snapshot().saved_tables).unwrap(), serde_json::to_value(&before.saved_tables).unwrap());
            assert_eq!(live.snapshot().results[0].id, current);
            assert_eq!(*store.data.lock().unwrap(), original);
            assert_eq!(store.writes.load(Ordering::SeqCst), 10);
        }
    }

    #[test]
    fn explicit_save_is_the_only_recording_persistence_and_restart_has_no_audio() {
        let store = Store::default();
        let live = testing();
        change(&live, &store, TableChange::Reload).unwrap();
        add(&live);
        assert!(store.data.lock().unwrap().is_none());
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
        change(&live, &store, save("Comparison")).unwrap();
        assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        assert!(live.snapshot().results.is_empty());
        assert!(live.snapshot().saved_tables[0].results[0].can_replay);
        let restarted = testing();
        change(&restarted, &store, TableChange::Reload).unwrap();
        let snapshot = restarted.snapshot();
        assert_eq!(snapshot.saved_tables[0].results[0].text, "Mock cleaned transcript.");
        assert!(!snapshot.saved_tables[0].results[0].can_replay);
        assert_eq!((snapshot.audio_bytes, snapshot.recording_count), (0, 0));
        assert_eq!(store.writes.load(Ordering::SeqCst), 1, "loading must not rewrite an archive");
    }

    #[test]
    fn unreadable_archives_block_writes_and_late_retry_does_not_rebind_audio() {
        let store = Store::default();
        let previous = testing();
        change(&previous, &store, TableChange::Reload).unwrap();
        add(&previous);
        change(&previous, &store, save("Old table")).unwrap();
        let original = store.data.lock().unwrap().clone();
        store.fail_read.store(true, Ordering::SeqCst);
        let live = testing();
        assert!(change(&live, &store, TableChange::Reload).is_err());
        let current = add(&live);
        assert_eq!(current, 1);
        assert!(change(&live, &store, save("Must not overwrite")).is_err());
        assert!(change(&live, &store, TableChange::Delete(1)).is_err());
        assert_eq!(*store.data.lock().unwrap(), original);
        assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        assert!(live.snapshot().table_storage_error.is_some());
        store.fail_read.store(false, Ordering::SeqCst);
        change(&live, &store, TableChange::Reload).unwrap();
        let snapshot = live.snapshot();
        assert!(snapshot.table_storage_error.is_none());
        assert_eq!(snapshot.results[0].id, current);
        assert_ne!(snapshot.saved_tables[0].results[0].id, current);
        assert!(!snapshot.saved_tables[0].results[0].can_replay);
        assert!(snapshot.results[0].can_replay);
    }

    #[test]
    fn save_delete_and_parse_failures_preserve_existing_state_and_file() {
        let store = Store::default();
        let live = testing();
        change(&live, &store, TableChange::Reload).unwrap();
        add(&live);
        change(&live, &store, save("Saved")).unwrap();
        let original = store.data.lock().unwrap().clone();
        let id = add(&live);
        store.fail_write.store(true, Ordering::SeqCst);
        assert!(change(&live, &store, save("Failed save")).is_err());
        assert_eq!(live.snapshot().results[0].id, id);
        assert_eq!(live.snapshot().saved_tables.len(), 1);
        assert_eq!(*store.data.lock().unwrap(), original);
        assert!(!live.snapshot().table_busy);
        change(&live, &store, TableChange::Reload).unwrap();
        assert!(change(&live, &store, TableChange::Delete(1)).is_err());
        assert_eq!(live.snapshot().saved_tables.len(), 1);
        assert_eq!(*store.data.lock().unwrap(), original);
        *store.data.lock().unwrap() = Some(b"not a valid archive: private mock transcript".to_vec());
        let error = change(&live, &store, TableChange::Reload).unwrap_err();
        assert!(!error.contains("private mock transcript"));
        store.fail_write.store(false, Ordering::SeqCst);
        assert!(change(&live, &store, save("Blocked")).is_err());
        assert!(change(&live, &store, TableChange::Delete(1)).is_err());
        assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        assert_eq!(live.snapshot().saved_tables.len(), 1);
        *store.data.lock().unwrap() = original;
        change(&live, &store, TableChange::Reload).unwrap();
        change(&live, &store, TableChange::Delete(1)).unwrap();
        assert!(live.snapshot().saved_tables.is_empty());
        let restarted = testing();
        change(&restarted, &store, TableChange::Reload).unwrap();
        assert!(restarted.snapshot().saved_tables.is_empty());
        add(&restarted);
        change(&restarted, &store, save("Next")).unwrap();
        assert_eq!(restarted.snapshot().saved_tables[0].id, 2);
    }

    #[test]
    fn slow_storage_never_holds_the_testing_mutex_and_busy_blocks_competing_changes() {
        struct SlowStore {
            store: Store,
            started: mpsc::Sender<()>,
            resume: Mutex<mpsc::Receiver<()>>,
        }
        impl TableStore for SlowStore {
            fn read(&self) -> Result<Option<Vec<u8>>, String> { self.store.read() }
            fn write(&self, plain: &[u8]) -> Result<(), String> {
                self.started.send(()).unwrap();
                self.resume.lock().unwrap().recv_timeout(Duration::from_secs(5)).unwrap();
                self.store.write(plain)
            }
        }
        let (started, worker_started) = mpsc::channel();
        let (resume, worker_resume) = mpsc::channel();
        let store = SlowStore { store: Store::default(), started, resume: Mutex::new(worker_resume) };
        let live = testing();
        change(&live, &store, TableChange::Reload).unwrap();
        add(&live);
        let (transaction, before) = live.prepare(save("Slow save")).unwrap();
        assert!(before.table_busy);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| live.finish(store_transaction(transaction, false, &store)));
            worker_started.recv_timeout(Duration::from_secs(5)).unwrap();
            {
                let mut inner = live.0.try_lock().expect("wallet I/O must not hold the Testing mutex");
                assert!(inner.session.clear(None).is_err());
                assert!(inner.session.begin(TestResult::new(99, 0, &Settings::default())).is_err());
            }
            assert!(live.snapshot().table_busy);
            assert_eq!(live.snapshot().results.len(), 1);
            assert!(live.prepare(TableChange::Reload).is_err());
            assert!(live.prepare(TableChange::Delete(1)).is_err());
            resume.send(()).unwrap();
            let (result, after) = worker.join().unwrap();
            result.unwrap();
            assert!(!after.table_busy);
            assert!(after.results.is_empty());
            assert_eq!(after.saved_tables.len(), 1);
            assert!(after.revision > before.revision);
        });
    }

    #[test]
    fn unconfirmed_write_preserves_current_and_requires_reload_before_any_further_write() {
        let store = Store::default();
        let live = testing();
        change(&live, &store, TableChange::Reload).unwrap();
        let current = add(&live);
        store.fail_after_write.store(true, Ordering::SeqCst);
        assert!(change(&live, &store, save("Unconfirmed")).is_err());
        assert_eq!(live.snapshot().results[0].id, current);
        assert!(live.snapshot().saved_tables.is_empty());
        assert!(change(&live, &store, save("Blocked")).is_err());
        assert_eq!(store.writes.load(Ordering::SeqCst), 1);
        store.fail_after_write.store(false, Ordering::SeqCst);
        change(&live, &store, TableChange::Reload).unwrap();
        let snapshot = live.snapshot();
        assert_eq!(snapshot.saved_tables.len(), 1);
        assert_ne!(snapshot.saved_tables[0].results[0].id, current);
        assert!(!snapshot.saved_tables[0].results[0].can_replay);
        assert!(snapshot.results[0].can_replay);
        change(&live, &store, save("Confirmed")).unwrap();
        assert_eq!(live.snapshot().saved_tables[0].id, 2);
        assert!(live.snapshot().saved_tables[0].results[0].can_replay);
        let restarted = testing();
        change(&restarted, &store, TableChange::Reload).unwrap();
        assert_eq!(restarted.snapshot().saved_tables.len(), 2);
    }

    #[test]
    fn testing_snapshot_blocks_provider_and_connection_key_rotation_until_settled() {
        let root = std::env::temp_dir().join(format!("amber-credential-guard-test-{}", amber_core::api::new_key()));
        let core = Core::new(crate::state::Paths { settings: root.join("settings.json"), secrets: root.join("secrets.bin"),
            logs: root.join("logs"), layout: amber_core::local::Layout { root } });
        let connection = amber_core::connections::Connection { id: "conn_test".into(), name: "Test".into(),
            provider: "groq".into(), base_url: String::new() };
        {
            let _credentials = core.credential_guard();
            let mut inner = core.testing.0.lock().unwrap();
            inner.session.begin(TestResult::new(1, 0, &core.settings())).unwrap();
        }
        for phase in [Phase::Recording, Phase::Recognizing, Phase::Cleaning, Phase::Cancelling] {
            {
                let mut inner = core.testing.0.lock().unwrap();
                if phase == Phase::Cancelling { inner.session.cancel(); } else { inner.session.update(1, phase); }
            }
            assert!(core.set_key_for("groq", None, Some("must-not-save".into())).unwrap_err().contains("active test"));
            assert!(core.set_connection_key(&connection, Some("must-not-save".into())).unwrap_err().contains("active test"));
            assert!(core.key("groq").is_none());
        }
        core.testing.0.lock().unwrap().session.settled();
        assert!(core.testing.snapshot().ensure_idle().is_ok());
        assert!(!core.paths.secrets.exists(), "the guard must reject before touching encrypted storage");
    }
}
