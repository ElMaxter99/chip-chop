import { helpText, supportedFlags } from "../aiInfo.js";
import type { ParserKind } from "../aiUsage.js";
import type { ResolverCapabilities } from "../contracts/index.js";
import { resolveCommand } from "../tools.js";
import type { ProviderConfig } from "../types.js";
import { runCli } from "./process.js";

export type ProviderId = ParserKind;

export interface ProviderProfile {
  capabilities: ResolverCapabilities;
  /** What a person must know before giving consent. */
  notes: string[];
}

/**
 * What each CLI really does (checked with Claude Code 2.1.354, Copilot CLI 1.0.129 and Codex 0.179.0
 * against a local fake model server). None stops before exceeding a cost limit: they learn the cost
 * of a response once it has been paid, so `enforcesHardBudget` is false for all of them.
 */
export const PROVIDER_PROFILES: Record<ProviderId, ProviderProfile> = {
  claude: {
    capabilities: { reportsTokens: true, reportsCost: true, enforcesHardBudget: false },
    notes: ["El límite en dólares es blando: Claude Code lo comprueba después de cada respuesta, así que una respuesta puede superarlo."],
  },
  copilot: {
    capabilities: { reportsTokens: true, reportsCost: false, enforcesHardBudget: false },
    notes: [
      "Copilot informa AI credits, no dólares: no se puede aplicar un límite en dólares.",
      "El límite de AI credits es blando y su mínimo es 30: una respuesta puede superarlo.",
    ],
  },
  codex: {
    capabilities: { reportsTokens: true, reportsCost: false, enforcesHardBudget: false },
    notes: [
      "Codex informa tokens, pero no el coste, y no tiene límite de gasto.",
      "Codex añade tus instrucciones globales (~/.codex/AGENTS.md) si existen, pero no lee tu config.toml: elige aquí el modelo.",
      "Codex conserva una herramienta para escribir mensajes (message_user); no da acceso a archivos, terminal ni red.",
    ],
  },
};

export type UnavailableReason = "unsupported-provider" | "not-installed" | "isolation-unsupported";

export class ResolverUnavailableError extends Error {
  constructor(readonly reason: UnavailableReason, message: string) {
    super(message);
    this.name = "ResolverUnavailableError";
  }
}

export interface ProviderCli {
  provider: ProviderId;
  path: string;
  env: Record<string, string>;
  /** Arguments of one call. The prompt goes by stdin. */
  args(options: { model?: string; maxCostUsd?: number; maxAiCredits?: number }): string[];
}

/** Codex features that give the model something to act with. Those the installed version has are turned off. */
const CODEX_TOOL_FEATURES = [
  "shell_tool", "unified_exec", "view_image", "apps", "plugins", "multi_agent", "multi_agent_v2", "goals", "hooks", "memories",
  "image_generation", "browser_use", "browser_use_external", "computer_use",
];

/**
 * Finds the CLI and checks that this version can run without tools. It only runs its help commands,
 * never the model. If the isolation flags are missing it refuses instead of running with access.
 * Settings of ai.yaml that could reopen access (extraArgs, allowedTools, sandbox…) are ignored.
 */
export async function locateProvider(config: ProviderConfig, signal?: AbortSignal): Promise<ProviderCli> {
  if (config.type === "custom") throw new ResolverUnavailableError("unsupported-provider", "a custom provider cannot guarantee a closed context");
  const provider = config.type;
  const found = await resolveCommand(config.command ?? provider);
  signal?.throwIfAborted();
  if (!found) throw new ResolverUnavailableError("not-installed", `${provider} was not found`);
  const { path } = found;
  const env = config.env ?? {};
  const requireFlags = (flags: Set<string>, needed: string[]): void => {
    const missing = needed.filter((f) => !flags.has(f));
    if (missing.length) throw new ResolverUnavailableError("isolation-unsupported", `this version of ${provider} cannot run without tools (missing ${missing.join(", ")}); update it`);
  };

  if (provider === "claude") {
    const flags = await supportedFlags(path, signal);
    requireFlags(flags, ["--tools", "--strict-mcp-config"]);
    const optional = ["--safe-mode", "--no-session-persistence"].filter((f) => flags.has(f));
    return {
      provider, path, env,
      args: ({ model, maxCostUsd }) => [
        "-p", ...(model ? ["--model", model] : []), "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", ...optional,
        ...(maxCostUsd !== undefined && flags.has("--max-budget-usd") ? ["--max-budget-usd", String(maxCostUsd)] : []),
      ],
    };
  }

  if (provider === "copilot") {
    const flags = await supportedFlags(path, signal);
    requireFlags(flags, ["--available-tools", "--deny-tool", "--disable-builtin-mcps"]);
    const optional = ["--no-custom-instructions", "--no-ask-user", "--no-auto-update"].filter((f) => flags.has(f));
    return {
      provider, path, env,
      args: ({ model, maxAiCredits }) => [
        ...(model ? ["--model", model] : []), "--output-format", "json", "--available-tools=", "--deny-tool=shell", "--deny-tool=write", "--disable-builtin-mcps", ...optional,
        ...(maxAiCredits !== undefined && flags.has("--max-ai-credits") ? ["--max-ai-credits", String(maxAiCredits)] : []),
      ],
    };
  }

  const [help, features] = await Promise.all([
    helpText(path, "exec", signal),
    runCli({ path, args: ["features", "list"], env, timeoutMs: 20_000 }, signal),
  ]);
  signal?.throwIfAborted();
  const flags = new Set([...help.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)].map((m) => m[0]));
  requireFlags(flags, ["--sandbox", "--ignore-user-config", "--ephemeral", "--disable"]);
  const available = new Set(features.stdout.split("\n").filter((l) => !/\sremoved\s/.test(l)).map((l) => l.trim().split(/\s+/)[0]!));
  if (!available.has("shell_tool")) throw new ResolverUnavailableError("isolation-unsupported", "this version of codex cannot turn off its terminal; update it");
  const disable = CODEX_TOOL_FEATURES.filter((f) => available.has(f)).flatMap((f) => ["--disable", f]);
  return {
    provider, path, env,
    args: ({ model }) => [
      "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--color", "never", "--json", "--ephemeral", "--ignore-user-config",
      ...(flags.has("--ignore-rules") ? ["--ignore-rules"] : []), ...disable, "-c", "web_search=disabled", ...(model ? ["--model", model] : []), "-",
    ],
  };
}
