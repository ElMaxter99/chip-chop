// Public surface of W6: optional AI for one unknown at a time. Nothing here runs unless a person asks.
export { CliResolver, MAX_REPAIRS, type CliResolverOptions } from "./cli-resolver.js";
export { PROVIDER_PROFILES, ResolverUnavailableError, type ProviderId, type ProviderProfile, type UnavailableReason } from "./providers.js";
export { ResolutionSession, type ResolutionResult, type ResolutionSessionOptions, type RunOptions, type SkipReason } from "./session.js";
export { ResolutionStore } from "./store.js";
export { canAskAi, createTask } from "./task.js";
