import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { BenchmarkJob, BenchmarkPlan, BenchmarkRun, BenchmarkTarget, TestingState } from "../../shared/types";

function Estimate({ job }: { job: BenchmarkJob }) {
  const e = job.estimate;
  return e ? <><span>Estimated ${e.usd.toFixed(6)} USD</span><details><summary>Estimate basis</summary><small>
    ${e.usdPerHour}/hour; {e.wavSeconds.toFixed(3)} s WAV including padding; {e.minimumSeconds} s minimum; {e.billedSeconds.toFixed(3)} s used for estimate.
    Source: {e.source}. Checked {e.checkedAt}. Published standard rate, not live account billing; excludes taxes, discounts and later rate changes.
  </small></details></> : <span>Cost unknown (not zero)</span>;
}

export function BenchmarkCosts({ jobs }: { jobs: BenchmarkJob[] }) {
  const known = jobs.filter((j) => j.estimate !== null);
  const subtotal = known.reduce((sum, j) => sum + j.estimate!.usd, 0);
  return <p className="note">Known-price estimated subtotal: {known.length ? `$${subtotal.toFixed(6)} USD` : "unavailable"} for {known.length} / {jobs.length} requests; {jobs.length - known.length} unknown-price requests.
    {known.length < jobs.length && " Aggregate cost is unknown, not zero."} Estimates are for the planned requests, not actual billing or a spending cap. Each request may be billed, including failed or cancelled requests. Token-priced audio is not estimated from duration.</p>;
}

export function BenchmarkCandidates({ plan, selectedJobs, change, disabled }: {
  plan: BenchmarkPlan; selectedJobs: number[]; change: (indices: number[]) => void; disabled: boolean;
}) {
  return <section>
    <h2>Select models: {selectedJobs.length} / {plan.jobs.length} candidates</h2>
    <p>Select at most 64 requests per run. {plan.jobs.length > 64 ? "This catalog exceeds the run limit; no models were selected automatically. Choose a subset below." : "All candidates are initially selected; uncheck any models you do not want to pay for."}</p>
    {plan.notices.map((notice, i) => <p className="note" key={i}>{notice}</p>)}
    <div className="comparison-toolbar">
      <button className="btn" disabled={disabled || plan.jobs.length > 64} onClick={() => change(plan.jobs.map((_, i) => i))}>Select all candidates</button>
      <button className="btn" disabled={disabled} onClick={() => change([])}>Clear model selection</button>
    </div>
    <ul>{plan.jobs.map((job, i) => <li key={`${job.target.id}/${job.model}`}><label>
      <input type="checkbox" checked={selectedJobs.includes(i)} disabled={disabled || (!selectedJobs.includes(i) && selectedJobs.length >= 64)}
        onChange={(e) => change(e.target.checked ? [...selectedJobs, i].sort((a, b) => a - b) : selectedJobs.filter((index) => index !== i))} />
      {job.target.name} ({job.target.provider}) / {job.model}<small>{job.target.baseUrl}</small>
    </label><Estimate job={job} /></li>)}</ul>
  </section>;
}

export function BenchmarkResults({ run }: { run: BenchmarkRun }) {
  const ranked = run.rows.filter((r) => r.status === "success" && r.ms !== null).sort((a, b) => a.ms! - b.ms!);
  return <section>
    <h2>Comparison results</h2>
    <p role="status">{run.rows.filter((r) => !["queued", "running"].includes(r.status)).length} / {run.rows.length} finished{run.finished ? ". Queue stopped." : ". Running sequentially."}</p>
    <p className="note">Prepared speech before padding: {(run.plan.audioMs / 1000).toFixed(2)} s. Successful requests ranked by wall time, including setup, upload and response (custom endpoints also include catalog negotiation). Real-time factor = wall time / prepared speech duration; lower is faster. One measurement is not an accuracy score or a prediction. Compare transcripts. No actual billing data is available.</p>
    <BenchmarkCosts jobs={run.plan.jobs} />
    <div className="comparison-scroll"><table className="comparison-table">
      <thead><tr><th>Rank / status</th><th>Provider / model</th><th>Wall time</th><th>Real-time factor</th><th>Planned cost estimate</th><th>Transcript / error</th></tr></thead>
      <tbody>{[...ranked, ...run.rows.filter((r) => !ranked.includes(r))].map((row) => <tr key={`${row.job.target.id}/${row.job.model}`}>
        <td>{row.status === "success" ? `#${ranked.indexOf(row) + 1}` : row.status}</td>
        <td>{row.job.target.name} / {row.job.model}<small>{row.job.target.baseUrl}</small></td>
        <td>{row.ms === null ? "N/A" : `${row.ms} ms`}</td>
        <td>{row.realTimeFactor === null ? "N/A" : row.realTimeFactor.toFixed(3)}</td>
        <td><Estimate job={row.job} /></td>
        <td><pre className="benchmark-transcript">{row.transcript || row.error || "No transcript"}</pre></td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

export function BenchmarkConfirmation({ plan, confirmed, setConfirmed, disabled, start }: {
  plan: BenchmarkPlan; confirmed: boolean; setConfirmed: (value: boolean) => void; disabled: boolean; start: () => void;
}) {
  return <section>
    <h2>Upload plan: {plan.jobs.length} / 64 requests</h2>
    <p>Same sample from test #{plan.sourceTestId}: {(plan.audioMs / 1000).toFixed(2)} s before padding, {(plan.audioBytes / 1024).toFixed(1)} KiB WAV. Current language and vocabulary are captured at start. No cleanup, fallback or protocol retries. Active Engine settings are not changed.</p>
    <ul>{plan.jobs.map((job) => <li key={`${job.target.id}/${job.model}`}>{job.target.name} ({job.target.provider}) / {job.model}<br /><small>{job.target.baseUrl}</small><Estimate job={job} /></li>)}</ul>
    <BenchmarkCosts jobs={plan.jobs} />
    <p className="note error">Catalog metadata does not guarantee model access or compatibility. Manual IDs are explicit opt-in: verify the model accepts audio using this adapter's API.</p>
    <label><input type="checkbox" checked={confirmed} disabled={disabled} onChange={(e) => setConfirmed(e.target.checked)} /> I authorize paid uploads of this same audio to every listed endpoint, including across providers. Providers may retain audio; cancellation cannot recall uploads.</label>
    <div className="testing-actions"><button className="btn primary" disabled={disabled || !confirmed || !plan.jobs.length || plan.jobs.length > 64} onClick={start}>Run confirmed comparison</button></div>
  </section>;
}

export function BenchmarkDialog({ state, blocked, close }: { state: TestingState; blocked: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [targets, setTargets] = useState<BenchmarkTarget[]>([]);
  const samples = [...state.results, ...state.savedTables.flatMap((t) => t.results)].filter((r) => r.canReplay);
  const [sample, setSample] = useState(samples.find((r) => state.campaign?.recordingId != null && r.recordingId === state.campaign.recordingId)?.id ?? samples[0]?.id ?? 0);
  const [mode, setMode] = useState("one");
  const [targetId, setTargetId] = useState("");
  const [manual, setManual] = useState<Record<string, string>>({});
  const [discover, setDiscover] = useState(true);
  const [plan, setPlan] = useState<BenchmarkPlan | null>(null);
  const [selectedJobs, setSelectedJobs] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [acknowledgeSample, setAcknowledgeSample] = useState(false);
  const campaign = state.campaign;
  const differentSample = !!campaign?.entries.length && (campaign.recordingId == null || campaign.recordingId !== samples.find((r) => r.id === sample)?.recordingId);
  const active = state.phase !== "idle";
  const disabled = busy || active || blocked;
  const selected = mode === "all" ? targets : targets.filter((t) => t.id === targetId);
  const invalidate = () => { setPlan(null); setSelectedJobs([]); setConfirmed(false); };
  useEffect(() => {
    dialog.current?.showModal();
    let alive = true;
    void invoke<BenchmarkTarget[]>("get_benchmark_targets").then((next) => {
      if (alive) { setTargets(next); setTargetId(next[0]?.id ?? ""); }
    }).catch(() => { if (alive) setError("Could not load configured credentials."); });
    return () => { alive = false; };
  }, []);
  const act = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { await action(); } catch (e) { setError(String(e)); }
    finally { pending.current = false; setBusy(false); }
  };
  return <dialog ref={dialog} className="benchmark-dialog" aria-labelledby="benchmark-title" onCancel={close}>
    <div className="comparison-toolbar"><h1 id="benchmark-title">Compare provider models</h1><button className="btn" onClick={close}>Close</button></div>
    <p>Use one retained recording for every batch. Opening this popup never discovers models or runs inference. Queue, statuses and timings are saved encrypted; audio and transcripts are not saved with progress. Current batch transcripts last until cleared, replaced or app exit. Closing does not cancel a batch.</p>
    <p className="note">Discovery is bounded, includes only known audio-compatible candidates, and may be truncated. The saved queue is limited to 4096 models, not a guarantee of the entire remote catalog. Refresh merges candidates without resetting progress. Estimates apply only to the reviewed batch.</p>
    {state.campaignStorageError && <p className="note error" role="alert">Progress storage failed: {state.campaignStorageError}. Progress is not confirmed saved; requests stop on save failure.</p>}
    {campaign && <section>
      <h2>Saved progress</h2>
      <p>{campaign.entries.length} total / {campaign.entries.filter((e) => e.status !== "queued").length} tried or interrupted / {campaign.entries.filter((e) => e.status === "queued").length} remaining / {state.benchmark?.rows.length ?? 0} current batch</p>
      <p>Sample group {campaign.sampleGroup}. Running entries restored after an interruption have uncertain outcomes and require explicit retry. Failed and cancelled attempts are not selected by Next 64.</p>
      <p>Unavailable endpoints and changed credentials are skipped, not completed. Next 64 reports the skipped count. Replaced keys cannot reuse previous-account progress: reset only that target below, then build its catalog and confirm a new plan. Other targets keep their progress.</p>
      <details><summary>Reset an individual target</summary>{campaign.entries.map((entry, index, entries) => {
        const target = entry.job.target;
        if (entries.slice(0, index).some((e) => e.job.target.id === target.id && e.job.target.provider === target.provider && e.job.target.baseUrl === target.baseUrl)) return null;
        return <button className="btn danger" key={index} disabled={disabled} onClick={() => {
          if (window.confirm(`Clear all saved model progress for ${target.name} at ${target.baseUrl}? Rebuild its catalog to use a replacement credential. Other targets are preserved.`)) void act(async () => {
            await invoke("reset_benchmark_target", { entryIndex: index }); invalidate();
          });
        }}>Reset {target.name} / {target.baseUrl}</button>;
      })}</details>
      <button className="btn" disabled={disabled || !sample || (differentSample && !acknowledgeSample)} onClick={() => void act(async () => {
        invalidate();
        const next = await invoke<BenchmarkPlan>("next_benchmark_batch", { sourceTestId: sample, acknowledgeSample, retry: false });
        setPlan(next); setSelectedJobs(next.jobs.map((_, i) => i)); setAcknowledgeSample(false);
      })}>Next 64 pending models</button>
      <button className="btn" disabled={disabled || !sample || (differentSample && !acknowledgeSample)} onClick={() => void act(async () => {
        invalidate();
        const next = await invoke<BenchmarkPlan>("next_benchmark_batch", { sourceTestId: sample, acknowledgeSample, retry: true });
        setPlan(next); setSelectedJobs(next.jobs.map((_, i) => i)); setAcknowledgeSample(false);
      })}>Review retry of up to 64 failed / interrupted models</button>
      <details><summary>Cumulative statuses and timings (separate sample groups are not comparable)</summary>
        <div className="comparison-scroll"><table className="comparison-table"><thead><tr><th>Provider / model</th><th>Status</th><th>Sample group</th><th>Wall time</th></tr></thead>
          <tbody>{campaign.entries.map((e, i) => <tr key={i}><td>{e.job.target.name} / {e.job.model}<small>{e.job.target.baseUrl}</small></td><td>{e.status === "running" ? "attempted / outcome uncertain" : e.status === "queued" ? "pending" : e.status}</td><td>{e.sampleGroup || "Not tried"}</td><td>{e.ms === null ? "N/A" : `${e.ms} ms`}</td></tr>)}</tbody>
        </table></div>
      </details>
    </section>}
    {(campaign || state.campaignStorageError) && <button className="btn danger" disabled={disabled} onClick={() => {
      if (window.confirm("Permanently clear the encrypted model queue and progress? This starts a new comparison.")) void act(async () => { await invoke("clear_benchmark_campaign"); invalidate(); setAcknowledgeSample(false); });
    }}>Clear saved progress / new comparison</button>}
    <fieldset disabled={disabled}>
      <label>Sample recording<select value={sample} onChange={(e) => { setSample(Number(e.target.value)); setAcknowledgeSample(false); invalidate(); }}>
        {samples.map((r) => <option key={r.id} value={r.id}>Test #{r.id} / {(r.preparedAudioMs / 1000).toFixed(2)} s{r.interrupted ? " / interrupted" : ""}</option>)}
      </select></label>
      {differentSample && <label><input type="checkbox" checked={acknowledgeSample} onChange={(e) => { setAcknowledgeSample(e.target.checked); invalidate(); }} /> Original sample changed or unavailable. I acknowledge a separate sample group, not a same-audio comparison with prior results. Keep processed models excluded.</label>}
      <label>Comparison scope<select value={mode} onChange={(e) => { setMode(e.target.value); invalidate(); }}><option value="one">One provider / credential</option><option value="all">All configured credentials / providers</option></select></label>
      {mode === "one" && <label>Provider / credential<select value={targetId} onChange={(e) => { setTargetId(e.target.value); invalidate(); }}>{targets.map((t) => <option key={t.id} value={t.id}>{t.name} / {t.baseUrl}</option>)}</select></label>}
      <p className="note">Includes saved connections and provider keys for configured endpoints. Unsupported transports (including Anthropic) are excluded. Only known speech presets and catalog-classified audio models are included automatically, not every text model. Unbound keys and endpoints without configured keys are not included.</p>
      {selected.map((target) => <label key={target.id}>Manual audio model IDs for {target.name} (optional, comma-separated)<input value={manual[target.id] ?? ""} maxLength={12800} onChange={(e) => { setManual({ ...manual, [target.id]: e.target.value }); invalidate(); }} /><small>{target.baseUrl}. Use only models documented for this adapter's audio API.</small></label>)}
      <label><input type="checkbox" checked={discover} onChange={(e) => { setDiscover(e.target.checked); invalidate(); }} /> Fetch compatible models from catalogs when building the plan (metadata GETs only, no audio).</label>
      <button className="btn" disabled={!sample || !selected.length || (differentSample && !acknowledgeSample)} onClick={() => void act(async () => {
        invalidate();
        const next = await invoke<BenchmarkPlan>("plan_benchmark", { sourceTestId: sample, discover, ...(acknowledgeSample ? { acknowledgeSample: true } : {}),
          selections: selected.map((t) => ({ targetId: t.id, manualModels: (manual[t.id] ?? "").split(",").map((m) => m.trim()).filter(Boolean) })) });
        setPlan(next);
        setAcknowledgeSample(false);
        setSelectedJobs(next.jobs.length <= 64 ? next.jobs.map((_, i) => i) : []);
      })}>Build upload plan</button>
    </fieldset>
    {busy && <p role="status">Working... Catalog planning can take several seconds per endpoint.</p>}
    {error && <p className="note error" role="alert">{error}</p>}
    {(state.benchmark || plan) && <button className="btn danger" disabled={disabled || (!!state.benchmark && !state.benchmark.finished)} onClick={() => void act(async () => {
      await invoke<void>("clear_benchmark_results"); invalidate();
    })}>Clear comparison results</button>}
    {plan && <>
      <BenchmarkCandidates plan={plan} selectedJobs={selectedJobs} disabled={disabled} change={(indices) => { setSelectedJobs(indices); setConfirmed(false); }} />
      <BenchmarkConfirmation plan={{ ...plan, jobs: plan.jobs.filter((_, i) => selectedJobs.includes(i)) }} confirmed={confirmed} setConfirmed={setConfirmed} disabled={disabled} start={() => void act(async () => {
        await invoke<void>("start_benchmark", { planId: plan.id, selectedJobs, confirmed }); invalidate();
      })} />
    </>}
    {state.benchmark && <>
      {!state.benchmark.finished && <button className="btn danger" disabled={busy || state.phase === "cancelling"} onClick={() => void act(async () => {
        await invoke<void>("cancel_test_recording", { id: state.active?.id });
      })}>Cancel active request and queue</button>}
      <BenchmarkResults run={state.benchmark} />
    </>}
  </dialog>;
}
