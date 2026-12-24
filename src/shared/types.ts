// Mirrors of the Rust types the windows exchange (serde, camelCase).

export type Phase = "idle" | "recording" | "transcribing" | "ready" | "inserting" | "done" | "error";

export interface DictationResult {
  text: string;
  message: string;
  engine: string;
  exposure: string;
}

export interface DesktopStatus {
  session: string;
  shortcuts: string;
  insertion: string;
  clipboard: string;
  secureStorage: string;
  lifecycle?: string;
}

export interface StorageStatus {
  credentials: string;
  history: string;
}

export interface DictationEvent {
  state: Phase;
  message?: string | null;
  /** While recognizing: the expected duration, for the progress ring. */
  /** Remaining recognition + cleanup budget. Updates preserve the ring's current progress. */
  expectedMs?: number;
  /** A terminal request: the bubble shows ">_". */
  command?: boolean;
}

export interface BubbleConfig {
  opacity: number;
  sounds: boolean;
}

export type EngineKind = "local" | "server";
export type HotkeyMode = "toggle" | "hold" | "both";
export type BubbleVisibility = "always" | "whileDictating" | "hidden";
export type Edge = "left" | "right";
export type InsertMethod = "paste" | "type";
export type WritingStyle = "asSpoken" | "casual" | "formal" | "concise";
export type CleanupChoice = "default" | "always" | "never";

export interface Profile {
  exe: string;
  label: string;
  style: WritingStyle;
  instruction: string;
  cleanup: CleanupChoice;
  /** Whether what is said here becomes a shell command. */
  terminal: TerminalMode;
}

/** "default": on for terminal programs (Windows Terminal, PowerShell, Git Bash...). */
export type TerminalMode = "default" | "off" | "auto" | "bash" | "powershell";

export interface Settings {
  engine: EngineKind;
  local: { runtime: string; model: string; threads: number; keepLoaded: boolean; chunking: boolean };
  server: { connectionId: string | null; provider: string; baseUrl: string; model: string; uploadFormat: "wav" | "opus"; localFallback: boolean; live: "off" | "chunks" | "deepgram" };
  connections: Connection[];
  language: string;
  vocabulary: string;
  microphone: string;
  hotkey: { dictate: string; mode: HotkeyMode; toggleBubble: string };
  bubble: {
    visibility: BubbleVisibility;
    edge: Edge;
    y: number;
    monitor: string;
    size: number;
    opacity: number;
    hiddenIn: string[];
    hideFullscreen: boolean;
  };
  insert: { method: InsertMethod; pasteOnCompletion: boolean; pasteShortcut: string; pasteIntoAnyWindow: boolean; pasteIntoDifferentWindow: boolean; restoreClipboard: boolean; trailingSpace: boolean };
  sounds: boolean;
  autostart: boolean;
  autoUpdate: boolean;
  logText: boolean;
  onboarded: boolean;
  phone: { enabled: boolean; port: number; cleanup: boolean; tunnel: boolean; publicHost: string; keys: PhoneKey[] };
  profiles: Profile[];
  history: boolean;
  historyDays: number;
  statistics: boolean;
  snippets: Snippet[];
  instructions: Instruction[];
  discord: { muteWhileDictating: boolean };
  terminal: { enabled: boolean; automatic: boolean; safeMode: boolean; runCommands: boolean; hotkey: string; prefixes: string[] };
  cleanup: {
    connectionId: string | null;
    fillers: boolean;
    spokenPunctuation: boolean;
    germanCommas: boolean;
    smart: boolean;
    early: boolean;
    engine: EngineKind;
    localRuntime: string;
    localModel: string;
    provider: string;
    baseUrl: string;
    model: string;
  };
}

export interface Connection {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
}

export interface DiscoveredModel {
  id: string;
  label: string;
  capabilities: ("speech" | "cleanup")[];
  note: string;
}

export interface ModelDiscovery {
  models: DiscoveredModel[];
  truncated: boolean;
  notice: string;
}

export interface Instruction {
  id: string;
  name: string;
  keyword: string;
  prompt: string;
  enabled: boolean;
  output: "text" | "shell";
}

export interface ProviderInfo {
  id: string;
  name: string;
  baseUrl: string;
  models: { id: string; label: string; note: string }[];
  keyUrl: string;
  needsKey: boolean;
  hasKey: boolean;
  supportsSpeech: boolean;
  supportsCleanup: boolean;
}

export interface Overview {
  platform: "linux" | "windows" | "other";
  settings: Settings;
  version: string;
  providers: ProviderInfo[];
  phase: Phase;
}

export interface LocalItem {
  id: string;
  label: string;
  note: string;
  sizeMb: number;
  installed: boolean;
  wantsGpu: boolean;
  replaced: boolean;
  family?: "whisper" | "parakeet" | "moonshine";
  imported: boolean;
}

export interface LocalStatus {
  state: "stopped" | "starting" | "ready" | "failed";
  message?: string | null;
}

export interface LocalInfo {
  runtimes: LocalItem[];
  models: LocalItem[];
  hasNvidia: boolean;
  recommended: [string, string];
  /** Model id -> measured milliseconds for 10 s of speech on the current runtime. */
  measured: Record<string, number>;
  status: LocalStatus;
  downloads: string[];
  folder: string;
  llmRuntimes: LocalItem[];
  llmModels: LocalItem[];
  llmStatus: LocalStatus;
  onnxRuntimeInstalled: boolean;
  importsError: string | null;
  llmImportsError: string | null;
}

export interface DownloadEvent {
  key: string;
  done: number;
  total?: number | null;
  state: "running" | "done" | "failed" | "cancelled";
  message?: string | null;
}

export interface LogEntry {
  time: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface UpdateInfo {
  version: string;
  notes?: string | null;
}

/** An access key to the phone API; its secret stays in the PC's secret store. */
export interface PhoneKey {
  id: string;
  name: string;
  /** Model ids it may use; null for every model offered. */
  models: string[] | null;
  /** Requests a day; null for the usual 2000. */
  perDay: number | null;
}

export interface ModelInfo {
  id: string;
  kind: "speech" | "cleanup";
  label: string;
  note: string;
  default: boolean;
}

export interface KeyInfo extends PhoneKey {
  /** The address in the home network and from anywhere - no key in them. */
  url?: string | null;
  publicUrl?: string | null;
  /** The API key, sent apart as "Authorization: Bearer". */
  secret: string;
  /** The pairing link (address and key) as a QR code. */
  qr?: string | null;
}

export interface PhoneInfo {
  running: boolean;
  error?: string | null;
  addresses: { name: string; url: string }[];
  qr?: string | null;
  tunnel: { state: "off" | "setup" | "starting" | "connected" | "failed"; message?: string | null };
  tunnelDownloaded: boolean;
  tunnelToken: boolean;
  publicUrl?: string | null;
  publicQr?: string | null;
  keys: KeyInfo[];
  models: ModelInfo[];
}

export interface CleanupPreview {
  fillers: string;
  smart?: string | null;
  error?: string | null;
  ms: number;
}

export interface ChatProvider {
  id: string;
  name: string;
  models: { id: string; label: string; note: string }[];
  hasKey: boolean;
}

export interface Program {
  exe: string;
  title: string;
}

export interface HistoryEntry {
  at: number;
  text: string;
  program: string;
  engine: string;
  inserted: boolean;
  /** Captured when this dictation ran; absent for older history. */
  cleanup?: {
    method: "none" | "rules" | "snippet" | "smart" | "instruction";
    outcome: "success" | "skipped" | "failed";
    engine: string | null;
  } | null;
  timings?: {
    recordingMs: number | null;
    transcriptionMs: number;
    cleanupMs: number;
    processingMs: number;
    live: boolean;
    cleanupSkipped: boolean;
  } | null;
}

export type EstimateSource = "learned" | "default" | "legacy" | "notNeeded";

export interface HistoryComparisons {
  referenceAudioMs: number;
  referenceChars: number;
  rows: {
    id: string;
    speech: string;
    cleanup: string;
    dictations: number;
    recognitionMs: number;
    cleanupMs: number;
    totalMs: number;
    recognitionSamples: number;
    cleanupSamples: number;
    recognitionSource: EstimateSource;
    cleanupSource: EstimateSource;
  }[];
}

export interface StatsSummary {
  wordsToday: number;
  dictationsToday: number;
  lastDays: number[];
  totalWords: number;
  totalDictations: number;
  minutesSavedToday: number;
  minutesSavedTotal: number;
  wordsByProgram: [string, number][];
  medianWaitMs: Record<string, number>;
  streakDays: number;
  longestAudioMs: number;
  speakingWpm: number | null;
  firstDay: number | null;
}

export interface Snippet {
  trigger: string;
  text: string;
}

/** Immutable metadata for the engine used by a particular test attempt. */
export interface TestEngine {
  engine: EngineKind;
  provider: string;
  model: string;
  runtime: string | null;
  baseUrl: string | null;
}

export type TestConfig = Pick<Settings, "engine" | "local" | "server" | "cleanup" | "language" | "vocabulary" | "microphone" | "connections" | "instructions">;
export type TestPhase = "idle" | "recording" | "recognizing" | "cleaning" | "cancelling";
export type TestCleanupStatus = "notRun" | "disabled" | "empty" | "success" | "skipped" | "error";

export interface UploadStats {
  format: string;
  inputBytes: number;
  uploadBytes: number;
  encodingMs: number;
  note: string | null;
}

export interface TestResult {
  id: number;
  at: number;
  recordingId: number | null;
  sourceTestId: number | null;
  canReplay: boolean;
  config: TestConfig;
  microphone: string | null;
  microphoneFallback: boolean;
  interrupted: boolean;
  audioMs: number;
  preparedAudioMs: number;
  recognitionMs: number | null;
  cleanupMs: number | null;
  normalized?: {
    recognitionMsPer10s: number | null;
    cleanupMsPer100Chars: number | null;
    cleanupInputChars: number;
  } | null;
  attempts: { engine: TestEngine; ms: number; error: string | null; upload: UploadStats | null }[];
  actualEngine: TestEngine | null;
  cleanupEngine: TestEngine | null;
  fallback: boolean;
  cleanupStatus: TestCleanupStatus;
  cleanupError: string | null;
  remoteAudio: boolean;
  remoteText: boolean;
  raw: string;
  text: string;
  error: string | null;
}

export interface SavedTestTable {
  id: number;
  name: string;
  savedAt: number;
  results: TestResult[];
}

export interface TestingState {
  campaign?: { entries: { job: BenchmarkJob; status: "queued" | "running" | "success" | "error" | "cancelled"; sampleGroup: number; ms: number | null; realTimeFactor: number | null }[]; sampleGroup: number; sourceTestId: number | null; recordingId: number | null } | null;
  campaignStorageError?: string | null;
  benchmark?: BenchmarkRun | null;
  revision: number;
  phase: TestPhase;
  active: TestResult | null;
  results: TestResult[];
  savedTables: SavedTestTable[];
  tableBusy: boolean;
  tableStorageError: string | null;
  tableStoragePath?: string | null;
  audioBytes: number;
  recordingCount: number;
}

export interface BenchmarkTarget {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  connection: Connection | null;
}
export interface BenchmarkCostEstimate {
  usd: number;
  usdPerHour: number;
  wavSeconds: number;
  billedSeconds: number;
  minimumSeconds: number;
  source: string;
  checkedAt: string;
}
export interface BenchmarkJob { target: BenchmarkTarget; model: string; estimate: BenchmarkCostEstimate | null }
export interface BenchmarkPlan {
  id: string;
  sourceTestId: number;
  audioMs: number;
  audioBytes: number;
  jobs: BenchmarkJob[];
  notices: string[];
}
export interface BenchmarkRow {
  job: BenchmarkJob;
  status: "queued" | "running" | "success" | "error" | "cancelled";
  ms: number | null;
  realTimeFactor: number | null;
  transcript: string;
  error: string | null;
}
export interface BenchmarkRun { plan: BenchmarkPlan; rows: BenchmarkRow[]; finished: boolean }
