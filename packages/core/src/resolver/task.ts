import { contentHash } from "../contracts/index.js";
import type { FragmentRef, ResolutionTask, SourceRange, SourceTree, Unknown, UnknownCategory } from "../contracts/index.js";

const HANDLER = "urn:chip-chop:contract:v1:fixture-set#/$defs/handler";

/** Categories with a contract to validate the answer against. The rest are resolved by a person. */
const QUESTIONS: Partial<Record<UnknownCategory, { schema: string; instructions: string }>> = {
  "missing-fixture": { schema: HANDLER, instructions: "Write one mock handler for the request in the question. Use invented data with the fields the code reads." },
  "response-shape": { schema: HANDLER, instructions: "Write one mock handler whose response has the fields the code reads. Use invented data." },
  "dynamic-endpoint": { schema: HANDLER, instructions: "Work out the URL pattern that the code builds and write one mock handler for it. Use :name for variable segments and invented data." },
  "dynamic-route": { schema: "urn:chip-chop:contract:v1:inventory#/$defs/route", instructions: "Work out the route that the code registers. Use :name for parameters, rt_0000000000000000 as id and [] as componentIds: Chip Chop fills them in." },
  "build-recipe": { schema: "urn:chip-chop:contract:v1:revision#/$defs/buildRecipe", instructions: "Say how to install, build and serve this application locally, using only commands that the fragments show." },
  locator: { schema: "urn:chip-chop:contract:v1:common#/$defs/locator", instructions: "Give the most robust locator of the element: testId, then role and name, then selector." },
};

export const canAskAi = (category: UnknownCategory): boolean => category in QUESTIONS;

/**
 * Loads only the fragments the unknown points to. null = no AI question for this category.
 * Throws if a fragment no longer matches its hash: the evidence is stale and must be raised again.
 */
export async function createTask(unknown: Unknown, tree: Pick<SourceTree, "read" | "hash">): Promise<ResolutionTask | null> {
  const question = QUESTIONS[unknown.category];
  if (!question) return null;
  const fragments: ResolutionTask["fragments"] = [];
  for (const ref of unknown.fragments) fragments.push({ file: ref.file, ...(ref.range ? { range: ref.range } : {}), text: await readFragment(ref, tree) });
  return { unknown, fragments, expectedSchema: question.schema, instructions: question.instructions };
}

async function readFragment(ref: FragmentRef, tree: Pick<SourceTree, "read" | "hash">): Promise<string> {
  const text = await tree.read(ref.file);
  const exact = ref.range && sliceColumns(text, ref.range);
  if (exact !== undefined && ref.hash === contentHash(exact)) return exact;
  const part = ref.range ? text.split(/\r?\n/).slice(ref.range.startLine - 1, ref.range.endLine ?? ref.range.startLine).join("\n") : text;
  // The contract does not say what `hash` covers: the exact columns (W1), the whole lines or the file.
  const known = ref.hash === contentHash(part) || ref.hash === contentHash(part.trim()) || ref.hash === (await tree.hash(ref.file));
  if (!known) throw new Error(`stale fragment: ${ref.file} changed since the unknown was raised`);
  return part;
}

/** Text between two columns, 1-based and with the end excluded, with its original line endings. */
function sliceColumns(text: string, range: SourceRange): string | undefined {
  if (range.startColumn === undefined || range.endColumn === undefined) return undefined;
  const lines = text.split("\n");
  const offset = (line: number, column: number): number => lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
  return text.slice(offset(range.startLine, range.startColumn), offset(range.endLine ?? range.startLine, range.endColumn));
}
