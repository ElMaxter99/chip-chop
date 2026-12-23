import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { schemasDir } from "../paths.js";
import { CONTRACT_SCHEMA_FILES, CONTRACT_SCHEMA_IDS, isCompatibleSchemaVersion, type ContractKind } from "./version.js";
import type { AppInventory } from "./inventory.js";
import type { ComparisonReport } from "./comparison.js";
import type { FixtureSet } from "./mocks.js";
import type { ProjectRevision } from "./revision.js";
import type { RevisionSnapshot } from "./snapshot.js";
import type { RunMetrics } from "./metrics.js";
import type { Unknown } from "./unknowns.js";

// Runtime validation of serialized contracts against packages/schemas/contracts/v1
// (copied to packages/core/assets/schemas/contracts/v1 by scripts/sync-assets.mjs).

const require = createRequire(import.meta.url);
const Ajv2020 = (require("ajv/dist/2020") as { default: new (o: object) => AjvLike }).default;

interface AjvLike {
  addSchema(schema: object): void;
  getSchema(ref: string): ValidateFn | undefined;
}
interface ValidateFn {
  (data: unknown): boolean;
  errors?: { instancePath: string; message?: string }[] | null;
}

export interface ContractTypes {
  revision: ProjectRevision;
  inventory: AppInventory;
  fixtureSet: FixtureSet;
  unknown: Unknown;
  snapshot: RevisionSnapshot;
  comparison: ComparisonReport;
  runMetrics: RunMetrics;
}

export const contractSchemasDir = (): string => join(schemasDir, "contracts", "v1");

let ajv: AjvLike | undefined;

function instance(): AjvLike {
  if (ajv) return ajv;
  const next = new Ajv2020({ strict: true, strictRequired: false, allErrors: true, validateFormats: false });
  for (const file of Object.values(CONTRACT_SCHEMA_FILES)) {
    next.addSchema(JSON.parse(readFileSync(join(contractSchemasDir(), file), "utf8")) as object);
  }
  ajv = next;
  return next;
}

/** Validates against a schema id or sub-schema ref, e.g. `urn:chip-chop:contract:v1:fixture-set#/$defs/handler`. */
export function validateRef(ref: string, data: unknown): string[] {
  const fn = instance().getSchema(ref);
  if (!fn) throw new Error(`unknown contract schema: ${ref}`);
  if (fn(data)) return [];
  return (fn.errors ?? []).map((e) => `${e.instancePath || "(root)"}: ${e.message ?? "invalid"}`);
}

/** Schema errors plus the version gate. Empty = valid. */
export function validateContract(kind: ContractKind, data: unknown): string[] {
  const errors = validateRef(CONTRACT_SCHEMA_IDS[kind], data);
  const version = (data as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof version === "string" && !isCompatibleSchemaVersion(version)) errors.push(`/schemaVersion: ${version} is not readable by contracts v1`);
  return errors;
}

export class ContractValidationError extends Error {
  constructor(readonly kind: ContractKind, readonly errors: string[]) {
    super(`invalid ${kind}: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? ` (+${errors.length - 5})` : ""}`);
  }
}

/** Parses untrusted data (files on disk, AI answers) into a typed contract or throws. */
export function assertContract<K extends ContractKind>(kind: K, data: unknown): ContractTypes[K] {
  const errors = validateContract(kind, data);
  if (errors.length) throw new ContractValidationError(kind, errors);
  return data as ContractTypes[K];
}
