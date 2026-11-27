/// <reference types="node" />

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Connection, ModelDiscovery } from "../shared/types";
import { ConnectionModelPicker, useModelDiscovery } from "./connections";
import { Switch } from "./ui";

const saved: Connection = { id: "router-account", name: "My OpenRouter", provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
const presets = [
  { id: "preset/one", label: "First preset", note: "Fallback" },
  { id: "preset/two", label: "Second preset", note: "Fallback" },
];
const catalog: ModelDiscovery = {
  models: [
    { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4", capabilities: ["cleanup"], note: "Text model" },
    { id: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash", capabilities: ["cleanup"], note: "Text model" },
    { id: "qwen/qwen3-32b", label: "Qwen 3 32B", capabilities: ["cleanup"], note: "Text model" },
    { id: "vendor/unclassified", label: "Unknown capabilities", capabilities: [], note: "Check compatibility" },
    { id: "vendor/speech-only", label: "Speech only", capabilities: ["speech"], note: "Not cleanup" },
  ],
  truncated: true,
  notice: "Catalog metadata is not proof of inference access.",
};
const cleanupIds = catalog.models.slice(0, 3).map((model) => model.id);
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// Persist only the tested hook/component's slots, including effect dependencies and
// cleanup. SSR still renders the real Row/Switch markup; no page hook offsets are used.
function harness(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const pending: { resolve: (value: ModelDiscovery) => Promise<void>; reject: (message: string) => Promise<void> }[] = [];
  const callbacks = new Map<number, (event: { payload: string }) => void>();
  const listeners: ((payload: string) => void)[] = [];
  const removed: number[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    __TAURI_INTERNALS__: {
      transformCallback: (callback: (event: { payload: string }) => void) => {
        const id = callbacks.size + 1;
        callbacks.set(id, callback);
        return id;
      },
      invoke: (command: string, args: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "plugin:event|listen") {
          assert.equal(args.event, "connection-key-changed");
          const callback = callbacks.get(args.handler as number)!;
          listeners.push((payload) => callback({ payload }));
          return Promise.resolve(listeners.length);
        }
        if (command === "plugin:event|unlisten") return Promise.resolve();
        assert.ok(["discover_openrouter_models", "discover_connection_models"].includes(command), `Unexpected IPC: ${command}`);
        return new Promise<ModelDiscovery>((resolve, reject) => pending.push({
          resolve: async (value) => { resolve(value); await settle(); },
          reject: async (message) => { reject(new Error(message)); await settle(); },
        }));
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_event: string, id: number) => removed.push(id) },
  } });

  const state: { value: unknown; set: (next: unknown) => void }[] = [];
  const refs: { current: unknown }[] = [];
  const effects: { deps?: React.DependencyList; cleanup?: ReturnType<React.EffectCallback> }[] = [];
  let stateIndex = 0, refIndex = 0, effectIndex = 0, updates = 0;
  let dirty = false, mounted = true;
  let scheduled: (() => void)[] = [];
  t.mock.method(React, "useState", ((initial: unknown) => {
    const index = stateIndex++;
    if (!state[index]) state[index] = {
      value: typeof initial === "function" ? initial() : initial,
      set: (next: unknown) => {
        updates++;
        const value = typeof next === "function" ? next(state[index].value) : next;
        dirty ||= !Object.is(value, state[index].value);
        state[index].value = value;
      },
    };
    return [state[index].value, state[index].set];
  }) as typeof React.useState);
  t.mock.method(React, "useRef", ((initial: unknown) => refs[refIndex++] ??= { current: initial }) as typeof React.useRef);
  t.mock.method(React, "useEffect", ((effect, deps) => {
    const index = effectIndex++;
    const previous = effects[index];
    if (previous && deps && previous.deps?.length === deps.length && deps.every((value, i) => Object.is(value, previous.deps![i]))) return;
    scheduled.push(() => {
      if (typeof previous?.cleanup === "function") previous.cleanup();
      effects[index] = { deps, cleanup: effect() };
    });
  }) as typeof React.useEffect);
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    for (const effect of effects) if (typeof effect.cleanup === "function") effect.cleanup();
  };
  t.after(async () => {
    try { unmount(); await settle(); }
    finally {
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
  return {
    calls, pending, listeners, removed, unmount,
    get updates() { return updates; },
    run<T>(render: () => T): T {
      assert.ok(mounted);
      let output: T;
      let renders = 0;
      do {
        assert.ok(renders++ < 10, "Effects must settle without a render loop");
        stateIndex = refIndex = effectIndex = 0;
        dirty = false;
        scheduled = [];
        output = render();
        for (const effect of scheduled) effect();
      } while (dirty);
      return output;
    },
  };
}

function picker(t: TestContext, changes: Partial<ComponentProps<typeof ConnectionModelPicker>> = {}) {
  const h = harness(t);
  const selected: string[] = [];
  const props: ComponentProps<typeof ConnectionModelPicker> = {
    connection: "openrouter", purpose: "cleanup", model: cleanupIds[0], presets, disabled: false,
    onSelect: (id) => selected.push(id), ...changes,
  };
  return { h, props, selected, render: () => h.run(() => ConnectionModelPicker(props)) };
}

function control<T extends React.ElementType>(tree: React.ReactNode, type: T, label?: string): ComponentProps<T> {
  const matches: ComponentProps<T>[] = [];
  const visit = (node: React.ReactNode) => {
    if (!React.isValidElement<{ children?: React.ReactNode; "aria-label"?: string }>(node)) return;
    if (node.type === type && (!label || node.props["aria-label"] === label || node.props.children === label)) matches.push(node.props as ComponentProps<T>);
    React.Children.forEach(node.props.children, visit);
  };
  visit(tree);
  assert.equal(matches.length, 1, `Expected one ${label ?? String(type)} control`);
  return matches[0];
}

function optionIds(tree: React.ReactNode) {
  return React.Children.toArray(control(tree, "select").children).map((option) => {
    assert.ok(React.isValidElement<ComponentProps<"option">>(option));
    return option.props.value;
  });
}

function search(tree: React.ReactNode, value: string) {
  control(tree, "input", "Search OpenRouter models").onChange!({ target: { value } } as React.ChangeEvent<HTMLInputElement>);
}

function click(tree: React.ReactNode, label: string) {
  const button = control(tree, "button", label);
  assert.ok(!button.disabled, `${label} must be enabled`);
  button.onClick!({} as React.MouseEvent<HTMLButtonElement>);
}

test("OpenRouter speech picker filters audio models and retains manual fallback", async (t) => {
  const { h, render, selected } = picker(t, { purpose: "speech", model: "", presets: [] });
  render();
  await h.pending[0].resolve(catalog);
  const tree = render();
  assert.deepEqual(optionIds(tree), ["", "vendor/speech-only"]);
  assert.equal(control(tree, "select", "OpenRouter speech model").value, "");
  assert.match(renderToStaticMarkup(tree), /Manual speech model ID/);
  assert.deepEqual(selected, []);
});

test("OpenRouter picker auto-loads the public catalog without keys and lists more than two returned models", async (t) => {
  const { h, render, selected } = picker(t);
  let tree = render();
  assert.deepEqual(h.calls, [{ command: "discover_openrouter_models", args: {} }]);
  assert.equal(control(tree, "button", "Discovering...").disabled, true);
  assert.match(renderToStaticMarkup(tree), /Loading OpenRouter models/);
  assert.deepEqual(optionIds(tree), [cleanupIds[0], ...presets.map((model) => model.id)]);
  await h.pending[0].resolve(catalog);
  tree = render();
  assert.deepEqual(optionIds(tree), cleanupIds, "Options must come from the response, not just the two presets");
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Claude Sonnet 4 \(anthropic\/claude-sonnet-4\)/);
  assert.match(html, /3 matching cleanup models/);
  assert.match(html, /5 models returned \(limited\)/);
  assert.match(html, /Catalog metadata is not proof of inference access/);
  assert.match(html, /no API key is needed to browse/);
  assert.equal(control(tree, "select").value, cleanupIds[0]);
  assert.deepEqual(selected, []);
  render();
  assert.equal(h.pending.length, 1, "Unrelated renders must not refetch");
});

for (const provider of ["openrouter", "custom"]) test(`${provider} saved picker routes discovery to its own connection`, async (t) => {
  const connection = { ...saved, provider };
  const { h, render } = picker(t, { connection });
  let tree = render();
  if (provider === "custom") {
    assert.equal(h.pending.length, 0, "Other saved providers keep explicit discovery");
    assert.doesNotMatch(renderToStaticMarkup(tree), /Search OpenRouter models/);
    click(tree, "Discover models");
  }
  assert.equal(h.pending.length, 1);
  assert.deepEqual(h.calls.filter((call) => !call.command.startsWith("plugin:")), [
    { command: "discover_connection_models", args: { connection, key: null } },
  ]);
  assert.equal(h.listeners.length, 1);
  await h.pending[0].resolve(catalog);
  tree = render();
  assert.deepEqual(optionIds(tree), cleanupIds);
  assert.match(renderToStaticMarkup(tree), /using this connection&#x27;s key/);
});

test("OpenRouter sorts names alphabetically without case sensitivity or mutating the catalog", async (t) => {
  const { h, render, selected } = picker(t, { model: "vendor/z" });
  const response: ModelDiscovery = { ...catalog, models: [
    { id: "vendor/z", label: "Zebra", capabilities: ["cleanup"], note: "" },
    { id: "vendor/b", label: "alpha", capabilities: ["cleanup"], note: "" },
    { id: "vendor/m", label: "Beta", capabilities: ["cleanup"], note: "" },
    { id: "vendor/a", label: "Alpha", capabilities: ["cleanup"], note: "" },
  ] };
  const original = structuredClone(response);
  render();
  await h.pending[0].resolve(response);
  let tree = render();
  assert.deepEqual(optionIds(tree), ["vendor/a", "vendor/b", "vendor/m", "vendor/z"]);
  assert.equal(control(tree, "select").value, "vendor/z");
  search(tree, "alpha");
  tree = render();
  assert.deepEqual(optionIds(tree), ["vendor/z", "vendor/a", "vendor/b"], "A filtered-out current selection stays pinned above sorted results");
  assert.deepEqual(response, original);
  assert.deepEqual(selected, []);
});

test("OpenRouter search matches trimmed names and IDs without changing or hiding the selected model", async (t) => {
  const { h, render, selected } = picker(t);
  render();
  await h.pending[0].resolve(catalog);
  let tree = render();
  for (const query of ["  gEmInI 2.5  ", "GOOGLE/GEMINI-2.5-FLASH"]) {
    search(tree, query);
    tree = render();
    assert.deepEqual(optionIds(tree), [cleanupIds[0], cleanupIds[1]]);
    assert.equal(control(tree, "select").value, cleanupIds[0]);
    assert.match(renderToStaticMarkup(tree), /selected="">anthropic\/claude-sonnet-4 \(current selection\)/);
    assert.match(renderToStaticMarkup(tree), /1 matching cleanup models/);
  }
  search(tree, "  ");
  assert.deepEqual(optionIds(render()), cleanupIds);
  assert.deepEqual(selected, []);
  assert.equal(h.pending.length, 1, "Search must not perform network discovery");
});

test("OpenRouter capability filtering and empty searches retain even an unclassified current model", async (t) => {
  const current = "vendor/unclassified";
  const { h, render, selected } = picker(t, { model: current });
  render();
  await h.pending[0].resolve(catalog);
  let tree = render();
  assert.deepEqual(optionIds(tree), [current, ...cleanupIds]);
  assert.equal(control(tree, Switch).on, false);
  control(tree, Switch).onChange(true);
  tree = render();
  assert.deepEqual(optionIds(tree), [...cleanupIds, current], "Speech-only models remain excluded even when unclassified models are shown");
  search(tree, "no-such-model");
  tree = render();
  assert.deepEqual(optionIds(tree), [current]);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /0 matching cleanup models/);
  assert.match(html, /No models match this search and capability filter/);
  assert.match(html, /selected="">vendor\/unclassified \(current selection\)/);
  search(tree, "");
  tree = render();
  control(tree, Switch).onChange(false);
  assert.deepEqual(optionIds(render()), [current, ...cleanupIds]);
  assert.deepEqual(selected, []);
});

test("OpenRouter retries failed loads and preserves the current catalog and selection when refresh fails", async (t) => {
  const current = "private/not-in-catalog";
  const { h, render, selected } = picker(t, { model: current });
  render();
  await h.pending[0].reject("Catalog unavailable");
  let tree = render();
  assert.match(renderToStaticMarkup(tree), /Live catalog not loaded/);
  assert.match(renderToStaticMarkup(tree), /role="alert"[^>]*>Error: Catalog unavailable/);
  assert.deepEqual(optionIds(tree), [current, ...presets.map((model) => model.id)]);
  click(tree, "Refresh models");
  tree = render();
  assert.doesNotMatch(renderToStaticMarkup(tree), /role="alert"/);
  await h.pending[1].resolve(catalog);
  tree = render();
  const loaded = optionIds(tree);
  assert.deepEqual(loaded, [current, ...cleanupIds]);
  click(tree, "Refresh models");
  tree = render();
  assert.deepEqual(optionIds(tree), loaded, "A refresh keeps the cached catalog while pending");
  assert.equal(control(tree, "button", "Discovering...").disabled, true);
  await h.pending[2].reject("Refresh failed");
  tree = render();
  assert.deepEqual(optionIds(tree), loaded);
  assert.equal(control(tree, "select").value, current);
  assert.match(renderToStaticMarkup(tree), /selected="">private\/not-in-catalog \(current selection\)/);
  assert.match(renderToStaticMarkup(tree), /role="alert"[^>]*>Error: Refresh failed/);
  click(tree, "Refresh models");
  await h.pending[3].resolve({ ...catalog, models: catalog.models.slice(1, 3) });
  tree = render();
  assert.deepEqual(optionIds(tree), [current, ...cleanupIds.slice(1)]);
  assert.doesNotMatch(renderToStaticMarkup(tree), /role="alert"/);
  assert.deepEqual(selected, []);
});

test("OpenRouter manual advanced entry and explicit catalog selection remain available", (t) => {
  const { render, selected, props } = picker(t);
  let tree = render();
  assert.match(renderToStaticMarkup(tree), /<details><summary>Manual model ID \(advanced\)/);
  assert.equal(control(tree, "button", "Use model ID").disabled, true);
  control(tree, "input", "Manual cleanup model ID").onChange!({ target: { value: "  own/new-model  " } } as React.ChangeEvent<HTMLInputElement>);
  tree = render();
  click(tree, "Use model ID");
  assert.deepEqual(selected, ["own/new-model"]);
  props.model = "own/new-model";
  tree = render();
  assert.equal(control(tree, "input", "Manual cleanup model ID").value, props.model);
  assert.equal(control(tree, "button", "Use model ID").disabled, true);
  control(tree, "select").onChange!({ target: { value: presets[1].id } } as React.ChangeEvent<HTMLSelectElement>);
  assert.deepEqual(selected, ["own/new-model", presets[1].id]);
  props.disabled = true;
  tree = render();
  assert.equal(control(tree, "select").disabled, true);
  assert.equal(control(tree, "button", "Use model ID").disabled, true);
});

test("Discovery defaults to manual loading even for the public OpenRouter route", async (t) => {
  const h = harness(t);
  let discovery = h.run(() => useModelDiscovery("openrouter"));
  assert.equal(h.pending.length, 0);
  const request = discovery.discover();
  assert.deepEqual(h.calls, [{ command: "discover_openrouter_models", args: {} }]);
  await h.pending[0].resolve(catalog);
  await request;
  discovery = h.run(() => useModelDiscovery("openrouter"));
  assert.equal(discovery.result, catalog);
  assert.equal(discovery.busy, false);
});

test("Discovery ignores stale success and failure after switching public and saved connections", async (t) => {
  const h = harness(t);
  let connection: Connection | "openrouter" = "openrouter";
  const render = () => h.run(() => useModelDiscovery(connection, true));
  render();
  connection = saved;
  render();
  connection = { ...saved, id: "other-account" };
  render();
  assert.equal(h.pending.length, 3);
  await h.pending[0].resolve(catalog);
  let discovery = render();
  assert.equal(discovery.result, null);
  assert.equal(discovery.busy, true, "An older success cannot finish the current request");
  const latest = { ...catalog, models: catalog.models.slice(1, 3) };
  await h.pending[2].resolve(latest);
  await h.pending[1].reject("Old account failed");
  discovery = render();
  assert.equal(discovery.result, latest);
  assert.equal(discovery.error, null);
  assert.equal(discovery.busy, false);
  connection = { ...connection };
  render();
  assert.equal(h.pending.length, 3, "Equivalent connection objects do not invalidate discovery");
  assert.deepEqual(h.removed, [1]);
});

for (const outcome of ["success", "failure"]) test(`Discovery ignores pending ${outcome} and key events after unmount`, async (t) => {
  const h = harness(t);
  h.run(() => useModelDiscovery(saved, true));
  h.unmount();
  const updates = h.updates;
  h.listeners[0](saved.id);
  if (outcome === "success") await h.pending[0].resolve(catalog);
  else await h.pending[0].reject("Unmounted request failed");
  assert.equal(h.updates, updates, "Unmounted requests must not call any state setter");
  assert.equal(h.pending.length, 1, "Queued key events must not restart discovery after cleanup");
  assert.deepEqual(h.removed, [1], "Even a subscription that resolves after unmount is removed");
});

test("Saved OpenRouter key changes invalidate only that connection and ignore pre-change requests", async (t) => {
  const h = harness(t);
  const render = () => h.run(() => useModelDiscovery(saved, true));
  render();
  await h.pending[0].resolve(catalog);
  let discovery = render();
  h.listeners[0]("unrelated-account");
  assert.equal(render().result, catalog);
  assert.equal(h.pending.length, 1);
  const stale = discovery.discover();
  h.listeners[0](saved.id);
  discovery = render();
  assert.equal(discovery.result, null, "The previous key's catalog cannot remain available");
  assert.equal(discovery.busy, true);
  assert.equal(h.pending.length, 3);
  await h.pending[1].resolve(catalog);
  await stale;
  discovery = render();
  assert.equal(discovery.result, null);
  assert.equal(discovery.busy, true);
  const replacement = { ...catalog, models: catalog.models.slice(2, 3) };
  await h.pending[2].resolve(replacement);
  discovery = render();
  assert.equal(discovery.result, replacement);
  assert.equal(discovery.error, null);
  assert.equal(discovery.busy, false);
});
