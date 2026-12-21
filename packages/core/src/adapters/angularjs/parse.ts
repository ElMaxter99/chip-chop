import { parse as babelParse } from "@babel/parser";
import { parse as looseParse } from "acorn-loose";
import { contentHash } from "../../contracts/index.js";
import type { Loc } from "./facts.js";

/** ESTree node from either parser. Kept loose: the extractor checks `type` before reading fields. */
export interface Node {
  type: string;
  start: number;
  end: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

export interface ParsedScript {
  program: Node;
  /** ok: valid. recovered: Babel reported errors but built the whole tree. loose: broken file, best effort. */
  quality: "ok" | "recovered" | "loose";
  error?: { message: string; offset: number };
}

/**
 * Babel reads modern JavaScript and TypeScript with exact positions. When a file is broken beyond
 * its recovery, acorn-loose still yields a tree, so the valid parts of the file are not lost.
 */
export function parseScript(text: string, path: string): ParsedScript {
  const typescript = /\.[cm]?tsx?$/i.test(path);
  try {
    const file = babelParse(text, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
      allowSuperOutsideMethod: true,
      allowUndeclaredExports: true,
      errorRecovery: true,
      attachComment: false,
      plugins: [["estree", { classFeatures: true }], "decorators-legacy", ...(typescript ? (["typescript"] as const) : [])],
    });
    const first = file.errors?.[0] as unknown as { message?: string; loc?: { index?: number } } | undefined;
    const program = file.program as unknown as Node;
    return first ? { program, quality: "recovered", error: describe(first) } : { program, quality: "ok" };
  } catch (error) {
    const program = looseParse(text, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true }) as unknown as Node;
    return { program, quality: "loose", error: describe(error as { message?: string; loc?: { index?: number } }) };
  }
}

function describe(error: { message?: string; loc?: { index?: number } }): { message: string; offset: number } {
  return { message: (error.message ?? "syntax error").split("\n")[0]!.replace(/\s*\(\d+:\d+\)$/, ""), offset: error.loc?.index ?? 0 };
}

/** AngularJS expression (`vm.save(x); open = true`). Filters (`a | f`) parse as a bitwise or. */
export function parseExpression(source: string): Node | undefined {
  try {
    const text = source.replace(/^\s*::/, "");
    return babelParse(text, { sourceType: "script", plugins: ["estree"], attachComment: false }).program as unknown as Node;
  } catch {
    // `{ active: isActive }` is an object for AngularJS and a block for JavaScript.
    try {
      return babelParse(`(${source})`, { sourceType: "script", plugins: ["estree"], attachComment: false }).program as unknown as Node;
    } catch {
      return undefined;
    }
  }
}

const SKIPPED_KEYS = new Set([
  "type", "start", "end", "loc", "range", "extra", "errors", "comments", "tokens", "leadingComments", "trailingComments",
  "innerComments", "typeAnnotation", "returnType", "typeParameters", "typeArguments", "superTypeParameters", "implements",
]);

export function children(node: Node): Node[] {
  const out: Node[] = [];
  for (const key of Object.keys(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = node[key] as unknown;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === "object" && typeof (item as Node).type === "string") out.push(item as Node);
    }
  }
  return out;
}

/** Narrower than Node so that a negative check does not discard the type. */
type FunctionNode = Node & { type: "FunctionExpression" | "ArrowFunctionExpression" | "FunctionDeclaration" };
type ClassNode = Node & { type: "ClassExpression" | "ClassDeclaration" };

export const isFunction = (node: Node | undefined | null): node is FunctionNode =>
  !!node && (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration");
export const isClass = (node: Node | undefined | null): node is ClassNode => !!node && (node.type === "ClassExpression" || node.type === "ClassDeclaration");

/** Removes wrappers that do not change the value: TypeScript casts, optional chains, parentheses. */
export function unwrap(node: Node | undefined | null): Node | undefined {
  let current = node ?? undefined;
  while (current && ["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion", "TSSatisfiesExpression", "ChainExpression", "ParenthesizedExpression"].includes(current.type)) {
    current = current.expression as Node;
  }
  return current;
}

/** Property name of a member expression or object key, when it is static. */
export function keyName(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "MemberExpression") return node.computed ? literalString(node.property) : (node.property?.name as string | undefined);
  if (node.computed) return literalString(node.key);
  return (node.key?.name as string | undefined) ?? literalString(node.key);
}

export function literalString(node: Node | undefined | null): string | undefined {
  const n = unwrap(node);
  if (n?.type === "Literal" && (typeof n.value === "string" || typeof n.value === "number")) return String(n.value);
  if (n?.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0]?.value?.cooked ?? undefined;
  return undefined;
}

/** Turns offsets into positions; one per file. */
export class Locator {
  private readonly starts: number[] = [0];
  constructor(private readonly text: string) {
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }

  at(start: number, end: number): Loc {
    const from = this.position(start);
    const to = this.position(Math.max(start, end));
    return { line: from.line, column: from.column, endLine: to.line, endColumn: to.column, hash: contentHash(this.text.slice(start, end)) };
  }

  private position(offset: number): { line: number; column: number } {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: offset - this.starts[low]! + 1 };
  }
}
