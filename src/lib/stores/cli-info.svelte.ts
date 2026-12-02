import * as api from "$lib/api";
import type { CodexModel } from "$lib/api";
import type { CliInfo, CliModelInfo, CliCommand, CodexModelList } from "$lib/types";
import { dbg, dbgWarn } from "$lib/utils/debug";

let _info: CliInfo | null = $state(null);
let _loading = false;
let _loaded = false;

export function getCliModels(): CliModelInfo[] {
  return _info?.models ?? [];
}

export function getCliCommands(): CliCommand[] {
  return _info?.commands ?? [];
}

/** The model currently active in Claude Code (from ~/.claude/settings.json). */
export function getCliCurrentModel(): string | undefined {
  return _info?.current_model ?? undefined;
}

export function getCliInfo_cached(): CliInfo | null {
  return _info;
}

export async function loadCliInfo(force = false): Promise<CliInfo | null> {
  if (_loaded && !force) return _info;
  if (_loading) return _info; // dedupe concurrent calls
  _loading = true;
  try {
    dbg("cli-info", "loading", { force });
    _info = await api.getCliInfo(force);
    _loaded = true;
    dbg("cli-info", "loaded", { models: _info?.models.length });
  } catch (e) {
    dbgWarn("cli-info", "failed to load", e);
  } finally {
    _loading = false;
  }
  return _info;
}

// ── Codex Models ──

// Pulled live from `codex app-server` (model/list) — see api.getCodexModels.
// No hardcoded list: new upstream models (e.g. gpt-5.5) appear without an app release.
let _codex: CodexModelList | null = $state(null);
let _codexLoading = false;
let _codexLoaded = false;

// Third-party Codex providers (UserSettings.codex_provider) pin a provider-side model that
// Codex's own `model/list` never returns — the catalog only knows first-party models. Keep
// the pinned model here so every picker (SessionStatusBar, slash /model, composer) can offer
// it; it is also the model spawn actually passes via `--model`, so it must be selectable.
let _codexProvider: { model: string; name: string } | null = $state(null);

export function setCodexProviderModel(model?: string | null, name?: string | null): void {
  const trimmed = model?.trim() ?? "";
  _codexProvider = trimmed ? { model: trimmed, name: name?.trim() || trimmed } : null;
}

/** The provider-pinned model, if a third-party provider is configured. */
export function getCodexProviderModel(): string | undefined {
  return _codexProvider?.model;
}

// ── Provider model catalog (auto fetch) ──

export interface ProviderModelSource {
  agent: "codex" | "claude";
  baseUrl: string;
  apiKey?: string;
  authStyle: "bearer" | "x-api-key";
  /** Refresh interval in seconds; clamped to 5–3600, default 20. */
  refreshSecs?: number;
  /** Already-configured models, shown until the first successful fetch / after a failure. */
  fallbackModels?: CliModelInfo[];
}

export const DEFAULT_PROVIDER_REFRESH_SECS = 20;

/** Clamp a user-supplied refresh interval (seconds) into the supported range. */
export function normalizeProviderRefreshSecs(value?: number | null): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 5 && n <= 3600 ? n : DEFAULT_PROVIDER_REFRESH_SECS;
}

let _providerSource: ProviderModelSource | null = $state(null);
let _providerSourceKey = "";
let _providerModels: CliModelInfo[] = $state([]);
let _providerError = $state("");
let _providerFetchedAt: string | null = $state(null);
let _providerLoading = $state(false);
let _providerRequestSeq = 0;

function asProviderModel(m: {
  value?: string;
  /** Friendly name from the provider; shown as the secondary description only. */
  label?: string;
  description?: string;
  /** Reasoning levels the provider advertises for this model (`reasoning_levels`). */
  reasoningLevels?: string[];
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}): CliModelInfo | null {
  const value = (m.value ?? "").trim();
  if (!value) return null;
  const label = (m.label ?? "").trim();
  // Merge both provider spellings and drop duplicates/blanks. A model that advertises
  // reasoning levels supports effort; passing them through is what keeps the picker's
  // 思考深度 group enabled instead of greyed out (or hidden for provider-only lists).
  const levels = [
    ...new Set(
      [...(m.reasoningLevels ?? []), ...(m.supportedEffortLevels ?? [])]
        .map((level) => level.trim())
        .filter(Boolean),
    ),
  ];
  // Pickers show the raw provider id — that is exactly what `--model` receives. The
  // provider's display name (if any) stays as the secondary description.
  return {
    value,
    displayName: value,
    description: (m.description ?? "").trim() || (label && label !== value ? label : ""),
    supportsEffort: levels.length > 0 ? true : m.supportsEffort,
    supportedEffortLevels: levels.length > 0 ? levels : m.supportedEffortLevels,
    source: "provider",
  };
}

/** Point the shared provider catalog at a configuration. Idempotent for identical configs. */
export function setProviderModelSource(source: ProviderModelSource | null): void {
  const normalized = source
    ? {
        ...source,
        baseUrl: source.baseUrl.trim(),
        apiKey: source.apiKey?.trim() || undefined,
        refreshSecs: normalizeProviderRefreshSecs(source.refreshSecs),
        fallbackModels: (source.fallbackModels ?? [])
          .map((m) =>
            asProviderModel({
              value: m.value,
              label: m.displayName,
              description: m.description,
              supportsEffort: m.supportsEffort,
              supportedEffortLevels: m.supportedEffortLevels,
            }),
          )
          .filter((m): m is CliModelInfo => !!m),
      }
    : null;
  // Only the endpoint/auth shape defines the catalog identity. apiKey/interval changes keep
  // the fetched list and simply update the source (typing a key must not refetch per keystroke).
  const key = normalized ? `${normalized.agent}|${normalized.baseUrl}|${normalized.authStyle}` : "";
  if (key === _providerSourceKey) {
    if (
      normalized &&
      (normalized.apiKey !== _providerSource?.apiKey ||
        normalized.refreshSecs !== _providerSource?.refreshSecs)
    ) {
      _providerSource = normalized;
    }
    return;
  }
  _providerSourceKey = key;
  _providerSource = normalized;
  _providerModels = normalized?.fallbackModels ?? [];
  _providerError = "";
  _providerFetchedAt = null;
  _providerRequestSeq += 1; // invalidate in-flight requests from the previous source
  if (normalized?.baseUrl) void refreshProviderModels(true);
}

export function getProviderModelSource(): ProviderModelSource | null {
  return _providerSource;
}

export function getProviderRefreshSecs(): number {
  return normalizeProviderRefreshSecs(_providerSource?.refreshSecs);
}

export function getProviderModels(): CliModelInfo[] {
  return _providerModels;
}

export function getProviderModelsError(): string {
  return _providerError;
}

export function getProviderModelsFetchedAt(): string | null {
  return _providerFetchedAt;
}

export function isProviderModelsLoading(): boolean {
  return _providerLoading;
}

/** Fetch the configured provider's model list. Failures keep the last good list. */
export async function refreshProviderModels(_force = false): Promise<void> {
  const source = _providerSource;
  if (!source || !source.baseUrl) return;
  const seq = ++_providerRequestSeq;
  _providerLoading = true;
  try {
    const result = await api.listProviderModels({
      baseUrl: source.baseUrl,
      apiKey: source.apiKey,
      authStyle: source.authStyle,
    });
    if (seq !== _providerRequestSeq) return;
    _providerModels = result.models
      .map((m) =>
        asProviderModel({
          value: m.id,
          label: m.display_name,
          description: m.description,
          reasoningLevels: m.reasoning_levels,
        }),
      )
      .filter((m): m is CliModelInfo => !!m);
    _providerFetchedAt = result.fetched_at;
    _providerError = "";
    dbg("cli-info", "provider models loaded", { count: _providerModels.length });
  } catch (e) {
    if (seq !== _providerRequestSeq) return;
    _providerError = e instanceof Error ? e.message : String(e);
    dbgWarn("cli-info", "provider models fetch failed", e);
  } finally {
    if (seq === _providerRequestSeq) _providerLoading = false;
  }
}

/**
 * Start polling the provider catalog at the configured interval. Returns a cleanup function;
 * call from an `$effect` so the timer follows the source/interval. Refreshes immediately when
 * the tab becomes visible again.
 */
export function startProviderModelPolling(intervalSecs?: number): () => void {
  const secs = normalizeProviderRefreshSecs(intervalSecs ?? _providerSource?.refreshSecs);
  if (typeof window === "undefined") return () => {};
  const tick = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    void refreshProviderModels(true);
  };
  const onVisible = () => {
    if (typeof document !== "undefined" && !document.hidden) void refreshProviderModels(true);
  };
  const timer = setInterval(tick, secs * 1000);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

function withSource(models: CliModelInfo[], source: "provider" | "builtin"): CliModelInfo[] {
  return models.map((m) => (m.source ? m : { ...m, source }));
}

function dedupeModels(models: CliModelInfo[]): CliModelInfo[] {
  const seen = new Set<string>();
  const out: CliModelInfo[] = [];
  for (const m of models) {
    if (!m.value || seen.has(m.value)) continue;
    seen.add(m.value);
    out.push(m);
  }
  return out;
}

function isProviderActive(agent: "codex" | "claude"): boolean {
  return _providerSource?.agent === agent && !!_providerSource.baseUrl;
}

export function getCodexModels(): CliModelInfo[] {
  if (isProviderActive("codex")) {
    const provider = dedupeModels(withSource(_providerModels, "provider"));
    const pin = _codexProvider?.model;
    if (pin && !provider.some((m) => m.value === pin)) {
      return [
        {
          value: pin,
          displayName: pin,
          description: _codexProvider?.name ?? "",
          source: "provider",
        },
        ...provider,
      ];
    }
    return provider;
  }

  const base = withSource(_codex?.models ?? [], "builtin");
  const provider = _codexProvider;
  if (!provider || base.some((m) => m.value === provider.model)) return base;
  return [
    {
      value: provider.model,
      displayName: provider.model,
      description: provider.name,
      supportsEffort: undefined,
      supportedEffortLevels: undefined,
      supportsAdaptiveThinking: undefined,
      source: "builtin",
    },
    ...base,
  ];
}

/** The model the picker should treat as current when none is explicitly selected:
 *  a configured provider pins the model, so it wins over the catalog default. */
export function getCodexDefaultModel(): string | undefined {
  if (isProviderActive("codex")) {
    return _codexProvider?.model || getProviderModels()[0]?.value || _codex?.defaultModel;
  }
  return _codexProvider?.model ?? _codex?.defaultModel ?? undefined;
}

/**
 * Resolve the model list to show for an agent, folding in third-party provider models.
 *
 * - Codex → provider catalog while a provider is active (built-in hidden: it needs native
 *   Codex auth), else the live Codex catalog.
 * - Claude → "供应商" group (fetched, falling back to configured platform models) followed by
 *   the CLI's built-in aliases ("内置"), which map to provider models through the tier env.
 *   With no third-party platform, only the built-in aliases remain.
 */
export function getModelsForAgent(
  agent: string,
  opts: { platformModels?: CliModelInfo[]; merge?: boolean } = {},
): CliModelInfo[] {
  if (agent === "codex") return getCodexModels();

  const builtin = withSource(getCliModels(), "builtin");
  const platform = opts.platformModels ?? [];
  const providerActive = isProviderActive("claude");
  if (!providerActive && platform.length === 0) return builtin;

  const provider =
    _providerModels.length > 0
      ? withSource(_providerModels, "provider")
      : withSource(platform, "provider");
  return dedupeModels([...provider, ...builtin]);
}

export async function loadCodexModels(force = false): Promise<CodexModelList | null> {
  if (_codexLoaded && !force) return _codex;
  if (_codexLoading) return _codex; // dedupe concurrent calls
  _codexLoading = true;
  try {
    dbg("cli-info", "loading codex models", { force });
    _codex = await api.getCodexModels(force);
    _codexLoaded = true;
    dbg("cli-info", "loaded codex models", {
      models: _codex?.models.length,
      default: _codex?.defaultModel,
    });
  } catch (e) {
    dbgWarn("cli-info", "failed to load codex models", e);
  } finally {
    _codexLoading = false;
  }
  return _codex;
}

/**
 * Normalize the raw `model/list` catalog (CodexModel[]) into our flat CliModelInfo[].
 * Mirrors the backend `map_models` (codex_control.rs) so the live and pre-session paths
 * produce identical shapes: filter hidden, prefer `model` over `id` for the --model value,
 * flatten supportedReasoningEfforts → supportedEffortLevels, capture the isDefault model.
 */
function normalizeCodexModels(data: CodexModel[]): CodexModelList {
  const models: CliModelInfo[] = [];
  let defaultModel: string | undefined;

  for (const m of data) {
    if (m.hidden) continue;
    const value = m.model || m.id;
    if (!value) continue;

    const effortLevels = (m.supportedReasoningEfforts ?? [])
      .map((e) => e.reasoningEffort)
      .filter((s): s is string => !!s);

    if (m.isDefault) defaultModel = value;

    models.push({
      value,
      displayName: m.displayName || value,
      description: m.description ?? "",
      supportsEffort: effortLevels.length > 0,
      supportedEffortLevels: effortLevels.length > 0 ? effortLevels : undefined,
    });
  }

  return { models, defaultModel };
}

/**
 * Refresh the Codex model catalog from a LIVE app-server session (control `model_list`).
 * The live session is authoritative for the model it's actually running, so its result
 * upgrades the pre-session catalog populated by loadCodexModels (same `_codex` cache, so
 * all pickers see it). Fire-and-forget; never throws. No-op if the session yields no models.
 */
export async function loadCodexModelsLive(runId: string): Promise<void> {
  try {
    dbg("models", "loading codex models (live)", { runId });
    const { data } = await api.listCodexModels(runId);
    const list = normalizeCodexModels(data ?? []);
    // Empty catalog => session not ready / old CLI without model/list. Keep the existing
    // (pre-session) cache rather than blanking the pickers.
    if (list.models.length === 0) {
      dbgWarn("models", "live codex model/list returned no models, keeping cache", { runId });
      return;
    }
    _codex = list;
    _codexLoaded = true;
    dbg("models", "loaded codex models (live)", {
      models: list.models.length,
      default: list.defaultModel,
    });
  } catch (e) {
    dbgWarn("models", "failed to load codex models (live)", e);
  }
}

// ── CLI Version Info ──

export interface CliVersionInfo {
  installed?: string;
  channel?: string;
  latest?: string;
  stable?: string;
}

let _versionInfo: CliVersionInfo | null = $state(null);
let _versionLoading = $state(false);

// ── Codex Version (global cache) ──
let _codexVersion: string | null = $state(null);
export function getCodexVersion(): string | null {
  return _codexVersion;
}

export function getCliVersionInfo_cached(): CliVersionInfo | null {
  return _versionInfo;
}

export function isCliVersionLoading(): boolean {
  return _versionLoading;
}

/** Update the cached installed version (e.g. after CLI self-updates during a session). */
export function updateInstalledVersion(version: string): void {
  if (!version || !_versionInfo) return;
  if (_versionInfo.installed === version) return;
  dbg("cli-info", "updateInstalledVersion", { from: _versionInfo.installed, to: version });
  _versionInfo = { ..._versionInfo, installed: version };
}

export async function loadCliVersionInfo(): Promise<void> {
  if (_versionLoading) return;
  _versionLoading = true;
  try {
    dbg("cli-info", "loadCliVersionInfo");
    const [cliCheck, codexCheck, distTags, cliConfig] = await Promise.all([
      api.checkAgentCli("claude").catch(() => null),
      api.checkAgentCli("codex").catch(() => null),
      api.getCliDistTags().catch(() => ({ latest: undefined, stable: undefined })),
      api.getCliConfig().catch((): Record<string, unknown> => ({})),
    ]);

    // Cache Codex version before Claude early return
    _codexVersion = codexCheck?.version ?? null;

    if (!cliCheck?.found) {
      _versionInfo = null;
      dbg("cli-info", "loadCliVersionInfo: CLI not found");
      return;
    }

    _versionInfo = {
      installed: cliCheck.version ?? undefined,
      channel: ((cliConfig as Record<string, unknown>).autoUpdatesChannel as string) ?? undefined,
      latest: distTags.latest ?? undefined,
      stable: distTags.stable ?? undefined,
    };
    dbg("cli-info", "loadCliVersionInfo done", _versionInfo);
  } catch (e) {
    dbgWarn("cli-info", "loadCliVersionInfo failed", e);
  } finally {
    _versionLoading = false;
  }
}
