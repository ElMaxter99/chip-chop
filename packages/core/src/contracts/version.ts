// Version of the reorientation contracts (W0). See docs/adr/0001-reorientation-contracts.md.
//
// Rules (semver over the serialized artifacts, not over the TypeScript API):
//  - PATCH: wording, docs, stricter validation of something that was always invalid.
//  - MINOR: additive optional fields or new enum members that readers can ignore.
//  - MAJOR: anything that changes the meaning of stored data, renames or removes a field,
//    or changes how a deterministic id is computed. Needs a new ADR and a migration.
// Every stored artifact carries `schemaVersion` so readers can refuse what they do not understand.

export const CONTRACTS_VERSION = "1.1.0" as const;
// 1.1.0 (MINOR): runtime isolation and static files of a session (session.ts). Nothing persisted changes.
export const CONTRACTS_MAJOR = 1 as const;

/** JSON Schema ids of the v1 contracts (files in packages/schemas/contracts/v1). */
export const CONTRACT_SCHEMA_IDS = {
  common: "urn:chip-chop:contract:v1:common",
  revision: "urn:chip-chop:contract:v1:revision",
  inventory: "urn:chip-chop:contract:v1:inventory",
  fixtureSet: "urn:chip-chop:contract:v1:fixture-set",
  unknown: "urn:chip-chop:contract:v1:unknown",
  snapshot: "urn:chip-chop:contract:v1:snapshot",
  comparison: "urn:chip-chop:contract:v1:comparison",
  runMetrics: "urn:chip-chop:contract:v1:run-metrics",
} as const;

export type ContractKind = keyof Omit<typeof CONTRACT_SCHEMA_IDS, "common">;

/** File name of each schema inside packages/schemas/contracts/v1. */
export const CONTRACT_SCHEMA_FILES: Record<ContractKind | "common", string> = {
  common: "common.schema.json",
  revision: "revision.schema.json",
  inventory: "inventory.schema.json",
  fixtureSet: "fixture-set.schema.json",
  unknown: "unknown.schema.json",
  snapshot: "snapshot.schema.json",
  comparison: "comparison.schema.json",
  runMetrics: "run-metrics.schema.json",
};

/** A reader accepts any artifact with the same MAJOR version. */
export function isCompatibleSchemaVersion(version: string): boolean {
  const major = Number(/^(\d+)\.\d+\.\d+$/.exec(version)?.[1]);
  return major === CONTRACTS_MAJOR;
}
