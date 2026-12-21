import { createRequire } from "node:module";
import type { JsonSchemaObject } from "../contracts/index.js";

const require = createRequire(import.meta.url);
type Check = ((data: unknown) => boolean) & { errors?: { instancePath: string; message?: string }[] | null };
const Ajv2020 = (require("ajv/dist/2020") as { default: new (o: object) => { compile(schema: object): Check } }).default;

/**
 * Compiles a payload schema of a handler contract. Returns a function giving the errors of a value.
 * Throws when the schema itself is not usable.
 */
export function payloadCheck(schema: JsonSchemaObject): (data: unknown) => string[] {
  // A fresh instance per schema: two handlers may carry the same $id. $schema may name another draft.
  const { $schema: _ignored, ...rest } = schema;
  const check = new Ajv2020({ strict: false, allErrors: true, validateFormats: false, logger: false }).compile(rest);
  return (data) => (check(data) ? [] : (check.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message ?? "invalid"}`));
}
