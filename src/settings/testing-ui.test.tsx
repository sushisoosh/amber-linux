/// <reference types="node" />

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Overview, Phase, Settings, TestResult, TestingState } from "../shared/types";
import type { PageProps } from "./App";
import { ComparisonTable, TestingPage, TestResultDetails } from "./pages/Testing";
import { BenchmarkCandidates, BenchmarkCosts, BenchmarkConfirmation, BenchmarkDialog, BenchmarkResults } from "./pages/Benchmark";
import type { BenchmarkPlan, BenchmarkRun } from "../shared/types";

const benchmarkPlan: BenchmarkPlan = {
  id: "plan", sourceTestId: 7, audioMs: 1000, audioBytes: 32044, notices: ["Catalog may be incomplete"],
  jobs: [{ target: { id: "groq", name: "Groq", provider: "groq", baseUrl: "https://api.groq.com/openai/v1", connection: null }, model: "speech", estimate: null }],
};

test("batch plan shows endpoints, aggregate cost caution and explicit consent gate", () => {
  for (const [confirmed, disabled, allowed] of [[false, false, false], [true, true, false], [true, false, true]]) {
    const html = renderToStaticMarkup(<BenchmarkConfirmation plan={benchmarkPlan} confirmed={confirmed} disabled={disabled} setConfirmed={() => assert.fail("SSR action")} start={() => assert.fail("automatic inference")} />);
    assert.match(html, /1 \/ 64 requests/);
    assert.match(html, /https:\/\/api.groq.com\/openai\/v1/);
    assert.match(html, /Aggregate cost is unknown, not zero/);
    assert.match(html, /including across providers/);
    assert.match(html, /No cleanup, fallback or protocol retries/);
    assert.equal(/disabled=""[^>]*>Run confirmed comparison/.test(html), !allowed);
  }
  const empty = renderToStaticMarkup(<BenchmarkConfirmation plan={{ ...benchmarkPlan, jobs: [] }} confirmed={true} disabled={false} setConfirmed={() => {}} start={() => assert.fail("empty plan ran")} />);
  assert.match(empty, /disabled=""[^>]*>Run confirmed comparison/);
});

test("batch ranking excludes failed and cancelled requests and exposes transcripts", () => {
  const run: BenchmarkRun = { plan: benchmarkPlan, finished: true, rows: [
    { job: { ...benchmarkPlan.jobs[0], model: "failed" }, status: "error", ms: 1, realTimeFactor: null, transcript: "", error: "Safe failure" },
    { job: { ...benchmarkPlan.jobs[0], model: "slow" }, status: "success", ms: 900, realTimeFactor: 0.9, transcript: "Slow <text>", error: null },
    { job: { ...benchmarkPlan.jobs[0], model: "fast" }, status: "success", ms: 100, realTimeFactor: 0.1, transcript: "Different words", error: null },
    { job: { ...benchmarkPlan.jobs[0], model: "cancelled" }, status: "cancelled", ms: null, realTimeFactor: null, transcript: "", error: null },
  ] };
  const html = renderToStaticMarkup(<BenchmarkResults run={run} />);
  assert.match(html, /4 \/ 4 finished/);
  assert.ok(html.indexOf("Groq / fast") < html.indexOf("Groq / slow"));
  assert.match(html, /Slow &lt;text&gt;/);
  assert.match(html, /Safe failure/);
  assert.match(html, /cancelled/);
  assert.match(html, /0.100/);
  assert.match(html, /not an accuracy score/);
  assert.equal((html.match(/<td>#[12]<\/td>/g) ?? []).length, 2);
});

test("batch popup is inert on render and exposes cancellation while running", () => {
  const state: TestingState = { revision: 1, phase: "recognizing", active: null, results: [], savedTables: [],
    audioBytes: 0, recordingCount: 0, tableBusy: false, tableStorageError: null,
    benchmark: { plan: benchmarkPlan, rows: [], finished: false } };
  const html = renderToStaticMarkup(<BenchmarkDialog state={state} blocked={false} close={() => assert.fail("SSR close")} />);
  assert.match(html, /<dialog/);
  assert.match(html, /<fieldset disabled=""/);
  assert.match(html, /All configured credentials \/ providers/);
  assert.match(html, /Cancel active request and queue/);
  assert.match(html, /disabled=""[^>]*>Clear comparison results/);
  assert.match(html, /Current batch transcripts last until cleared, replaced or app exit/);
  assert.match(html, /Opening this popup never discovers models or runs inference/);
  assert.doesNotMatch(html, /Run confirmed comparison/);
  state.phase = "cancelling";
  assert.match(renderToStaticMarkup(<BenchmarkDialog state={state} blocked={false} close={() => {}} />), /disabled=""[^>]*>Cancel active request and queue/);
});

test("batch actions plan without inference, require consent, invalidate edits and cancel the active ID", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  let planReply = benchmarkPlan;
  let approveReset = false;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { confirm: () => approveReset, __TAURI_INTERNALS__: {
    invoke: async (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === "get_benchmark_targets") return [benchmarkPlan.jobs[0].target];
      if (command === "plan_benchmark" || command === "next_benchmark_batch") return planReply;
      assert.ok(["start_benchmark", "cancel_test_recording", "clear_benchmark_results", "reset_benchmark_target"].includes(command));
    },
  } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const slots: unknown[] = [], refs: { current: unknown }[] = [];
  let index = 0, refIndex = 0, mounted = false;
  let effect: (() => void) | undefined;
  t.mock.method(React, "useState", ((initial: unknown) => {
    const i = index++;
    if (!(i in slots)) slots[i] = initial;
    return [slots[i], (value: unknown) => { slots[i] = value; }];
  }) as typeof React.useState);
  t.mock.method(React, "useRef", ((initial: unknown) => refs[refIndex++] ??= { current: initial }) as typeof React.useRef);
  t.mock.method(React, "useEffect", ((run: () => void) => { if (!mounted) effect = run; }) as typeof React.useEffect);
  const state: TestingState = { revision: 1, phase: "idle", active: null, results: [result], savedTables: [], audioBytes: 32044,
    recordingCount: 1, tableBusy: false, tableStorageError: null };
  const render = () => { index = 0; refIndex = 0; return BenchmarkDialog({ state, blocked: false, close: () => {} }); };
  type Node = React.ReactElement<Record<string, any>>;
  const nodes = (node: React.ReactNode): Node[] => React.Children.toArray(node).flatMap((child) => {
    if (!React.isValidElement<Record<string, any>>(child)) return [];
    return [child, ...nodes(child.props.children)];
  });
  const button = (tree: React.ReactNode, text: string) => nodes(tree).find((n) => n.type === "button" && n.props.children === text)!;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  render(); effect?.(); mounted = true; await settle();
  assert.deepEqual(calls.map((c) => c.command), ["get_benchmark_targets"]);
  let tree = render();
  button(tree, "Build upload plan").props.onClick(); await settle(); tree = render();
  assert.equal(calls[1].command, "plan_benchmark");
  assert.equal(calls[1].args.sourceTestId, result.id);
  assert.equal(calls.some((c) => c.command === "start_benchmark"), false);
  let confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.equal(confirmation.props.confirmed, false);
  confirmation.props.setConfirmed(true); tree = render();
  // Changing the scope invalidates both the paid-upload plan and its consent.
  nodes(tree).find((n) => n.type === "select" && n.props.value === "one")!.props.onChange({ target: { value: "all" } });
  tree = render(); assert.equal(nodes(tree).some((n) => n.type === BenchmarkConfirmation), false);
  button(tree, "Build upload plan").props.onClick(); await settle(); tree = render();
  confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.equal(confirmation.props.confirmed, false);
  confirmation.props.setConfirmed(true); tree = render();
  nodes(tree).find((n) => n.type === BenchmarkConfirmation)!.props.start(); await settle();
  assert.deepEqual(calls.at(-1), { command: "start_benchmark", args: { planId: "plan", selectedJobs: [0], confirmed: true } });
  planReply = { ...benchmarkPlan, jobs: Array.from({ length: 100 }, (_, i) => ({ ...benchmarkPlan.jobs[0], model: `model-${i}` })) };
  tree = render(); button(tree, "Build upload plan").props.onClick(); await settle(); tree = render();
  let candidates = nodes(tree).find((n) => n.type === BenchmarkCandidates)!;
  assert.deepEqual(candidates.props.selectedJobs, [], "large catalogs must not silently select the first 64");
  candidates.props.change([1, 99]); tree = render();
  confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.deepEqual(confirmation.props.plan.jobs.map((j: { model: string }) => j.model), ["model-1", "model-99"]);
  confirmation.props.setConfirmed(true); tree = render();
  candidates = nodes(tree).find((n) => n.type === BenchmarkCandidates)!;
  candidates.props.change([99]); tree = render();
  confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.equal(confirmation.props.confirmed, false, "model selection changes revoke consent");
  confirmation.props.setConfirmed(true); tree = render();
  nodes(tree).find((n) => n.type === BenchmarkConfirmation)!.props.start(); await settle();
  assert.deepEqual(calls.at(-1), { command: "start_benchmark", args: { planId: "plan", selectedJobs: [99], confirmed: true } });
  state.phase = "recognizing"; state.active = result;
  state.benchmark = { plan: benchmarkPlan, rows: [], finished: false };
  tree = render(); button(tree, "Cancel active request and queue").props.onClick(); await settle();
  assert.deepEqual(calls.at(-1), { command: "cancel_test_recording", args: { id: result.id } });
  state.phase = "idle"; state.active = null; state.benchmark.finished = true;
  tree = render();
  assert.equal(button(tree, "Clear comparison results").props.disabled, false);
  // Clearing also revokes an idle pending plan and its consent.
  button(tree, "Build upload plan").props.onClick(); await settle(); tree = render();
  button(tree, "Clear comparison results").props.onClick(); await settle(); tree = render();
  assert.equal(calls.at(-1)?.command, "clear_benchmark_results");
  assert.equal(nodes(tree).some((n) => n.type === BenchmarkConfirmation), false);
  state.benchmark = null; tree = render();
  assert.equal(nodes(tree).some((n) => n.type === BenchmarkResults), false);
  state.campaign = { entries: [{ job: benchmarkPlan.jobs[0], status: "queued", sampleGroup: 0, ms: null, realTimeFactor: null }], sourceTestId: null, recordingId: null, sampleGroup: 1 };
  tree = render();
  assert.equal(button(tree, "Next 64 pending models").props.disabled, true, "restart requires sample acknowledgement");
  const acknowledgement = nodes(tree).find((n) => n.type === "label" && String(n.props.children).includes("Original sample changed"))!;
  nodes(acknowledgement).find((n) => n.type === "input")!.props.onChange({ target: { checked: true } });
  tree = render(); planReply = benchmarkPlan;
  const before = calls.filter((c) => c.command === "start_benchmark").length;
  button(tree, "Next 64 pending models").props.onClick(); await settle(); tree = render();
  assert.deepEqual(calls.at(-1), { command: "next_benchmark_batch", args: { sourceTestId: result.id, acknowledgeSample: true, retry: false } });
  assert.equal(calls.filter((c) => c.command === "start_benchmark").length, before);
  confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.equal(confirmation.props.confirmed, false);
  state.campaign.sourceTestId = result.id + 1; state.campaign.recordingId = result.recordingId; tree = render();
  assert.equal(button(tree, "Next 64 pending models").props.disabled, false, "a replay alias of the same recording needs no acknowledgement");
  button(tree, "Review retry of up to 64 failed / interrupted models").props.onClick(); await settle();
  assert.equal(calls.at(-1)?.args.retry, true);
  assert.equal(calls.filter((c) => c.command === "start_benchmark").length, before);
  planReply = { ...benchmarkPlan, jobs: [], notices: ["70 matching models skipped because their endpoint or original credential is unavailable."] };
  tree = render(); button(tree, "Next 64 pending models").props.onClick(); await settle(); tree = render();
  candidates = nodes(tree).find((n) => n.type === BenchmarkCandidates)!;
  assert.match(renderToStaticMarkup(React.createElement(BenchmarkCandidates, candidates.props as any)), /70 matching models skipped/);
  confirmation = nodes(tree).find((n) => n.type === BenchmarkConfirmation)!;
  assert.equal(confirmation.props.plan.jobs.length, 0);
  const reset = nodes(tree).find((n) => n.type === "button" && React.Children.toArray(n.props.children).join("").startsWith("Reset Groq"))!;
  const previousCalls = calls.length;
  reset.props.onClick(); await settle(); assert.equal(calls.length, previousCalls, "reset must be explicitly confirmed");
  approveReset = true; reset.props.onClick(); await settle(); tree = render();
  assert.deepEqual(calls.at(-1), { command: "reset_benchmark_target", args: { entryIndex: 0 } });
  assert.equal(nodes(tree).some((n) => n.type === BenchmarkConfirmation), false);
  assert.equal(calls.filter((c) => c.command === "start_benchmark").length, before);
});

test("large candidate catalogs expose selection without implying all models will run", () => {
  const plan = { ...benchmarkPlan, jobs: Array.from({ length: 100 }, (_, i) => ({ ...benchmarkPlan.jobs[0], model: `model-${i}` })) };
  const html = renderToStaticMarkup(<BenchmarkCandidates plan={plan} selectedJobs={[99]} change={() => {}} disabled={false} />);
  assert.match(html, /1 \/ 100 candidates/);
  assert.match(html, /no models were selected automatically/);
  assert.match(html, /disabled=""[^>]*>Select all candidates/);
  assert.match(html, /Clear model selection/);
  assert.equal((html.match(/checked=""/g) ?? []).length, 1);
  const oversized = renderToStaticMarkup(<BenchmarkConfirmation plan={plan} confirmed={true} setConfirmed={() => {}} disabled={false} start={() => assert.fail("oversized plan ran")} />);
  assert.match(oversized, /disabled=""[^>]*>Run confirmed comparison/);
});

test("cost summaries distinguish known subtotal, unknown prices and zero without claiming billing", () => {
  const priced = { ...benchmarkPlan.jobs[0], estimate: { usd: 0.000111, usdPerHour: 0.04, wavSeconds: 1.2,
    billedSeconds: 10, minimumSeconds: 10, source: "https://console.groq.com/docs/speech-to-text", checkedAt: "2026-11-27" } };
  const html = renderToStaticMarkup(<BenchmarkCosts jobs={[priced, benchmarkPlan.jobs[0]]} />);
  assert.match(html, /\$0.000111 USD/);
  assert.match(html, /1 unknown-price requests/);
  assert.match(html, /Aggregate cost is unknown, not zero/);
  assert.match(html, /not actual billing or a spending cap/);
  const knownZero = renderToStaticMarkup(<BenchmarkCosts jobs={[{ ...priced, estimate: { ...priced.estimate, usd: 0 } }]} />);
  assert.match(knownZero, /\$0.000000 USD/);
  assert.match(knownZero, /0 unknown-price requests/);
  assert.doesNotMatch(knownZero, /Aggregate cost is unknown/);
  const detail = renderToStaticMarkup(<BenchmarkConfirmation plan={{ ...benchmarkPlan, jobs: [priced] }} confirmed={false} disabled={false} setConfirmed={() => {}} start={() => {}} />);
  assert.match(detail, /10 s minimum/);
  assert.match(detail, /1.200 s WAV including padding/);
  assert.match(detail, /https:\/\/console.groq.com\/docs\/speech-to-text/);
  assert.match(detail, /2026-11-27/);
});

const result: TestResult = {
  id: 7, at: 1700000000000, recordingId: 3, sourceTestId: 3, canReplay: true,
  config: {
    engine: "server", local: { runtime: "cpu", model: "local-snapshot", threads: 4, keepLoaded: true, chunking: true },
    server: { connectionId: null, provider: "custom", baseUrl: "https://speech.example/v1", model: "requested-cloud", uploadFormat: "opus", localFallback: true, live: "off" },
    cleanup: { connectionId: null, smart: true, early: false, engine: "server", fillers: true, spokenPunctuation: false, germanCommas: true, localRuntime: "cpu", localModel: "local-cleaner", provider: "custom", baseUrl: "https://cleanup.example/v1", model: "old-cleaner" },
    language: "en", vocabulary: "Amber", microphone: "Selected microphone",
    connections: [], instructions: [],
  },
  microphone: "Actual microphone", microphoneFallback: true, interrupted: false,
  audioMs: 4500, preparedAudioMs: 3200, recognitionMs: 1234, cleanupMs: 567,
  attempts: [{ engine: { engine: "server", provider: "custom", model: "requested-cloud", baseUrl: "https://speech.example/v1", runtime: null }, ms: 100, error: "Unavailable", upload: { format: "opus", inputBytes: 320044, uploadBytes: 40000, encodingMs: 4, note: "Request did not complete." } }],
  actualEngine: { engine: "local", provider: "local", model: "actual-local", runtime: "cpu", baseUrl: null },
  cleanupEngine: { engine: "server", provider: "custom", model: "old-cleaner", baseUrl: "https://cleanup.example/v1", runtime: null },
  fallback: true, cleanupStatus: "error", cleanupError: "Cleanup unavailable", remoteAudio: true, remoteText: true,
  raw: "Raw <speech>", text: "Rule text", error: null,
};

const controls = { busy: false, replayDisabled: false, remove: () => assert.fail("SSR action"), replay: () => assert.fail("SSR action") };

test("comparison uses saved actual engines, separate timings and both texts", () => {
  const html = renderToStaticMarkup(<TestResultDetails result={result} {...controls} />);
  for (const expected of [/Local fallback/, /actual-local/, /old-cleaner/, /1234 ms/, /567 ms/, /Raw &lt;speech&gt;/, /Rule text/, /rules kept/, /Cleanup unavailable/, /default device fallback/, /4.*Local fallback/, /requested-cloud/]) {
    assert.match(html, expected);
  }
  assert.match(html, /Audio may have been sent/);
  assert.match(html, /Text may have been sent/);
  assert.match(html, /Recording #3 \/ replay of test #3/);
  assert.match(html, /Run again with current settings/);
  assert.match(html, /This replay did not open a microphone/);
  assert.match(html, /Audio file for attempt 1: Ogg Opus/);
  assert.match(html, /312.5 KiB original WAV to 39.1 KiB upload file/);
  assert.match(html, /4 ms/);
  assert.match(html, /included in recognition time/);
  assert.match(html, /Request did not complete/);
  assert.doesNotMatch(html, />Copy<|>Paste<|quality score/i);
});

test("failed and skipped stages remain visible and cannot masquerade as zero-time success", () => {
  const html = renderToStaticMarkup(<TestResultDetails result={{ ...result, error: "Nothing heard", actualEngine: null, recognitionMs: null, cleanupMs: null, cleanupEngine: null, cleanupStatus: "notRun", raw: "", text: "", attempts: [] }} {...controls} busy={true} />);
  assert.match(html, /Nothing heard/);
  assert.match(html, /Not run/);
  assert.match(html, /No engine request started/);
  assert.match(html, /disabled=""[^>]*>Discard/);
});

test("replay is disabled for expired audio and while another run is active", () => {
  for (const unavailable of [{ ...controls, result: { ...result, canReplay: false } }, { ...controls, result, replayDisabled: true }]) {
    const html = renderToStaticMarkup(<TestResultDetails {...unavailable} />);
    assert.match(html, /disabled=""[^>]*aria-label="Replay test 7 with current settings"/);
  }
  const expired = renderToStaticMarkup(<TestResultDetails result={{ ...result, canReplay: false }} {...controls} />);
  assert.match(expired, /expired from the memory budget/);
  assert.match(expired, /Raw &lt;speech&gt;/);
});

test("comparison table aligns timings and actual settings without double-counting encoding", () => {
  const html = renderToStaticMarkup(<ComparisonTable id="current" title="Current" results={[result]} {...controls} />);
  assert.match(html, /<table class="comparison-table"/);
  for (const label of ["Recognition model", "Cleanup model", "Opus", "Smart", "Encode", "Recognize", "Cleanup", "Total", "Result preview"]) assert.match(html, new RegExp(label));
  assert.match(html, /scope="row"/);
  assert.match(html, /aria-label="Compressed upload prepared: Yes"/);
  assert.match(html, /aria-label="Smart cleanup enabled: Yes"/);
  assert.match(html, /title="0.00 s \(4 ms\)"/);
  assert.match(html, /title="1.23 s \(1234 ms\)"/);
  assert.match(html, /title="0.57 s \(567 ms\)"/);
  assert.match(html, /title="1.80 s \(1801 ms\)"/);
  assert.doesNotMatch(html, /1805 ms/);
  assert.match(html, /actual-local/);
  assert.match(html, /old-cleaner/);
  assert.match(html, /Local fallback/);
  assert.match(html, /Rule text/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /<textarea/);
});

test("compression flags reflect actual uploads, with unknown stages kept distinct from zero", () => {
  const wav = { ...result, attempts: result.attempts.map((a) => ({ ...a, upload: { ...a.upload!, format: "wav", uploadBytes: 320044, encodingMs: 0 } })) };
  const local = { ...result, id: 8, attempts: [], recognitionMs: null, cleanupMs: null, actualEngine: null, cleanupEngine: null, error: "No model", config: { ...result.config, cleanup: { ...result.config.cleanup, smart: false } } };
  const html = renderToStaticMarkup(<ComparisonTable id="formats" title="Formats" results={[wav, local]} {...controls} />);
  assert.match(html, /aria-label="Compressed upload prepared: No"/);
  assert.match(html, /Used WAV/);
  assert.match(html, /title="0.00 s \(0 ms\)"/);
  assert.match(html, /aria-label="Compressed upload prepared: Not applicable \/ not run"/);
  assert.match(html, /aria-label="Smart cleanup enabled: No"/);
  assert.match(html, /Not run or incomplete; not a zero-time success/);
  assert.match(html, /Failed; open Details/);
  const noUpload = { ...result, attempts: result.attempts.map((a) => ({ ...a, upload: { ...a.upload!, uploadBytes: 0, encodingMs: 0 } })) };
  const notStarted = renderToStaticMarkup(<ComparisonTable id="blocked" title="Blocked" results={[noUpload]} {...controls} />);
  assert.doesNotMatch(notStarted, /title="0.00 s \(0 ms\)"/);
  assert.match(notStarted, /Compressed upload prepared: Not applicable \/ not run/);
});

test("comparison shows normalized speech and cleanup beside unchanged raw milliseconds", () => {
  const successful: TestResult = { ...result, cleanupStatus: "success", cleanupError: null,
    raw: "\u{1f98a}".repeat(200), text: "Short output",
    normalized: { recognitionMsPer10s: 3856.25, cleanupMsPer100Chars: 283.5, cleanupInputChars: 200 } };
  const html = renderToStaticMarkup(<ComparisonTable id="normalized" title="Normalized" results={[successful]} {...controls} />);
  assert.match(html, /Recognize<span>ms<\/span>/);
  assert.match(html, /Recognize<span>ms \/ 10 s audio<\/span>/);
  assert.match(html, /Cleanup<span>ms<\/span>/);
  assert.match(html, /Cleanup<span>ms \/ 100 chars<\/span>/);
  assert.match(html, /title="1.23 s \(1234 ms\)"/);
  assert.match(html, /title="0.57 s \(567 ms\)"/);
  assert.match(html, /title="1.80 s \(1801 ms\)"/);
  assert.match(html, /title="Recognition wall time scaled from 3200 ms of prepared audio to 10 seconds">3,856\.3<\/td>/);
  assert.match(html, /title="Cleanup wall time scaled from 200 recognized input characters to 100 characters">283\.5<\/td>/);
  assert.match(html, /scaled measurements, not predictions/);
  assert.match(html, /colSpan="13"/);
  const details = renderToStaticMarkup(<TestResultDetails result={successful} {...controls} />);
  assert.match(details, /Recognition \(ms \/ 10 s audio\): <strong>3,856\.3<\/strong>/);
  assert.match(details, /Cleanup \(ms \/ 100 chars\): <strong>283\.5<\/strong>/);
  assert.match(details, /Cleanup input: <strong>200<\/strong> characters/);
  assert.match(details, /before cleanup rules/);
});

test("normalized timing distinguishes unavailable rates, measured zero and very small rates", () => {
  for (const normalized of [undefined, null, { recognitionMsPer10s: null, cleanupMsPer100Chars: null, cleanupInputChars: 0 }]) {
    const html = renderToStaticMarkup(<ComparisonTable id="missing-rates" title="Missing rates" results={[{ ...result, normalized }]} {...controls} />);
    assert.equal((html.match(/class="comparison-na">N\/A</g) ?? []).length, 2);
    assert.match(html, /title="0.57 s \(567 ms\)"/);
    assert.doesNotMatch(html, /NaN|Infinity/);
  }
  for (const cleanupStatus of ["notRun", "disabled", "empty", "skipped", "error"] as const) {
    const unavailable = { ...result, cleanupStatus, normalized: { recognitionMsPer10s: 3856.25, cleanupMsPer100Chars: null, cleanupInputChars: 12 } };
    const html = renderToStaticMarkup(<ComparisonTable id="skipped-rate" title="Skipped" results={[unavailable]} {...controls} />);
    assert.match(html, /Normalized timing unavailable: stage failed\/skipped or input data is missing or empty/);
    assert.match(html, /title="0.57 s \(567 ms\)"/);
  }
  const zero = { ...result, recognitionMs: 0, cleanupMs: 0, cleanupStatus: "success" as const, cleanupError: null,
    normalized: { recognitionMsPer10s: 0, cleanupMsPer100Chars: 0, cleanupInputChars: 12 } };
  const html = renderToStaticMarkup(<ComparisonTable id="zero-rates" title="Zero rates" results={[zero]} {...controls} />);
  assert.match(html, /to 10 seconds">0<\/td>/);
  assert.match(html, /to 100 characters">0<\/td>/);
  assert.doesNotMatch(html, /class="comparison-na">N\/A</);
  const tiny = renderToStaticMarkup(<ComparisonTable id="tiny" title="Tiny" results={[{ ...zero,
    normalized: { recognitionMsPer10s: 0.04, cleanupMsPer100Chars: 0.01, cleanupInputChars: 10000 } }]} {...controls} />);
  assert.match(tiny, /to 10 seconds">&lt;0\.1<\/td>/);
  assert.match(tiny, /to 100 characters">&lt;0\.1<\/td>/);
});

function pageProps(phase: Phase, platform: Overview["platform"]): PageProps {
  const unexpected = () => assert.fail("SSR must not perform an application action");
  const s: Settings = {
    ...result.config,
    connections: [], instructions: [],
    hotkey: { dictate: "", mode: "toggle", toggleBubble: "" },
    bubble: { visibility: "hidden", edge: "left", y: 0.5, monitor: "", size: 56, opacity: 1, hiddenIn: [], hideFullscreen: false },
    insert: { method: "paste", pasteOnCompletion: true, pasteShortcut: "Ctrl+KeyV", pasteIntoAnyWindow: true, pasteIntoDifferentWindow: false, restoreClipboard: false, trailingSpace: true },
    sounds: false, autostart: false, autoUpdate: false, logText: false, onboarded: true,
    phone: { enabled: false, port: 8990, cleanup: false, tunnel: false, publicHost: "", keys: [] },
    profiles: [], history: false, historyDays: 7, statistics: false, snippets: [], discord: { muteWhileDictating: false },
    terminal: { enabled: false, automatic: false, safeMode: true, runCommands: false, hotkey: "", prefixes: [] },
  };
  return {
    s, ov: { platform, settings: s, phase, providers: [], version: "test" }, phase, phaseMessage: null, settingsSaving: false,
    save: unexpected, refresh: unexpected, toast: unexpected, go: unexpected,
    desktop: { status: null, storage: null, loading: false, error: null, refresh: unexpected },
  };
}

test("ordinary Linux dictation shows a busy status and route back to Recorder", () => {
  for (const phase of ["recording", "transcribing", "inserting"] as const) {
    const html = renderToStaticMarkup(<TestingPage {...pageProps(phase, "linux")} />);
    assert.match(html, /role="status"[^>]*>Ordinary dictation in progress/);
    assert.match(html, /disabled=""[^>]*>Start test recording/);
    assert.match(html, /Finish it before starting a test/);
    assert.match(html, />Open Recorder</);
    assert.match(html, /wait for delivery to finish/);
  }
});

test("Recorder navigation is Linux-only and the conflict notice disappears when idle", () => {
  const windows = renderToStaticMarkup(<TestingPage {...pageProps("recording", "windows")} />);
  assert.match(windows, /Ordinary dictation in progress/);
  assert.doesNotMatch(windows, />Open Recorder</);
  const idle = renderToStaticMarkup(<TestingPage {...pageProps("idle", "linux")} />);
  assert.doesNotMatch(idle, /Ordinary dictation in progress|>Open Recorder</);
});

test("comparisons wait for pending settings instead of replaying an old selection", () => {
  const html = renderToStaticMarkup(<TestingPage {...pageProps("idle", "linux")} settingsSaving={true} />);
  assert.match(html, /New recordings and replays wait until your selections are saved/);
  assert.match(html, /disabled=""[^>]*>Start test recording/);
});

test("current and saved comparisons are separate tables with explicit durable storage", (t) => {
  const snapshot: TestingState = {
    revision: 5, phase: "idle", active: null, results: [result], audioBytes: 320044, recordingCount: 1,
    savedTables: [{ id: 1, name: "CPU <baseline>", savedAt: result.at, results: [{ ...result, canReplay: false }] }],
    tableBusy: false, tableStorageError: null,
  };
  const original = React.useState;
  let calls = 0;
  t.mock.method(React, "useState", ((initial: unknown) => original(calls++ === 0 ? snapshot : initial)) as typeof React.useState);
  const html = renderToStaticMarkup(<TestingPage {...pageProps("idle", "linux")} />);
  assert.equal((html.match(/<table class="comparison-table"/g) ?? []).length, 2);
  assert.equal((html.match(/ms \/ 10 s audio/g) ?? []).length, 2);
  assert.equal((html.match(/ms \/ 100 chars/g) ?? []).length, 2);
  assert.match(html, />Save table &amp; start new</);
  assert.match(html, />Clear table</);
  assert.match(html, /Saved: CPU &lt;baseline&gt;/);
  assert.match(html, />Delete saved table</);
  assert.match(html, /requires an unlocked Secret Service wallet/);
  assert.match(html, /after restarting, the table remains/);
  assert.match(html, /no plaintext copy is written/);
  assert.match(html, /Replay[^>]*|Replay test/);
});

test("table mutations wait for the active run and storage failures do not hide current results", (t) => {
  const original = React.useState;
  let calls = 0;
  const snapshot: TestingState = { revision: 1, phase: "recognizing", active: result, results: [result], audioBytes: 0, recordingCount: 0, savedTables: [], tableBusy: false, tableStorageError: "Wallet locked; existing tables were not changed" };
  t.mock.method(React, "useState", ((initial: unknown) => original(calls++ === 0 ? snapshot : initial)) as typeof React.useState);
  const html = renderToStaticMarkup(<TestingPage {...pageProps("idle", "linux")} />);
  assert.match(html, /disabled=""[^>]*>Save table &amp; start new/);
  assert.match(html, /disabled=""[^>]*>Clear table/);
  assert.match(html, /role="alert"[^>]*>Wallet locked/);
  assert.match(html, /Rule text/);
  assert.doesNotMatch(html, /No saved tables loaded/);
});

test("saved-table diagnostics distinguish empty storage, loading and failures without hiding retained tables", (t) => {
  const original = React.useState;
  let calls = 0;
  const snapshot: TestingState = { revision: 1, phase: "idle", active: null, results: [result], audioBytes: 0, recordingCount: 0,
    savedTables: [], tableBusy: false, tableStorageError: null, tableStoragePath: "/private/<user>/testing-tables.bin" };
  t.mock.method(React, "useState", ((initial: unknown) => original(calls++ === 0 ? snapshot : initial)) as typeof React.useState);
  const renderPage = () => { calls = 0; return renderToStaticMarkup(<TestingPage {...pageProps("idle", "linux")} />); };
  let html = renderPage();
  assert.match(html, /Saved tables are not automatically pruned/);
  assert.match(html, /no expiry and survive restarts/);
  assert.match(html, /new saves are blocked rather than replacing older tables/);
  assert.match(html, /Saved-table storage file/);
  assert.match(html, /\/private\/&lt;user&gt;\/testing-tables.bin/);
  assert.match(html, /No saved tables loaded/);
  assert.match(html, /Unsaved results beyond the newest 20 are removed/);
  snapshot.tableBusy = true;
  html = renderPage();
  assert.match(html, /Loading saved tables/);
  assert.doesNotMatch(html, /No saved tables loaded/);
  snapshot.tableBusy = false;
  snapshot.tableStorageError = "The saved comparison file is missing. Loaded tables have been kept; restore the file and reload.";
  snapshot.savedTables = [{ id: 1, name: "Retained comparison", savedAt: 1, results: [{ ...result, canReplay: false }] }];
  html = renderPage();
  assert.match(html, /role="alert"[^>]*>The saved comparison file is missing/);
  assert.match(html, /Retained comparison/);
  assert.match(html, /disabled=""[^>]*>Save table &amp; start new/);
  assert.match(html, /disabled=""[^>]*>Delete saved table/);
  assert.match(html, /<button class="btn">Reload saved tables<\/button>/);
  assert.doesNotMatch(html, /No saved tables loaded/);
  snapshot.tableStorageError = null;
  html = renderPage();
  assert.doesNotMatch(html, /disabled=""[^>]*>Delete saved table/);
  assert.match(html, /Retained comparison/);
});
