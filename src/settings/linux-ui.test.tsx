/// <reference types="node" />

import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement, type ComponentProps, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatProvider, HistoryComparisons, LocalInfo, LocalItem, Overview, Settings, TestResult } from "../shared/types";
import type { PageProps } from "./App";
import { DownloadItem, SpeechModelActions } from "./downloads";
import { AppPage } from "./pages/AppPage";
import { CleanupPage } from "./pages/Cleanup";
import { CredentialLink, CredentialsPage } from "./pages/Credentials";
import { EnginePage, visibleSpeechModels } from "./pages/Engine";
import { HistoryEstimateTable, HistoryPage, HistoryTimings } from "./pages/History";
import { accelerator, DEFAULT_PASTE_SHORTCUT, HotkeyInput, HotkeysPage, pretty } from "./pages/Hotkeys";
import { InsertPage } from "./pages/Insert";
import { MicrophonePage } from "./pages/Microphone";
import { Recorder } from "./pages/Recorder";
import { TestingPage, TestResultDetails } from "./pages/Testing";
import { phaseLabel, Row, Switch } from "./ui";
import { availableConnections, chooseConnection, eligibleModels } from "./connections";
import { ConnectionsPage } from "./pages/Connections";
import { BASH_EXAMPLE, instructionIssue, instructionKeyword, InstructionsPage } from "./pages/Instructions";
import "./history.test";
import "./connections.test";
import { progress, ProgressRing } from "../bubble/fire";
import { CleanupModelImports } from "./modelImports";

test("progress refinements preserve continuity through recognition, cleanup and overruns", () => {
  const ring = new ProgressRing();
  assert.equal(ring.at(0), null);
  ring.expect(1000, 0);
  assert.equal(ring.at(500), 0.5);
  ring.expect(10_000, 500);
  assert.equal(ring.at(500), 0.5, "a slower actual route cannot move backwards");
  const beforeCleanup = ring.at(1500)!;
  assert.ok(beforeCleanup > 0.5 && beforeCleanup < 0.9);
  ring.expect(300, 1500);
  assert.equal(ring.at(1500), beforeCleanup, "actual text size does not reset or jump");
  const later = ring.at(1600)!;
  assert.ok(later > beforeCleanup);
  ring.expect(0, 1600);
  assert.equal(ring.at(1600), later, "zero remaining work still needs a terminal state");
  assert.equal(ring.at(1e20), 0.98);
  assert.equal(ring.at(0), 0.98, "clock anomalies cannot regress progress");
  ring.expect(Number.NaN, 1e20);
  assert.equal(ring.at(1e20), 0.98);
  ring.reset();
  assert.equal(ring.at(1e20), null);
  ring.expect(500, 100);
  assert.equal(ring.at(100), 0);
  assert.equal(progress(Number.NaN, 100), 0);
  assert.equal(progress(100, Number.POSITIVE_INFINITY), 0);
});

test("history explains independent indefinite aggregate learning even when history is off", () => {
  const html = render(HistoryPage, props("linux", { history: false, statistics: false }));
  assert.match(html, /kept locally indefinitely/);
  assert.match(html, /no audio, transcripts or individual timing records/);
  assert.match(html, /after deleting history/);
});

test("everyday timings distinguish legacy, retry, live and skipped cleanup", () => {
  const base = { at: 100, text: "Everyday text", program: "editor", engine: "local", inserted: false };
  const html = renderToStaticMarkup(<HistoryTimings entries={[
    base,
    { ...base, at: 200, timings: { recordingMs: null, transcriptionMs: 123, cleanupMs: 0, processingMs: 130, live: false, cleanupSkipped: true } },
    { ...base, at: 300, timings: { recordingMs: 5000, transcriptionMs: 50, cleanupMs: 10, processingMs: 65, live: true, cleanupSkipped: false } },
  ]} />);
  assert.match(html, /<table/);
  assert.match(html, /Recording/);
  assert.match(html, /Transcription after stop/);
  assert.match(html, /Processing total/);
  assert.equal((html.match(/Not measured/g) ?? []).length, 4);
  assert.match(html, /Retry: no new recording/);
  assert.match(html, /Live chunking: remaining work only/);
  assert.match(html, /0<small>Smart cleanup skipped or failed; fallback text kept/);
  assert.match(html, /Everyday text/);
});

test("history captures cleanup methods and models without inventing legacy metadata", () => {
  const base = { at: 100, text: "Dictated text", program: "editor", engine: "Whisper Small", inserted: false };
  const html = renderToStaticMarkup(<HistoryTimings entries={[
    base,
    { ...base, at: 200, cleanup: { method: "none", outcome: "success", engine: null } },
    { ...base, at: 300, cleanup: { method: "rules", outcome: "success", engine: null } },
    { ...base, at: 400, cleanup: { method: "snippet", outcome: "success", engine: null } },
    { ...base, at: 500, cleanup: { method: "smart", outcome: "success", engine: "Local / Qwen3 / cpu" } },
    { ...base, at: 600, cleanup: { method: "instruction", outcome: "success", engine: "OpenAI / model-a" } },
    { ...base, at: 700, cleanup: { method: "smart", outcome: "failed", engine: "Groq / model-b" } },
    { ...base, at: 800, cleanup: { method: "instruction", outcome: "skipped", engine: null } },
  ]} />);
  assert.match(html, /Cleanup method \/ Model/);
  assert.equal((html.match(/Not recorded/g) ?? []).length, 1);
  for (const label of ["No cleanup", "Rules only", "Snippet", "Smart cleanup", "Keyword instruction", "Local / Qwen3 / cpu", "OpenAI / model-a", "Groq / model-b", "Failed; fallback text kept", "Skipped; fallback text kept"]) {
    assert.ok(html.includes(label), label);
  }
});

test("comparable estimates use backend reference units and distinguish data sources from history counts", () => {
  const base: HistoryComparisons["rows"][number] = {
    id: "learned", speech: "Whisper Small / cpu / 4 threads", cleanup: "Smart cleanup / Qwen3",
    dictations: 2, recognitionMs: 2500, cleanupMs: 800, totalMs: 3300,
    recognitionSamples: 50, cleanupSamples: 3, recognitionSource: "learned", cleanupSource: "learned",
  };
  const comparison: HistoryComparisons = { referenceAudioMs: 10000, referenceChars: 100, rows: [
    base,
    { ...base, id: "default", speech: "New server model", recognitionSamples: 0, recognitionSource: "default", cleanupSamples: 0, cleanupSource: "default" },
    { ...base, id: "legacy", speech: "Legacy model", recognitionSamples: 0, recognitionSource: "legacy", cleanup: "Rules only", cleanupMs: 0, totalMs: 2500, cleanupSamples: 0, cleanupSource: "notNeeded" },
  ] };
  const before = structuredClone(comparison);
  const sort = { key: "totalMs", direction: "ascending" } as const;
  const onSort = () => assert.fail("SSR must not change sorting");
  const html = renderToStaticMarkup(<HistoryEstimateTable comparison={comparison} sort={sort} onSort={onSort} />);
  assert.match(html, /10 seconds of audio \+ 100 text characters/);
  assert.match(html, /Unicode, not words or tokens/);
  assert.match(html, /ms \/ 10 s audio/);
  assert.match(html, /ms \/ 100 characters/);
  assert.match(html, /ms \/ reference workload/);
  assert.match(html, /in filtered history/);
  assert.match(html, /50 successful samples; learned/);
  assert.match(html, /3 successful samples; limited data/);
  assert.match(html, /Default; no measured samples/);
  assert.match(html, /Legacy timing prior/);
  assert.match(html, /0<small>No model stage/);
  assert.match(html, /not necessarily better recognition or cleanup quality/);
  assert.ok(html.indexOf("Legacy model") < html.indexOf("Whisper Small"), "fastest reference total comes first");
  assert.deepEqual(comparison, before, "display sorting does not mutate fetched data");
  const differentReference = renderToStaticMarkup(<HistoryEstimateTable comparison={{ ...comparison, referenceAudioMs: 20000, referenceChars: 250 }} sort={sort} onSort={onSort} />);
  assert.match(differentReference, /20 seconds of audio \+ 250 text characters/);
  assert.match(differentReference, /ms \/ 20 s audio/);
  assert.match(differentReference, /ms \/ 250 characters/);
});

test("comparable estimate headers sort every column in both directions without mutating rows", () => {
  const base: HistoryComparisons["rows"][number] = { id: "a", speech: "alpha", cleanup: "Zulu",
    dictations: 2, recognitionMs: 100, cleanupMs: 0, totalMs: 100,
    recognitionSamples: 1, cleanupSamples: 0, recognitionSource: "learned", cleanupSource: "notNeeded" };
  const comparison: HistoryComparisons = { referenceAudioMs: 10000, referenceChars: 100, rows: [
    { ...base, id: "c", speech: "Charlie", cleanup: "beta", dictations: 30, recognitionMs: 30, cleanupMs: 100, totalMs: 130 },
    { ...base, id: "b", speech: "Beta", cleanup: "alpha", dictations: 10, recognitionMs: 2, cleanupMs: 2, totalMs: 4 },
    base,
  ] };
  const original = structuredClone(comparison);
  let sort: ComponentProps<typeof HistoryEstimateTable>["sort"] = { key: "totalMs", direction: "ascending" };
  const headers = new Map<string, ComponentProps<"button">>();
  let order: string[] = [];
  const renderTable = () => {
    headers.clear(); order = [];
    const tree = HistoryEstimateTable({ comparison, sort, onSort: (next) => { sort = next; } });
    const visit = (node: React.ReactNode, body = false) => {
      if (!React.isValidElement<{ children?: React.ReactNode; "aria-label"?: string }>(node)) return;
      if (node.type === "button") headers.set(node.props["aria-label"]!, node.props as ComponentProps<"button">);
      if (body && node.type === "tr") order.push(String(node.key));
      React.Children.forEach(node.props.children, (child) => visit(child, body || node.type === "tbody"));
    };
    visit(tree);
    return renderToStaticMarkup(tree);
  };
  assert.match(renderTable(), /aria-sort="ascending"/);
  assert.deepEqual(order, ["b", "a", "c"], "Combined ascending remains the default");
  const expected = [
    ["speech", "Speech engine / Model", ["a", "b", "c"]],
    ["cleanup", "Cleanup method / Model", ["b", "c", "a"]],
    ["dictations", "Dictations", ["a", "b", "c"]],
    ["recognitionMs", "Recognition", ["b", "c", "a"]],
    ["cleanupMs", "Cleanup model", ["a", "b", "c"]],
    ["totalMs", "Combined", ["b", "a", "c"]],
  ] as const;
  for (const [key, label, ascending] of expected) {
    headers.get(`Sort by ${label}, ascending`)!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    let html = renderTable();
    assert.deepEqual(sort, { key, direction: "ascending" });
    assert.deepEqual(order, ascending);
    assert.match(html, new RegExp(`Sorted by ${label}, ascending`));
    headers.get(`Sort by ${label}, descending`)!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    html = renderTable();
    assert.deepEqual(order, [...ascending].reverse());
    assert.equal((html.match(/aria-sort="descending"/g) ?? []).length, 1);
    assert.equal((html.match(/aria-sort="none"/g) ?? []).length, 5);
  }
  comparison.rows = comparison.rows.map((row) => ({ ...row, totalMs: 100 }));
  renderTable();
  assert.deepEqual(order, ["a", "b", "c"], "Equal values use stable ID order in either direction");
  headers.get("Sort by Combined, ascending")!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  renderTable();
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(original.rows.map((row) => row.id), ["c", "b", "a"]);
  assert.deepEqual(comparison.rows.map((row) => row.id), ["c", "b", "a"]);
});

test("everyday timing table follows history opt-in and filters", (t) => {
  const entries = [
    { at: 100, text: "Visible dictation", program: "editor", engine: "local", inserted: false },
    { at: 200, text: "Filtered dictation", program: "browser", engine: "local", inserted: true },
  ];
  const original = React.useState;
  let calls = 0;
  t.mock.method(React, "useState", ((initial: unknown) => {
    const call = calls++;
    return original(call === 0 ? entries : call === 3
      ? { query: "", program: "editor", date: "all", status: "all" } : initial);
  }) as typeof React.useState);
  const enabled = render(HistoryPage, props("linux", { history: true }));
  assert.match(enabled, /Everyday dictation timings/);
  assert.match(enabled, /Comparable estimates/);
  assert.match(enabled, /failed or skipped model cleanup are excluded/);
  assert.match(enabled, /Use Testing to compare the same recording/);
  assert.match(enabled, /Visible dictation/);
  assert.doesNotMatch(enabled, /Filtered dictation/);
  calls = 0;
  const disabled = render(HistoryPage, props("linux", { history: false }));
  assert.doesNotMatch(disabled, /Everyday dictation timings|Comparable estimates|Visible dictation|Filtered dictation/);
});

test("unrelated history page renders keep the comparison request dependencies stable", (t) => {
  const entries = [{ at: 100, text: "Saved dictation", program: "editor", engine: "local", inserted: true }];
  const originalState = React.useState;
  const originalEffect = React.useEffect;
  let stateCalls = 0;
  const requests: React.DependencyList[] = [];
  t.mock.method(React, "useState", ((initial: unknown) => originalState(stateCalls++ === 0 ? entries : initial)) as typeof React.useState);
  t.mock.method(React, "useEffect", ((effect, deps) => {
    if (deps?.[0] === "[100]") requests.push(deps);
    originalEffect(effect, deps);
  }) as typeof React.useEffect);
  render(HistoryPage, props("linux", { history: true }));
  stateCalls = 0;
  render(HistoryPage, props("linux", { history: true }));
  assert.equal(requests.length, 2);
  assert.ok(requests[0].every((dependency, index) => Object.is(dependency, requests[1][index])), "newly filtered arrays must not restart the request on unrelated parent renders");
});

test("stale history loads cannot resurrect deleted rows or overwrite a newer successful load with an error", async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const pending: { resolve: (entries: unknown[]) => void; reject: (error: Error) => void }[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: {
    invoke: (command: string) => {
      assert.equal(command, "history_list");
      return new Promise<unknown[]>((resolve, reject) => pending.push({ resolve, reject }));
    },
  } } });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const updates: unknown[][] = [[], [], []];
  const originalState = React.useState;
  const originalCallback = React.useCallback;
  let stateCalls = 0;
  let load: (() => Promise<void>) | undefined;
  t.mock.method(React, "useState", ((initial: unknown) => {
    const index = stateCalls++;
    const state = originalState(initial);
    return index < updates.length ? [state[0], (value: unknown) => updates[index].push(value)] : state;
  }) as typeof React.useState);
  t.mock.method(React, "useCallback", ((callback: () => Promise<void>, dependencies: React.DependencyList) => {
    load = callback;
    return originalCallback(callback, dependencies);
  }) as typeof React.useCallback);
  let refreshed = 0;
  const properties = props("linux", { history: true });
  properties.desktop.refresh = async () => { refreshed++; };
  render(HistoryPage, properties);
  assert.ok(load);
  const stale = load();
  const latest = load();
  pending[1].resolve([]);
  await latest;
  pending[0].resolve([{ at: 100, text: "Deleted row" }]);
  await stale;
  assert.deepEqual(updates[0], [[]]);
  assert.deepEqual(updates[2], [null]);
  assert.equal(refreshed, 1);
  const staleError = load();
  const newest = load();
  pending[3].resolve([]);
  await newest;
  pending[2].reject(new Error("Outdated storage failure"));
  await staleError;
  assert.deepEqual(updates[0], [[], []]);
  assert.deepEqual(updates[2], [null, null]);
  assert.equal(refreshed, 2);
});

const settings: Settings = {
  engine: "server", local: { runtime: "cpu", model: "tiny", threads: 0, keepLoaded: false, chunking: false },
  server: { connectionId: null, provider: "custom", baseUrl: "https://speech.example/v1", model: "whisper", uploadFormat: "wav", localFallback: false, live: "off" },
  connections: [], instructions: [],
  language: "en", vocabulary: "", microphone: "", hotkey: { dictate: "Super+KeyD", mode: "toggle", toggleBubble: "" },
  bubble: { visibility: "hidden", edge: "left", y: 0.5, monitor: "", size: 64, opacity: 1, hiddenIn: [], hideFullscreen: false },
  insert: { method: "paste", pasteOnCompletion: false, pasteShortcut: "Ctrl+KeyV", pasteIntoAnyWindow: true, pasteIntoDifferentWindow: false, restoreClipboard: false, trailingSpace: false }, sounds: false,
  autostart: false, autoUpdate: true, logText: false, onboarded: true,
  phone: { enabled: false, port: 8990, cleanup: false, tunnel: false, publicHost: "", keys: [] },
  profiles: [], history: false, historyDays: 7, statistics: false, snippets: [],
  discord: { muteWhileDictating: true },
  terminal: { enabled: true, automatic: true, safeMode: true, runCommands: false, hotkey: "Ctrl+KeyT", prefixes: [] },
  cleanup: {
    connectionId: null,
    smart: true, early: false, engine: "local", fillers: true, spokenPunctuation: false, germanCommas: false,
    localRuntime: "cpu", localModel: "cleanup", provider: "custom", baseUrl: "", model: "cleanup",
  },
};

const unexpectedAction = () => assert.fail("SSR must not perform an application action");

function props(platform: Overview["platform"] = "linux", change: Partial<Settings> = {}): PageProps & { quit: () => Promise<void>; compact: boolean } {
  const s = { ...structuredClone(settings), ...change };
  return {
    s,
    ov: {
      platform, version: "test", settings: s, phase: "idle",
      providers: [{ id: s.server.provider, name: "Test provider", baseUrl: s.server.baseUrl, models: [], hasKey: true, keyUrl: "", needsKey: s.server.provider !== "custom", supportsSpeech: true, supportsCleanup: true }],
    },
    phase: "idle", phaseMessage: null, settingsSaving: false, compact: false,
    save: unexpectedAction, refresh: unexpectedAction, quit: unexpectedAction, toast: unexpectedAction, go: unexpectedAction,
    desktop: {
      status: { session: "Wayland", shortcuts: "Denied", insertion: "Manual copy only", clipboard: "Available", secureStorage: "Locked", lifecycle: "Not available" },
      storage: { credentials: "Session only", history: "Unavailable" }, loading: false, error: null, refresh: unexpectedAction,
    },
  };
}

function render<P extends object>(component: ComponentType<P>, properties: P) {
  return renderToStaticMarkup(createElement(component, properties));
}

function keyEvent(key: string, code = key, extra: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { key, code, keyCode: 0, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...extra } as KeyboardEvent;
}

test("Linux settings hide updates and provide Quit while Windows keeps its controls", () => {
  const linux = render(AppPage, props());
  assert.match(linux, /Start at desktop login/);
  assert.match(linux, />Quit Amber</);
  assert.doesNotMatch(linux, /Update automatically|Check now|EinFabo|Start with Windows/);
  const windows = render(AppPage, props("windows"));
  assert.match(windows, /Start with Windows/);
  assert.match(windows, /Update automatically/);
  assert.match(windows, /Check now/);
  assert.doesNotMatch(windows, />Quit Amber</);
  assert.match(render(AppPage, { ...props(), phase: "recording" }), /disabled="">Quit Amber</);
});

test("Linux microphone and shortcuts hide unsupported Windows integrations", () => {
  assert.doesNotMatch(render(MicrophonePage, props()), /Discord|Windows Settings/);
  assert.match(render(MicrophonePage, props("windows")), /Mute me in Discord/);
  const linux = render(HotkeysPage, props());
  assert.match(linux, /amber-dictation --toggle/);
  assert.match(linux, /amber-dictation --cancel/);
  assert.match(linux, /Super \+ D/);
  assert.doesNotMatch(linux, /Terminal commands|Show \/ hide the bubble|Win \+ D/);
  const windows = render(HotkeysPage, props("windows"));
  assert.match(windows, /Terminal commands/);
  assert.match(windows, /Show \/ hide the bubble/);
  assert.equal(pretty("Super+KeyD"), "Win + D");
});

test("Delivery keeps Wayland manual-only and hides X11 target options on other desktops", () => {
  const linux = render(InsertPage, props());
  assert.match(linux, /Copy and paste completed dictation/);
  assert.match(linux, /Off by default/);
  assert.match(linux, /Manual paste on this desktop/);
  assert.match(linux, /Wayland and unknown sessions/);
  assert.match(linux, /Linux does not restore/);
  assert.match(linux, /completed text goes to the clipboard even when automatic paste is unavailable/);
  assert.match(linux, /Testing recordings never change the clipboard/);
  assert.doesNotMatch(linux, /Restore the clipboard|Try it|As keystrokes|Paste into any window|Allow pasting into a different window|Paste shortcut preset|Custom paste shortcut/);
  const unknown = props();
  unknown.desktop.status = null;
  assert.match(render(InsertPage, unknown), /Manual paste on this desktop/);
  assert.doesNotMatch(render(InsertPage, unknown), /Paste into any window|Allow pasting into a different window|Paste shortcut preset|Custom paste shortcut/);
  const win = props("windows");
  win.desktop.status!.session = "X11";
  const windows = render(InsertPage, win);
  assert.match(windows, /Paste \(Ctrl\+V\)/);
  assert.match(windows, /Restore the clipboard/);
  assert.match(windows, /Try it/);
  assert.doesNotMatch(windows, /Manual paste on this desktop|Off by default|Paste into any window|Allow pasting into a different window|Paste shortcut preset|Custom paste shortcut/);
  assert.match(render(Recorder, props()), /Configure delivery/);
  assert.match(render(HotkeysPage, props()), /does not open or focus Amber/);
});

test("X11 target switches default to any-window on and different-window off without enabling completion", () => {
  const p = props();
  p.desktop.status!.session = "x11";
  const html = render(InsertPage, p);
  assert.match(html, /role="switch" aria-checked="false" aria-label="Copy and paste completed dictation"/);
  assert.match(html, /role="switch" aria-checked="true" aria-label="Paste into any window"/);
  assert.match(html, /role="switch" aria-checked="false" aria-label="Allow pasting into a different window"/);
  assert.doesNotMatch(html, /<button[^>]*disabled=|Restricted X11 paste/);
  for (const expected of [/On by default/, /browsers, chat apps, dialogs and other window types/, /--insert-last/, /does not enable completion paste/,
    /Turn off to restrict targets to known native editors/, /currently focused window once, when delivery begins, not when recording stops/,
    /Focus changes during paste still block it/, /single-line text without control characters/, /observable, outside Amber/,
    /stable window and input focus/, /never switches focus or presses Enter/, /password fields/, /paste acceptance cannot be verified/,
    /Changing the shortcut does not relax these safeguards/, /Clipboard managers may retain/, /Keep Amber running/]) {
    assert.match(html, expected);
  }
  p.s.insert.pasteIntoAnyWindow = false;
  p.s.insert.pasteIntoDifferentWindow = true;
  const changed = render(InsertPage, p);
  assert.match(changed, /role="switch" aria-checked="false" aria-label="Paste into any window"/);
  assert.match(changed, /role="switch" aria-checked="true" aria-label="Allow pasting into a different window"/);
  assert.match(changed, /role="switch" aria-checked="false" aria-label="Copy and paste completed dictation"/);
});

test("X11 target switches save independently while completion is off and retain their values when it changes", async () => {
  const p = props("linux", { insert: { ...settings.insert, method: "type", pasteShortcut: "Shift+Insert" } });
  p.desktop.status!.session = "X11";
  const saved: Settings[] = [];
  p.save = async (change) => {
    const next = structuredClone(p.s);
    change(next);
    saved.push(next);
    p.s = next;
    p.ov.settings = next;
    return true;
  };
  const switches = new Map<string, ComponentProps<typeof Switch>>();
  // Capture the actual page callbacks during SSR without mocking its save handlers or hooks.
  function Probe() {
    const page = InsertPage(p);
    const visit = (node: React.ReactNode) => {
      if (!React.isValidElement<{ label?: string; children?: React.ReactNode }>(node)) return;
      if (node.type === Row && typeof node.props.label === "string" &&
        React.isValidElement<ComponentProps<typeof Switch>>(node.props.children) && node.props.children.type === Switch) {
        switches.set(node.props.label, node.props.children.props);
      }
      React.Children.forEach(node.props.children, visit);
    };
    visit(page);
    return page;
  }
  const expected = structuredClone(p.s);
  const changes: [string, Partial<Settings["insert"]>][] = [
    ["Paste into any window", { pasteIntoAnyWindow: false }],
    ["Allow pasting into a different window", { pasteIntoDifferentWindow: true }],
    ["Paste into any window", { pasteIntoAnyWindow: true }],
    ["Allow pasting into a different window", { pasteIntoDifferentWindow: false }],
    ["Allow pasting into a different window", { pasteIntoDifferentWindow: true }],
    ["Copy and paste completed dictation", { pasteOnCompletion: true, method: "paste" }],
    ["Copy and paste completed dictation", { pasteOnCompletion: false }],
  ];
  for (const [index, [label, change]] of changes.entries()) {
    switches.clear();
    render(Probe, {});
    assert.equal(saved.length, index, "Rendering must not save settings");
    const control = switches.get(label);
    assert.ok(control, `${label} must remain configurable`);
    await control.onChange(!control.on);
    Object.assign(expected.insert, change);
    assert.equal(saved.length, index + 1, "Each toggle must save exactly once");
    assert.deepEqual(saved[index], expected, "Only the requested fields should change");
    assert.deepEqual(p.s, expected);
  }
});

test("X11 paste shortcut defaults and presets remain available with completion off", () => {
  const p = props();
  p.desktop.status!.session = "X11";
  const html = render(InsertPage, p);
  assert.equal(p.s.insert.pasteShortcut, "Ctrl+KeyV");
  assert.equal(DEFAULT_PASTE_SHORTCUT, "Ctrl+KeyV");
  assert.equal(p.s.insert.pasteOnCompletion, false);
  assert.match(html, /value="Ctrl\+KeyV" selected="">Ctrl\+V \(default\)/);
  assert.match(html, /value="Ctrl\+Shift\+KeyV">Ctrl\+Shift\+V \(terminals\)/);
  assert.match(html, /value="Shift\+Insert">Shift\+Insert/);
  assert.match(html, /aria-label="Record custom paste shortcut" title="Ctrl\+KeyV"/);
  assert.match(html, />Reset to Ctrl\+V</);
  assert.doesNotMatch(html, />Clear<|<button[^>]*disabled=/);
  for (const expected of [/clipboard-paste binding your target application actually uses/, /same binding applies to all targets/,
    /both completion and/, /Configuring it does not enable completion paste/, /not registered globally/,
    /Escape cancels/, /Enter and unmodified typing are not allowed/, /Avoid your recording hotkey/,
    /primary selection instead of the clipboard/, /leaves that selection unchanged/]) assert.match(html, expected);
  const other = props("other");
  other.desktop.status!.session = "X11";
  assert.doesNotMatch(render(InsertPage, other), /Paste shortcut preset|Custom paste shortcut/);
});

test("Paste presets, custom bindings and reset save only the shortcut", async () => {
  const p = props("linux", { insert: { ...settings.insert, method: "type", pasteIntoAnyWindow: false, pasteIntoDifferentWindow: true, trailingSpace: true } });
  p.desktop.status!.session = "X11";
  const saved: Settings[] = [];
  p.save = async (change) => {
    const next = structuredClone(p.s);
    change(next);
    saved.push(next);
    p.s = next;
    p.ov.settings = next;
    return true;
  };
  let preset: ComponentProps<"select">;
  let custom: ComponentProps<typeof HotkeyInput>;
  let reset: ComponentProps<"button">;
  function Probe() {
    const page = InsertPage(p);
    const visit = (node: React.ReactNode) => {
      if (!React.isValidElement<{ children?: React.ReactNode; "aria-label"?: string }>(node)) return;
      if (node.type === "select" && node.props["aria-label"] === "Paste shortcut preset") preset = node.props;
      if (node.type === HotkeyInput) custom = node.props as ComponentProps<typeof HotkeyInput>;
      React.Children.forEach(node.props.children, visit);
    };
    visit(page);
    return page;
  }
  function ResetProbe() {
    const input = HotkeyInput(custom);
    React.Children.forEach(input.props.children, (node) => {
      if (React.isValidElement<ComponentProps<"button">>(node) && node.props.children === "Reset to Ctrl+V") reset = node.props;
    });
    return input;
  }
  const before = structuredClone(p.s);
  const choices: [string, () => void][] = [
    ["Ctrl+Shift+KeyV", () => preset.onChange!({ target: { value: "Ctrl+Shift+KeyV" } } as React.ChangeEvent<HTMLSelectElement>)],
    ["Shift+Insert", () => preset.onChange!({ target: { value: "Shift+Insert" } } as React.ChangeEvent<HTMLSelectElement>)],
    ["Ctrl+KeyV", () => preset.onChange!({ target: { value: "Ctrl+KeyV" } } as React.ChangeEvent<HTMLSelectElement>)],
    ["Alt+KeyP", () => custom.onChange(accelerator(keyEvent("p", "KeyR", { altKey: true }), true)!)],
    ["Ctrl+KeyV", () => { render(ResetProbe, {}); reset.onClick!({} as React.MouseEvent<HTMLButtonElement>); }],
  ];
  for (const [index, [value, change]] of choices.entries()) {
    render(Probe, {});
    assert.equal(saved.length, index, "Rendering must not save or normalize a binding");
    assert.equal(custom!.paste, true);
    assert.equal(custom!.value, p.s.insert.pasteShortcut);
    change();
    assert.equal(saved.length, index + 1);
    assert.deepEqual(saved[index], { ...before, insert: { ...before.insert, pasteShortcut: value } });
  }
});

test("Imported paste bindings are displayed without silently selecting or saving a default", () => {
  for (const value of ["", "Ctrl+Enter", "Ctrl+Unknown", "Control+V", "Meta+Insert", " nonsense "]) {
    const p = props("linux", { insert: { ...settings.insert, pasteShortcut: value } });
    p.desktop.status!.session = "X11";
    const before = structuredClone(p.s);
    const html = render(InsertPage, p);
    assert.match(html, /value="" disabled="" selected="">Custom \/ imported binding/);
    assert.ok(html.includes(`title="${value}"`));
    assert.doesNotMatch(html, /value="Ctrl\+KeyV" selected=""/);
    assert.deepEqual(p.s, before);
  }
});

test("Paste capture uses logical letters across layouts and accepts presets and supported custom keys", () => {
  for (const [key, code] of [["v", "KeyB"], ["V", "Period"], ["v", "KeyW"]]) {
    assert.equal(accelerator(keyEvent(key, code, { ctrlKey: true, keyCode: 66 }), true), "Ctrl+KeyV");
    assert.equal(accelerator(keyEvent(key, code, { ctrlKey: true, shiftKey: true, keyCode: 66 }), true), "Ctrl+Shift+KeyV");
  }
  assert.equal(accelerator(keyEvent("Insert", "Insert", { shiftKey: true }), true), "Shift+Insert");
  assert.equal(accelerator(keyEvent("P", "KeyR", { altKey: true, shiftKey: true }), true), "Alt+Shift+KeyP");
  assert.equal(accelerator(keyEvent("v", "KeyB", { metaKey: true }), true), "Super+KeyV");
  assert.equal(accelerator(keyEvent("V", "KeyB", { ctrlKey: true, altKey: true, shiftKey: true, metaKey: true }), true), "Ctrl+Alt+Shift+Super+KeyV");
  assert.equal(accelerator(keyEvent("V", "KeyB", { shiftKey: true }), true), "Shift+KeyV");
  assert.equal(accelerator(keyEvent("7", "Digit1", { ctrlKey: true }), true), "Ctrl+Digit7");
  assert.equal(accelerator(keyEvent(" ", "Space", { ctrlKey: true }), true), "Ctrl+Space");
  for (const key of ["Insert", "Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Tab", "Backspace", "Delete"]) {
    assert.equal(accelerator(keyEvent(key, key, { ctrlKey: true }), true), `Ctrl+${key}`);
  }
  for (const [key, name] of [[";", "Semicolon"], ["=", "Equal"], [",", "Comma"], ["-", "Minus"], [".", "Period"], ["/", "Slash"],
    ["`", "Backquote"], ["[", "BracketLeft"], ["\\", "Backslash"], ["]", "BracketRight"], ["'", "Quote"]]) {
    assert.equal(accelerator(keyEvent(key, "Unidentified", { altKey: true }), true), `Alt+${name}`);
  }
  for (let i = 1; i <= 24; i++) assert.equal(accelerator(keyEvent(`F${i}`), true), `F${i}`);
});

test("Paste capture rejects Enter aliases, unmodified typing, modifier-only and unsupported keys", () => {
  for (const name of ["Enter", "Return", "NumpadEnter"]) {
    for (const event of [keyEvent(name, name), keyEvent(name, "KeyV", { ctrlKey: true }), keyEvent("v", name, { ctrlKey: true })]) {
      assert.equal(accelerator(event, true), null);
    }
  }
  for (const key of ["v", "7", " ", "Insert", "Tab", "Backspace", "Delete", ";", "ArrowLeft", "Escape", "F0", "F25"]) {
    assert.equal(accelerator(keyEvent(key), true), null);
  }
  for (const key of ["Control", "Shift", "Alt", "Meta", "Dead", "Unidentified", "AudioVolumeUp", "F25"]) {
    assert.equal(accelerator(keyEvent(key, key, { ctrlKey: true }), true), null);
  }
  assert.equal(accelerator(keyEvent("v", "KeyV", { ctrlKey: true, isComposing: true }), true), null);
  assert.equal(accelerator(keyEvent("v", "KeyV", { ctrlKey: true, altKey: true, getModifierState: (name) => name === "AltGraph" }), true), null);
  for (const [key, code] of [[":", "Period"], ["/", "Digit7"], ["7", "Digit7"], ["!", "Digit1"], ["+", "Equal"]]) {
    assert.equal(accelerator(keyEvent(key, code, { ctrlKey: true, shiftKey: true }), true), null, "Do not infer a logical base from shifted symbols or physical codes");
  }
});

test("Global accelerator and clear behavior stay unchanged by paste mode", () => {
  assert.equal(accelerator(keyEvent("v", "KeyB", { ctrlKey: true, keyCode: 66 })), "Ctrl+KeyB");
  assert.equal(accelerator(keyEvent("Insert", "Insert", { shiftKey: true })), null);
  assert.equal(accelerator(keyEvent("Enter", "Enter", { ctrlKey: true })), "Ctrl+Enter");
  assert.equal(accelerator(keyEvent("F8")), "F8");
  assert.equal(accelerator(keyEvent("v", "KeyV")), null);
  let cleared: string | null = null;
  let clear: ComponentProps<"button">;
  function Probe() {
    const input = HotkeyInput({ value: "Ctrl+KeyV", onChange: (value) => { cleared = value; } });
    React.Children.forEach(input.props.children, (node) => {
      if (React.isValidElement<ComponentProps<"button">>(node) && node.props.children === "Clear") clear = node.props;
    });
    return input;
  }
  const html = render(Probe, {});
  assert.match(html, />Clear</);
  assert.doesNotMatch(html, /Reset to Ctrl\+V|Record custom paste shortcut/);
  clear!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  assert.equal(cleared, "");
});

test("Paste recorder captures keys locally, rejects Enter, and cancels on Escape or blur", (t) => {
  const target = new EventTarget();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  // Node's EventTarget does not match a boolean capture flag on removal like browsers do.
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener: (type: string, listener: EventListener, capture: boolean) => target.addEventListener(type, listener, { capture }),
    removeEventListener: (type: string, listener: EventListener, capture: boolean) => target.removeEventListener(type, listener, { capture }),
  } });
  let recording = false;
  let effect: React.EffectCallback = () => {};
  let cleanup: ReturnType<React.EffectCallback>;
  let button: ComponentProps<"button">;
  const saved: string[] = [];
  t.mock.method(React, "useState", (() => [recording, (next: boolean) => { recording = next; }]) as typeof React.useState);
  t.mock.method(React, "useEffect", ((callback) => { effect = callback; }) as typeof React.useEffect);
  t.after(() => {
    if (typeof cleanup === "function") cleanup();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  function Probe() {
    const input = HotkeyInput({ value: "Ctrl+KeyV", onChange: (value) => saved.push(value), linux: true, paste: true });
    button = input.props.children[0].props;
    return input;
  }
  const rerender = () => {
    if (typeof cleanup === "function") cleanup();
    const html = render(Probe, {});
    cleanup = effect();
    return html;
  };
  const press = (event: KeyboardEvent) => {
    const keydown = Object.assign(new Event("keydown", { cancelable: true }), event);
    target.dispatchEvent(keydown);
    assert.equal(keydown.defaultPrevented, true, "Recorded keys must not reach focused controls");
  };
  rerender();
  button!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  assert.match(rerender(), /Press the keys/);
  for (const event of [keyEvent("Enter", "Enter", { ctrlKey: true }), keyEvent("Enter", "NumpadEnter", { shiftKey: true }),
    keyEvent("Return", "Return", { altKey: true }), keyEvent("v", "KeyB"), keyEvent("Control", "ControlLeft", { ctrlKey: true })]) press(event);
  assert.equal(recording, true);
  assert.deepEqual(saved, []);
  press(keyEvent("V", "KeyB", { ctrlKey: true, shiftKey: true }));
  assert.equal(recording, false);
  assert.deepEqual(saved, ["Ctrl+Shift+KeyV"]);
  rerender();
  button!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  rerender();
  press(keyEvent("Insert", "Insert", { shiftKey: true }));
  assert.deepEqual(saved, ["Ctrl+Shift+KeyV", "Shift+Insert"]);
  rerender();
  button!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  rerender();
  press(keyEvent("Escape", "Escape"));
  assert.equal(recording, false);
  assert.equal(saved.length, 2);
  rerender();
  button!.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  rerender();
  button!.onBlur!({} as React.FocusEvent<HTMLButtonElement>);
  assert.equal(recording, false);
  rerender();
  target.dispatchEvent(Object.assign(new Event("keydown"), keyEvent("v", "KeyV", { ctrlKey: true })));
  assert.equal(saved.length, 2, "Blur must remove the capture listener without saving");
});

test("Recorder distinguishes target timing and eligibility from completion opt-in", () => {
  const p = props();
  p.desktop.status!.session = "X11";
  const defaults = render(Recorder, p);
  assert.match(defaults, /Review and copy/);
  assert.match(defaults, /destination captured at recording start to be focused when delivery begins/);
  assert.match(defaults, /Starting in Amber does not select another app/);
  assert.match(defaults, /Any-window targeting is enabled; it does not turn on completion paste/);
  assert.doesNotMatch(defaults, /restricted to supported X11 editors|Paste on completion is enabled/);
  p.s.insert.pasteIntoAnyWindow = false;
  p.s.insert.pasteIntoDifferentWindow = true;
  p.s.insert.pasteOnCompletion = true;
  const changed = render(Recorder, p);
  assert.match(changed, /Paste on completion is enabled/);
  assert.match(changed, /focused window chosen once when delivery begins, not when recording stops/);
  assert.match(changed, /Targets are restricted to known native editors/);
  assert.match(changed, /focus must stay stable while sending the configured paste shortcut/);
  assert.match(changed, /same binding applies to all targets and explicit --insert-last/);
  assert.match(changed, /never presses Enter or switches focus/);
  assert.doesNotMatch(changed, /Ctrl\+V/);
  assert.doesNotMatch(changed, /Starting in Amber does not select another app|destination captured at recording start to be focused when delivery begins/);
  p.desktop.status!.session = "Wayland";
  const wayland = render(Recorder, p);
  assert.match(wayland, /Copy on completion is enabled/);
  assert.match(wayland, /Wayland and unknown sessions use manual paste/);
  assert.match(wayland, /focus Amber to copy/);
  assert.doesNotMatch(wayland, /Paste on completion is enabled|focused window chosen once|Targets are restricted/);
});

test("Explicit X11 paste help describes current targeting independently of completion", () => {
  const html = render(HotkeysPage, props());
  assert.match(html, /amber-dictation --insert-last/);
  assert.match(html, /captures the currently focused destination and respects Paste into any window, even with completion off/);
  assert.match(html, /single-line, control-free text; focus must stay stable/);
  assert.match(html, /paste shortcut configured in Delivery, never Enter or a focus switch/);
  assert.match(html, /same binding applies to all targets and completion paste/);
  assert.match(html, /Editable fields and paste acceptance cannot be verified/);
  assert.match(html, /Wayland requires Copy and manual paste/);
  assert.doesNotMatch(html, /For supported native editors|Wayland, terminals, multiline text|Ctrl\+V only/);
});

test("Linux keys and history report storage status rather than Windows encryption", () => {
  const credentials = render(CredentialsPage, props("linux", { server: { ...settings.server, provider: "openai" } }));
  assert.match(credentials, /available for this session/);
  assert.match(credentials, /Session only/);
  assert.doesNotMatch(credentials, /Windows account/);
  assert.match(render(CredentialsPage, props("windows")), /encrypted for your Windows account/);
  const custom = render(CredentialsPage, props());
  assert.match(custom, /Keys are scoped to the server/);
  assert.doesNotMatch(custom, /A key is available for this session/);
  const engine = render(EnginePage, props());
  assert.match(engine, /Manage keys/);
  assert.doesNotMatch(engine, /type="password"/);
  const history = render(HistoryPage, props());
  assert.match(history, /Persistent history is opt-in/);
  assert.match(history, /Unavailable/);
  assert.doesNotMatch(history, /Windows account/);
  assert.match(render(HistoryPage, props("windows")), /Windows account/);
});

test("Linux cleanup describes CPU execution while Windows keeps GPU wording", () => {
  const linux = render(CleanupPage, props());
  assert.match(linux, /llama.cpp on your CPU/);
  assert.doesNotMatch(linux, /on your GPU/);
  assert.match(render(CleanupPage, props("windows")), /on your GPU/);
});

test("Live audio and early text have separate consent and Deepgram streaming requires Nova-3", () => {
  const p = props();
  const ordinary = render(EnginePage, p);
  assert.match(ordinary, /After Stop \(default\)/);
  assert.match(ordinary, /Cancelling cannot recall uploads/);
  assert.match(ordinary, /Live at pauses/);
  assert.doesNotMatch(ordinary, /Deepgram streaming/);
  p.s.server.provider = p.ov.providers[0].id = "deepgram";
  p.ov.providers[0].models = [{ id: "nova-3", label: "Nova-3", note: "" }];
  p.s.server.model = "nova-3";
  p.s.server.live = "deepgram";
  assert.match(render(EnginePage, p), /continuous mono PCM audio/);
  p.s.cleanup.engine = "server";
  assert.match(render(CleanupPage, p), /Up to three extra requests may be billed/);
  assert.match(render(Recorder, p), /deepgram while recording/);
  p.s.server.model = "other";
  p.s.server.live = "off";
  assert.doesNotMatch(render(EnginePage, p), /Deepgram streaming/);
});

test("Cleanup starts with one explicit smart-cleanup toggle above the independent rules", () => {
  for (const platform of ["linux", "windows"] as const) {
    const p = props(platform);
    const enabled = render(CleanupPage, p);
    assert.match(enabled, /role="switch" aria-checked="true" aria-label="Enable smart cleanup"/);
    assert.match(enabled, /Enabled: your selected model/);
    assert.match(enabled, /Rule-based cleanup below is independent/);
    assert.ok(enabled.indexOf("Enable smart cleanup") < enabled.indexOf("Rule-based cleanup</h2>"));
    assert.ok(enabled.indexOf("Enable smart cleanup") < enabled.indexOf("Remove filler words"));
    assert.equal((enabled.match(/aria-label="Enable smart cleanup"/g) ?? []).length, 1);
    assert.doesNotMatch(enabled, /aria-label="Smart cleanup"/);
    p.s.cleanup.smart = false;
    const disabled = render(CleanupPage, p);
    assert.match(disabled, /role="switch" aria-checked="false" aria-label="Enable smart cleanup"/);
    assert.match(disabled, /Disabled: model-based cleanup is off\. Your model selection is kept/);
    assert.match(disabled, /aria-checked="true" aria-label="Remove filler words"/);
    assert.doesNotMatch(disabled, /On this PC|Server with API key|Cleanup model library/);
    assert.match(render(CleanupPage, { ...p, settingsSaving: true }), /aria-label="Enable smart cleanup" disabled=""/);
  }
});

test("The top cleanup toggle saves only smart-cleanup enablement and preserves model choices", async () => {
  const p = props();
  const original = structuredClone(p.s);
  let control: ComponentProps<typeof Switch> | undefined;
  p.save = async (change) => { change(p.s); return true; };
  function Probe() {
    const page = CleanupPage(p);
    const visit = (node: React.ReactNode) => {
      if (!React.isValidElement<{ label?: string; children?: React.ReactNode }>(node)) return;
      if (node.type === Row && node.props.label === "Enable smart cleanup" && React.isValidElement<ComponentProps<typeof Switch>>(node.props.children)) {
        control = node.props.children.props;
      }
      React.Children.forEach(node.props.children, visit);
    };
    visit(page);
    return page;
  }
  render(Probe, {});
  assert.ok(control);
  await control.onChange(false);
  assert.deepEqual(p.s, { ...original, cleanup: { ...original.cleanup, smart: false } });
  render(Probe, {});
  assert.equal(control.on, false);
  await control.onChange(true);
  assert.deepEqual(p.s, original);
});

test("Cleanup preview waits for the selected settings to finish saving", () => {
  assert.match(render(CleanupPage, { ...props(), settingsSaving: true }), /disabled="">Saving settings\.\.\.</);
  assert.doesNotMatch(render(CleanupPage, { ...props(), settingsSaving: true }), />Clean up</);
  assert.match(render(CleanupPage, props()), />Clean up</);
});

test("Local cleanup lists catalog and imported models with honest resource guidance", (t) => {
  const model: LocalItem = { id: "qwen3-4b-instruct-2507-q4km", label: "Qwen3 4B", note: "Balanced speed; multilingual", sizeMb: 2382, installed: true, imported: false, wantsGpu: false, replaced: false };
  const info: LocalInfo = {
    runtimes: [], models: [], hasNvidia: false, recommended: ["cpu", "speech"], measured: {}, status: { state: "stopped" },
    downloads: [], folder: "/models", llmRuntimes: [{ ...model, id: "cpu", label: "CPU runtime" }],
    llmModels: [model, { ...model, id: "small", label: "Small model", installed: false }, { ...model, id: "cleanup-import-custom", label: "My GGUF", imported: true, installed: false }],
    llmStatus: { state: "stopped" }, onnxRuntimeInstalled: false, importsError: null, llmImportsError: "Registry unreadable",
  };
  const useState = React.useState;
  let seeded = false;
  t.mock.method(React, "useState", ((initial: unknown) => {
    if (!seeded && initial === null) { seeded = true; return useState(info); }
    return useState(initial);
  }) as typeof React.useState);
  const p = props("linux", { cleanup: { ...settings.cleanup, localModel: model.id } });
  const html = render(CleanupPage, p);
  for (const text of [/Cleanup model library/, /Imported cleanup models/, /Import a cleanup model/, /Selected cleanup model/,
    /not measured tokens per second/, /CPU uses RAM/, /2.3 GB/, /Use downloads when finished/, /Try it/, /My GGUF/,
    /files missing/, /Registry unreadable/, /single GGUF/, /embedded chat template/, /Importing is offline/]) assert.match(html, text);
  assert.match(html, /aria-label="Use Qwen3 4B" aria-pressed="true"/);
  assert.match(html, /aria-label="Use My GGUF" aria-pressed="false" disabled=""/);
  assert.match(html, />Download &amp; use</);
  assert.match(html, /disabled="">Import cleanup model</);
  assert.match(html, /newly started model downloads, not downloads already running or runtime setup/);
  assert.doesNotMatch(html, /Selected model is unavailable|Cleanup runtime required/);
  seeded = false;
  p.s.cleanup.localModel = "missing";
  info.llmRuntimes[0].installed = false;
  const missing = render(CleanupPage, p);
  assert.match(missing, /Selected model is unavailable/);
  assert.match(missing, /Cleanup runtime required/);
  assert.match(missing, /will not silently substitute/);
  assert.match(missing, /disabled="">Load now</);
});

test("Cleanup imports require trust, pass selection to the backend and retain selection errors", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: { command: string; args: unknown }[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke: async (command: string, args: unknown) => {
    calls.push({ command, args });
    if (command === "browse_cleanup_model") return "/downloads/own.gguf";
    assert.equal(command, "import_cleanup_model");
    return { id: "cleanup-import-custom", name: "My cleanup", selectionError: "Disk full" };
  } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const state: unknown[] = [];
  let index = 0;
  t.mock.method(React, "useState", ((initial: unknown) => {
    const slot = index++;
    if (!(slot in state)) state[slot] = initial;
    return [state[slot], (next: unknown) => { state[slot] = typeof next === "function" ? next(state[slot]) : next; }];
  }) as typeof React.useState);
  const inputs = new Map<string, ComponentProps<"input">>();
  const switches = new Map<string, ComponentProps<typeof Switch>>();
  const buttons = new Map<string, ComponentProps<"button">>();
  let reloaded = 0;
  const local = { info: null, progress: {}, errors: {}, reload: async () => { reloaded++; }, download: unexpectedAction };
  function Probe() {
    const page = CleanupModelImports({ ...props(), local });
    const visit = (node: React.ReactNode) => {
      if (!React.isValidElement<{ label?: string; children?: React.ReactNode; "aria-label"?: string }>(node)) return;
      if (node.type === "input") inputs.set(node.props["aria-label"]!, node.props as ComponentProps<"input">);
      if (node.type === "button" && typeof node.props.children === "string") buttons.set(node.props.children, node.props as ComponentProps<"button">);
      if (node.type === Row && React.isValidElement<ComponentProps<typeof Switch>>(node.props.children) && node.props.children.type === Switch) switches.set(node.props.label!, node.props.children.props);
      React.Children.forEach(node.props.children, visit);
    };
    visit(page);
    return page;
  }
  const rerender = () => { index = 0; inputs.clear(); switches.clear(); buttons.clear(); return render(Probe, {}); };
  const click = async (label: string) => { await buttons.get(label)!.onClick!({} as React.MouseEvent<HTMLButtonElement>); };
  rerender();
  assert.equal(buttons.get("Import cleanup model")!.disabled, true);
  await click("Browse...");
  rerender();
  assert.equal(inputs.get("Cleanup GGUF source path")!.value, "/downloads/own.gguf");
  inputs.get("Imported cleanup model name")!.onChange!({ target: { value: " My cleanup " } } as React.ChangeEvent<HTMLInputElement>);
  rerender();
  assert.equal(buttons.get("Import cleanup model")!.disabled, true, "Name and file do not imply trust");
  switches.get("I trust this cleanup model's source")!.onChange(true);
  switches.get("Use after import")!.onChange(true);
  rerender();
  assert.equal(buttons.get("Import cleanup model")!.disabled, false);
  // Choosing another file must revoke the previous source confirmation.
  inputs.get("Cleanup GGUF source path")!.onChange!({ target: { value: "/downloads/other.gguf" } } as React.ChangeEvent<HTMLInputElement>);
  rerender();
  assert.equal(buttons.get("Import cleanup model")!.disabled, true);
  switches.get("I trust this cleanup model's source")!.onChange(true);
  rerender();
  await click("Import cleanup model");
  assert.deepEqual(calls[1], { command: "import_cleanup_model", args: { request: { sourcePath: "/downloads/other.gguf", name: "My cleanup" }, selectAfterImport: true } });
  assert.equal(reloaded, 1);
  assert.match(rerender(), /was imported, but selection was not saved: Disk full/);
  assert.equal(inputs.get("Cleanup GGUF source path")!.value, "");
  assert.equal(switches.get("I trust this cleanup model's source")!.on, false);
});

test("Imported cleanup deletion uses its own backend without invoking speech removal", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const commands: string[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: { invoke: async (command: string) => { commands.push(command); } } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  const item: ComponentProps<typeof DownloadItem> = {
    local: { info: null, progress: {}, errors: {}, reload: async () => {}, download: unexpectedAction }, kind: "llmModel",
    item: { id: "cleanup-import-custom", label: "My cleanup", note: "Imported", sizeMb: 100, installed: false, imported: true, wantsGpu: false, replaced: false },
    selected: true, onSelect: unexpectedAction, toast: unexpectedAction,
  };
  const row = DownloadItem(item);
  const button = row.props.children.at(-1) as React.ReactElement<ComponentProps<"button">>;
  assert.equal(button.props.children, "Delete");
  await button.props.onClick!({} as React.MouseEvent<HTMLButtonElement>);
  assert.deepEqual(commands, ["remove_imported_cleanup_model"]);
  const html = render(DownloadItem, item);
  assert.doesNotMatch(html, />Download/);
  assert.match(html, /files missing/);
});

test("Custom cleanup directs both platforms to address-scoped Credentials", (t) => {
  const providers: ChatProvider[] = [{ id: "custom", name: "Custom", models: [], hasKey: false }];
  const useState = React.useState;
  let seeded = 0;
  // SSR skips the provider-loading effect. Seed its data, not its markup, and keep React's real hook.
  t.mock.method(React, "useState", ((initial: unknown) => {
    if (Array.isArray(initial) && initial.length === 0) {
      seeded++;
      return useState(providers);
    }
    return useState(initial);
  }) as typeof React.useState);
  const cleanup: Settings["cleanup"] = { ...settings.cleanup, engine: "server", baseUrl: "https://cleanup.example/v1" };
  const linux = render(CleanupPage, props("linux", { cleanup }));
  assert.match(linux, /Manage address-scoped keys in Credentials/);
  assert.match(linux, /scheme, host or port/);
  assert.doesNotMatch(linux, /type="password"/);
  const windows = render(CleanupPage, props("windows", { cleanup }));
  assert.doesNotMatch(windows, /type="password"/);
  assert.match(windows, />Manage keys</);
  assert.equal(seeded, 2, "Seed only the provider list in each platform render");
});

test("Cleanup exposes the default OpenRouter picker without saved connections or a key", (t) => {
  const models = [{ id: "preset/model", label: "Preset model", note: "Fallback" }];
  const providers: ChatProvider[] = [
    { id: "openrouter", name: "OpenRouter", models, hasKey: false },
    { id: "openai", name: "OpenAI", models, hasKey: false },
    { id: "custom", name: "Custom", models: [], hasKey: false },
  ];
  const useState = React.useState;
  // SSR skips chat_providers; seed only its empty-list state, not page hook positions.
  t.mock.method(React, "useState", ((initial: unknown) => useState(Array.isArray(initial) && initial.length === 0 ? providers : initial)) as typeof React.useState);
  for (const provider of ["openrouter", "openai", "custom"]) {
    const p = props("linux", { cleanup: { ...settings.cleanup, engine: "server", provider, model: "preset/model" } });
    assert.deepEqual(p.s.connections, []);
    assert.equal(p.s.cleanup.connectionId, null);
    const html = render(CleanupPage, p);
    assert.match(html, /value="" selected="">Provider default/);
    if (provider === "openrouter") {
      assert.match(html, /aria-label="Search OpenRouter models"/);
      assert.match(html, /aria-label="OpenRouter cleanup model"/);
      assert.match(html, /value="preset\/model" selected=""/);
      assert.match(html, />Refresh models</);
      assert.match(html, /no API key is needed to browse/);
      assert.match(html, /Manual model ID \(advanced\)/);
    } else {
      assert.doesNotMatch(html, /Search OpenRouter models|Refresh models|Manual model ID \(advanced\)/);
      assert.match(html, provider === "openai" ? /aria-label="Cleanup model"/ : /aria-label="Cleanup model ID"/);
    }
  }
});

test("Credentials manages Tinfoil with a local engine without saving any settings", () => {
  for (const platform of ["linux", "windows"] as const) {
    const p = props(platform, { engine: "local", cleanup: { ...settings.cleanup, engine: "server", provider: "tinfoil" } });
    const provider = {
      id: "tinfoil", name: "Tinfoil.sh", baseUrl: "https://inference.tinfoil.sh/v1", hasKey: false,
      keyUrl: "https://dash.tinfoil.sh", needsKey: true, models: [], supportsSpeech: true, supportsCleanup: true,
    };
    p.ov.providers.push(provider);
    const before = structuredClone(p.s);
    const html = render(CredentialsPage, p);
    assert.match(html, /Manage API keys independently/);
    assert.match(html, /Tinfoil.sh API key/);
    assert.match(html, /Saved keys are never displayed/);
    assert.match(html, />Save key</);
    assert.match(html, />Get a key</);
    assert.match(html, /does not change your Engine or Cleanup addresses/);
    assert.match(html, /Use speech address/);
    assert.match(html, /Use cleanup address/);
    let destination = "";
    const link = CredentialLink({ provider, go: (page) => { destination = page; } });
    const button = link.props.children as React.ReactElement<{ onClick: () => void }>;
    button.props.onClick();
    assert.equal(destination, "credentials");
    assert.deepEqual(p.s, before);
  }
});

test("Built-in runtime has no download or delete action while ordinary models retain both", () => {
  const item: ComponentProps<typeof DownloadItem> = {
    local: { info: null, progress: {}, errors: {}, reload: unexpectedAction, download: unexpectedAction },
    kind: "runtime", item: { id: "cpu", label: "CPU", note: "Embedded", sizeMb: 0, installed: true, wantsGpu: false, replaced: false, imported: false },
    selected: true, onSelect: unexpectedAction, toast: unexpectedAction,
  };
  const builtIn = render(DownloadItem, item);
  assert.match(builtIn, /Built into Amber; no download needed/);
  assert.doesNotMatch(builtIn, />Delete<|>Download<|0 MB|Interrupted downloads/);
  const model: ComponentProps<typeof DownloadItem> = { ...item, kind: "model", item: { ...item.item, sizeMb: 75 } };
  assert.match(render(DownloadItem, model), />Delete</);
  assert.match(render(DownloadItem, { ...model, item: { ...model.item, installed: false } }), />Download &amp; use</);
  assert.match(render(DownloadItem, { ...model, selectOnDownload: false, item: { ...model.item, installed: false } }), />Download</);
});

test("Download rows explain durable progress and cancellation keeps it for later", () => {
  const props: ComponentProps<typeof DownloadItem> = {
    local: { info: null, progress: {}, errors: {}, reload: unexpectedAction, download: unexpectedAction },
    kind: "model", item: { id: "test", label: "Test model", note: "", sizeMb: 75, installed: false, wantsGpu: false, replaced: false, imported: false },
    selected: false, onSelect: unexpectedAction, toast: unexpectedAction,
  };
  assert.match(render(DownloadItem, props), /Download again to resume, even after restarting Amber/);
  props.local.progress["model:test"] = { key: "model:test", done: 25, total: 100, state: "running" };
  const running = render(DownloadItem, props);
  assert.match(running, /Stop downloading and keep progress for later/);
  assert.match(running, />Cancel</);
  assert.match(running, /25%/);
  assert.doesNotMatch(render(DownloadItem, { ...props, item: { ...props.item, imported: true } }), /Interrupted downloads/);
});

test("Speech model browsing preserves the selected model and separates backend families", () => {
  const model = (id: string, family: LocalItem["family"], installed = false): LocalItem => ({
    id, family, label: id, note: "", sizeMb: 1, installed, wantsGpu: false, replaced: false, imported: false,
  });
  const models = [model("futo-multilingual-74", "whisper"), model("tiny-q5_1", "whisper", true),
    model("parakeet-v3-int8", "parakeet"), model("moonshine-tiny-int8", "moonshine")];
  const ids = (view: Parameters<typeof visibleSpeechModels>[1], selected = "tiny-q5_1") => visibleSpeechModels(models, view, selected).map((m) => m.id);
  assert.deepEqual(ids("recommended"), ["futo-multilingual-74", "tiny-q5_1"]);
  assert.deepEqual(ids("whisper"), ["futo-multilingual-74", "tiny-q5_1"]);
  assert.deepEqual(ids("parakeet"), ["tiny-q5_1", "parakeet-v3-int8"]);
  assert.deepEqual(ids("moonshine"), ["tiny-q5_1", "moonshine-tiny-int8"]);
  assert.deepEqual(ids("installed"), ["tiny-q5_1"]);
});

test("Speech controls distinguish unloading memory from loading and refuse busy UI actions", () => {
  const p = { busy: false, toast: unexpectedAction };
  assert.match(render(SpeechModelActions, { ...p, status: { state: "stopped" } }), />Load now</);
  assert.match(render(SpeechModelActions, { ...p, status: { state: "ready" } }), />Unload model</);
  assert.match(render(SpeechModelActions, { ...p, busy: true, status: { state: "ready" } }), /disabled=""/);
  assert.match(render(SpeechModelActions, { ...p, status: { state: "starting" } }), /disabled=""/);
  const failed = render(SpeechModelActions, { ...p, status: { state: "failed", message: "Failed to switch models" } });
  assert.match(failed, />Load now</);
  assert.match(failed, />Unload model</, "a failed switch can leave the previous model resident");
});

test("An installed ONNX model exposes runtime repair and does not offer irrelevant Whisper tuning", (t) => {
  const info: LocalInfo = {
    runtimes: [], models: [{ id: "parakeet-v3-int8", label: "Parakeet v3", family: "parakeet", note: "25 languages", installed: true, sizeMb: 671, wantsGpu: false, replaced: false, imported: false }],
    hasNvidia: false, recommended: ["cpu", "futo-multilingual-74"], measured: {}, status: { state: "ready", message: "Parakeet v3 on CPU" },
    downloads: [], folder: "/models", llmRuntimes: [], llmModels: [], llmStatus: { state: "stopped" }, onnxRuntimeInstalled: false, importsError: null, llmImportsError: null,
  };
  const useState = React.useState;
  let suppliedInfo = false;
  t.mock.method(React, "useState", ((initial: unknown) => {
    if (initial === null && !suppliedInfo) { suppliedInfo = true; return useState(info); }
    return useState(initial);
  }) as typeof React.useState);
  const p = props("linux", { engine: "local", local: { ...settings.local, model: "parakeet-v3-int8", chunking: true } });
  const html = render(EnginePage, p);
  assert.match(html, /Live: recognizes finished parts/);
  suppliedInfo = false;
  p.s.local.model = "base-q5_1";
  assert.match(render(EnginePage, p), /Full-context Whisper runs after Stop/);
  assert.match(html, /Model library/);
  assert.match(html, />Install runtime</);
  assert.match(html, /119 MiB extra download/);
  assert.match(html, />Unload model</);
  assert.match(html, /The Whisper runtime choice does not apply/);
  assert.match(html, /Use downloads when finished/);
  assert.doesNotMatch(html, /CPU threads|Whisper runs on/);
});

test("Connections keep account keys independent and filter operations conservatively", () => {
  const p = props();
  p.s.connections = [{ id: "conn_speech", name: "My speech account", provider: "custom", baseUrl: "https://named.example/v1" },
    { id: "conn_chat", name: "My text account", provider: "anthropic", baseUrl: "https://api.anthropic.com/v1" }];
  p.ov.providers.push({ id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", models: [], hasKey: false, needsKey: true, keyUrl: "", supportsSpeech: false, supportsCleanup: true });
  assert.deepEqual(availableConnections(p.s.connections, p.ov.providers, "speech").map((c) => c.id), ["conn_speech"]);
  assert.equal(availableConnections(p.s.connections, p.ov.providers, "cleanup").length, 2);
  const models = [{ id: "speech", label: "Speech", capabilities: ["speech" as const], note: "" },
    { id: "chat", label: "Chat", capabilities: ["cleanup" as const], note: "" }, { id: "unknown", label: "Unknown", capabilities: [], note: "" }];
  assert.deepEqual(eligibleModels(models, "speech", false).map((m) => m.id), ["speech"]);
  assert.deepEqual(eligibleModels(models, "cleanup", true).map((m) => m.id), ["chat", "unknown"]);
  const html = render(ConnectionsPage, p);
  assert.match(html, /independent key|own encrypted key/);
  assert.match(html, /never copied automatically/);
  assert.match(html, /My speech account/);
  assert.match(html, /Discover models/);
  p.s.server.connectionId = "conn_speech";
  const engine = render(EnginePage, p);
  assert.match(engine, /named.example/);
  assert.match(engine, /Discover models/);
  assert.doesNotMatch(engine, />Manage keys</);
  p.s.server.connectionId = "conn_missing";
  const missing = render(EnginePage, p);
  assert.match(missing, /Connection unavailable/);
  assert.doesNotMatch(missing, /Speech model ID/);
});

test("Instructions explain explicit opt-in, whole-word triggers and shell review-only delivery", () => {
  const p = props();
  const rule = { id: "bash-rule", ...BASH_EXAMPLE };
  assert.equal(rule.enabled, false);
  assert.equal(rule.output, "shell");
  assert.equal(instructionIssue(rule, []), null);
  assert.match(instructionIssue({ ...rule, id: "duplicate", keyword: "BASH" }, [rule])!, /already used/);
  for (const keyword of ["bash command", "bash-", "", "x".repeat(41)]) assert.ok(instructionIssue({ ...rule, keyword }, []));
  assert.equal(instructionKeyword("  BASH: list files"), "bash");
  assert.equal(instructionKeyword("bashful list files"), "bashful");
  assert.equal(instructionKeyword("bash-file list files"), null);
  assert.equal(instructionKeyword("\"bash\" list files"), null);
  p.s.instructions = [rule];
  const html = render(InstructionsPage, p);
  assert.match(html, /Instructions/);
  assert.match(html, /First word only/);
  assert.match(html, /review\/copy-only/);
  assert.match(html, /never automatically paste or execute/);
  assert.match(html, /New instructions start disabled/);
  assert.match(html, /These desktop rules are not applied to phone API requests/);
  p.s.cleanup.smart = false;
  assert.match(render(InstructionsPage, p), /Smart cleanup is off/);
});

test("Returning from a saved connection restores the default provider's model family", () => {
  const s = structuredClone(settings);
  s.server.provider = "groq";
  s.cleanup.provider = "groq";
  s.connections = [{ id: "conn_openai", name: "OpenAI", provider: "openai", baseUrl: "https://api.openai.com/v1" },
    { id: "conn_claude", name: "Claude", provider: "anthropic", baseUrl: "https://api.anthropic.com/v1" }];
  const providers = props().ov.providers.map((p) => ({ ...p, id: "groq", models: [{ id: "whisper-large-v3", label: "Whisper", note: "" }] }));
  providers.push({ ...providers[0], id: "openai", models: [{ id: "whisper-1", label: "Whisper", note: "" }] });
  const chats = [{ id: "groq", name: "Groq", hasKey: false, models: [{ id: "llama-3.3-70b-versatile", label: "Llama", note: "" }] },
    { id: "anthropic", name: "Claude", hasKey: false, models: [{ id: "claude-haiku-4-5", label: "Claude", note: "" }] }];
  chooseConnection(s, "speech", "conn_openai", providers, chats);
  assert.equal(s.server.model, "whisper-1");
  chooseConnection(s, "speech", null, providers, chats);
  assert.equal(s.server.model, "whisper-large-v3");
  chooseConnection(s, "cleanup", "conn_claude", providers, chats);
  assert.equal(s.cleanup.model, "claude-haiku-4-5");
  chooseConnection(s, "cleanup", null, providers, chats);
  assert.equal(s.cleanup.model, "llama-3.3-70b-versatile");
});

test("Missing imported files can be removed but cannot be downloaded as a catalog model", () => {
  const p: ComponentProps<typeof DownloadItem> = {
    local: { info: null, progress: {}, errors: {}, reload: unexpectedAction, download: unexpectedAction }, kind: "model",
    item: { id: `import-${"a".repeat(32)}`, label: "My model", note: "Imported", sizeMb: 30, installed: false, imported: true, wantsGpu: false, replaced: false, family: "moonshine" },
    selected: false, onSelect: unexpectedAction, toast: unexpectedAction,
  };
  const html = render(DownloadItem, p);
  assert.match(html, /files missing/);
  assert.match(html, />Delete</);
  assert.doesNotMatch(html, />Download/);
  assert.match(html, /disabled=""/);
  assert.deepEqual(visibleSpeechModels([p.item], "imported", "none"), [p.item]);
});

test("Anthropic remains selectable with an explicit native audio limitation", () => {
  const p = props();
  p.ov.providers.push({ id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", models: [],
    hasKey: false, keyUrl: "", needsKey: true, supportsSpeech: true, supportsCleanup: true });
  p.s.server.provider = "anthropic";
  const speech = render(EnginePage, p);
  assert.match(speech, /Anthropic/);
  assert.match(speech, /Recognition fails before uploading audio/);
  assert.match(speech, /Speech model ID/);
  const credentials = render(CredentialsPage, p);
  assert.match(credentials, /Anthropic API key/);
  assert.match(credentials, /native Anthropic audio is not implemented/);
  assert.match(credentials, /Speech recognition and smart cleanup/);
});

test("Every added speech provider offers default and saved routes with manual models", () => {
  for (const id of ["openrouter", "cerebras", "gemini", "deepseek", "anthropic", "ollama"]) {
    const p = props();
    p.ov.providers.push({ id, name: id, baseUrl: `https://${id}.example/v1`, models: [],
      hasKey: false, keyUrl: "", needsKey: id !== "ollama", supportsSpeech: true, supportsCleanup: true });
    p.s.server.provider = id;
    p.s.server.model = "";
    const html = render(EnginePage, p);
    assert.match(html, new RegExp(`value="${id}" selected=""`));
    assert.match(html, /Audio compatibility/);
    assert.match(html, id === "openrouter" ? /OpenRouter speech model/ : /Speech model ID/);
    if (!["openrouter", "anthropic"].includes(id)) assert.match(html, /Experimental audio chat transport/);
    p.s.connections = [{ id: `conn_${id}`, name: "Audio account", provider: id, baseUrl: `https://${id}.example/v1` }];
    assert.equal(availableConnections(p.s.connections, p.ov.providers, "speech").length, 1);
    p.s.server.connectionId = `conn_${id}`;
    const saved = render(EnginePage, p);
    assert.match(saved, /Audio account/);
    assert.match(saved, /Manual speech model ID/);
    assert.equal(p.s.server.model, "");
  }
});

test("Recorder provides stop/cancel, safe processing controls, failed retry and the ready label", () => {
  const recording = render(Recorder, { ...props(), phase: "recording" });
  assert.match(recording, />Stop recording</);
  assert.match(recording, />Cancel</);
  const processing = render(Recorder, { ...props(), phase: "transcribing" });
  assert.match(processing, /disabled="">Record</);
  assert.match(processing, />Cancel</);
  const failed = render(Recorder, { ...props(), phase: "error", phaseMessage: "Network unavailable" });
  assert.match(failed, /Network unavailable/);
  assert.match(failed, />Retry recognition</);
  assert.match(render(Recorder, { ...props(), phase: "ready" }), /Result ready/);
  assert.equal(phaseLabel("ready"), "Result ready");
});

test("Compact recorder keeps stop and cancel available away from the recorder page", () => {
  const compact = render(Recorder, { ...props(), phase: "recording", compact: true });
  assert.match(compact, />Stop recording</);
  assert.match(compact, />Cancel</);
  assert.match(compact, />Open recorder</);
  assert.doesNotMatch(compact, /Latest result|Desktop capabilities/);
});

test("Empty recorder shows manual fallback and capability diagnostics without a Copy action", () => {
  const html = render(Recorder, props());
  assert.match(html, /No result yet/);
  assert.match(html, /amber-dictation --toggle/);
  assert.match(html, /amber-dictation --cancel/);
  assert.match(html, /Manual copy only/);
  assert.match(html, /Session only/);
  assert.match(html, /Lock and suspend/);
  assert.match(html, /Persistent history is off/);
  assert.doesNotMatch(html, />Copy</);
});

test("Cerebras is available for cleanup and experimental speech with named connections", (t) => {
  const chat: ChatProvider = { id: "cerebras", name: "Cerebras", hasKey: false, models: [
    { id: "qwen-3.8-27b", label: "Qwen 3.8 27B", note: "recommended for cleanup; reasoning off" },
    { id: "gpt-oss-120b", label: "GPT OSS 120B", note: "low reasoning" },
  ] };
  const useState = React.useState;
  t.mock.method(React, "useState", ((initial: unknown) =>
    useState(Array.isArray(initial) && initial.length === 0 ? [chat] : initial)
  ) as typeof React.useState);
  for (const platform of ["linux", "windows"] as const) {
    const p = props(platform, { cleanup: { ...settings.cleanup, engine: "server", provider: "cerebras", model: "qwen-3.8-27b" } });
    p.ov.providers.push({ id: "cerebras", name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", hasKey: false,
      needsKey: true, keyUrl: "https://cloud.cerebras.ai", models: [], supportsSpeech: true, supportsCleanup: true });
    const before = structuredClone(p.s);
    const cleanup = render(CleanupPage, p);
    assert.match(cleanup, /value="cerebras" selected="">Cerebras/);
    assert.match(cleanup, /value="qwen-3.8-27b" selected="">Qwen 3.8 27B/);
    assert.match(cleanup, /value="gpt-oss-120b">GPT OSS 120B/);
    assert.match(cleanup, /reasoning off/);
    assert.match(cleanup, /No Cerebras key yet/);
    const credentials = render(CredentialsPage, p);
    assert.match(credentials, /Cerebras/);
    assert.match(credentials, /aria-label="Cerebras API key"/);
    assert.match(credentials, /Speech recognition and smart cleanup/);
    assert.match(credentials, />Get a key</);
    assert.match(render(EnginePage, p), /value="cerebras"/);
    assert.deepEqual(p.s, before);
    p.s.connections = [{ id: "conn_cerebras", name: "Cerebras account", provider: "cerebras", baseUrl: "https://api.cerebras.ai/v1" }];
    assert.equal(availableConnections(p.s.connections, p.ov.providers, "speech").length, 1);
    assert.equal(availableConnections(p.s.connections, p.ov.providers, "cleanup").length, 1);
    p.s.cleanup.connectionId = "conn_cerebras";
    const saved = render(CleanupPage, p);
    assert.match(saved, /Cerebras account/);
    assert.match(saved, /Discover models/);
    assert.match(saved, /Manual model ID/);
    assert.match(saved, /using this connection&#x27;s key/);
    assert.doesNotMatch(saved, /Uses the Cerebras key/);
  }
});

test("Tinfoil exposes speech and cleanup models without claiming key or enclave verification", (t) => {
  const providers: ChatProvider[] = [{
    id: "tinfoil", name: "Tinfoil.sh", hasKey: true,
    models: [{ id: "deepseek-v4-1-flash", label: "DeepSeek V4.1 Flash", note: "thinking off" }],
  }];
  const useState = React.useState;
  t.mock.method(React, "useState", ((initial: unknown) =>
    useState(Array.isArray(initial) && initial.length === 0 ? providers : initial)
  ) as typeof React.useState);
  for (const platform of ["linux", "windows"] as const) {
    const p = props(platform, {
      server: { ...settings.server, provider: "tinfoil", model: "voxtral-small-24b" },
      cleanup: { ...settings.cleanup, engine: "server", provider: "tinfoil", model: "deepseek-v4-1-flash" },
    });
    p.ov.providers = [{
      id: "tinfoil", name: "Tinfoil.sh", baseUrl: "https://inference.tinfoil.sh/v1", hasKey: true,
      keyUrl: "https://dash.tinfoil.sh", needsKey: true, supportsSpeech: true, supportsCleanup: true,
      models: [{ id: "voxtral-small-24b", label: "Voxtral Small 24B", note: "recommended" }],
    }];
    const engine = render(EnginePage, p);
    assert.match(engine, /value="voxtral-small-24b"/);
    assert.match(engine, />Voxtral Small 24B</);
    assert.match(engine, /Public catalogs, including Tinfoil&#x27;s, do not validate the API key/);
    assert.match(engine, /Audio upload/);
    assert.match(engine, /WAV \(lossless, default\)/);
    const compressed = render(EnginePage, { ...p, s: { ...p.s, server: { ...p.s.server, uploadFormat: "opus" } } });
    assert.match(compressed, /selected="">Ogg Opus \(lossy, ~32 kbps\)/);
    assert.match(compressed, /published Voxtral server source accepts Ogg Opus/);
    assert.match(compressed, /Live authenticated inference has not been verified/);
    assert.match(compressed, /local recognition, fallback and retained test recordings keep the original WAV/);
    const cleanup = render(CleanupPage, p);
    assert.match(cleanup, /value="deepseek-v4-1-flash"/);
    assert.match(cleanup, />DeepSeek V4.1 Flash</);
    assert.match(cleanup, /Uses the Tinfoil.sh key/);
    assert.match(cleanup, /thinking disabled/);
    for (const html of [engine, cleanup]) {
      assert.match(html, /https:\/\/inference.tinfoil.sh\/v1/);
      assert.match(html, /does not verify Tinfoil&#x27;s enclave attestation/);
      assert.doesNotMatch(html, />Address</);
    }
  }
});

test("Testing explains isolated delivery and explicit encrypted table saving", () => {
  for (const platform of ["linux", "windows"] as const) {
    const html = render(TestingPage, props(platform));
    assert.match(html, /Start test recording/);
    assert.match(html, /Stop and recognize/);
    assert.match(html, /Cancel test/);
    assert.match(html, /Tests never paste, type into other windows, or change the clipboard/);
    assert.match(html, /Up to 20 current results and 64 MiB of audio in memory/);
    assert.match(html, /Tests never enter ordinary history or statistics/);
    assert.match(html, /Only explicitly saved tables survive quitting/);
    assert.match(html, /Settings are captured when you start/);
    assert.match(html, /Wall times include model setup, encoding, retries and local fallback/);
    assert.match(html, /never a previously compressed copy/);
    assert.doesNotMatch(html, />Record</);
  }
});

test("A comparison shows its captured models, fallback, separate timings and both texts", () => {
  const result: TestResult = {
    id: 7, at: 1_800_000_000_000, recordingId: 7, sourceTestId: null, canReplay: true, config: structuredClone(settings),
    microphone: "Test microphone", microphoneFallback: false, interrupted: false,
    audioMs: 5000, preparedAudioMs: 4500, recognitionMs: 1200, cleanupMs: 350,
    attempts: [], actualEngine: { engine: "local", provider: "local", model: "tiny-captured", runtime: "cpu", baseUrl: null },
    cleanupEngine: { engine: "server", provider: "tinfoil", model: "deepseek-captured", runtime: null, baseUrl: "https://inference.tinfoil.sh/v1" },
    fallback: true, cleanupStatus: "success", cleanupError: null, remoteAudio: true, remoteText: true,
    raw: "hello um world", text: "Hello world.", error: null,
  };
  const controls = { busy: false, replayDisabled: false, remove: unexpectedAction, replay: unexpectedAction };
  const html = render(TestResultDetails, { result, ...controls });
  assert.match(html, /Test 7 \/ Local fallback/);
  assert.match(html, /Recognition engine: Local \/ cpu \/ tiny-captured/);
  assert.match(html, /Cleanup engine: tinfoil \/ deepseek-captured/);
  assert.match(html, /Recognition wall time: <strong>1.20 s \(1200 ms\)/);
  assert.match(html, /Cleanup wall time: <strong>0.35 s \(350 ms\)/);
  assert.match(html, /Raw recognized text/);
  assert.match(html, /hello um world/);
  assert.match(html, /Final cleaned text/);
  assert.match(html, /Hello world\./);
  assert.match(html, /including before local fallback/);
  const skipped = render(TestResultDetails, { result: { ...result, fallback: false, cleanupStatus: "error", cleanupError: "Mock cleanup failed", cleanupMs: null }, ...controls });
  assert.match(skipped, /Ready with cleanup skipped/);
  assert.match(skipped, /Mock cleanup failed/);
  assert.match(skipped, /Cleanup wall time: <strong>Not run/);
});
