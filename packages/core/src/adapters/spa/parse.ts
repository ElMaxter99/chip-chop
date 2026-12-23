import { parse as babelParse } from "@babel/parser";
import { parse as looseParse } from "acorn-loose";
import { children, isFunction, type Node, type ParsedScript } from "../angularjs/parse.js";

/** Same contract as the AngularJS parser, with JSX. A `.ts` file never has it: `<T>x` is a cast there. */
export function parseModule(text: string, path: string): ParsedScript {
  const typescript = /\.[cm]?tsx?$/i.test(path);
  const jsx = !/\.[cm]?ts$/i.test(path);
  const describe = (error: { message?: string; loc?: { index?: number } }): { message: string; offset: number } =>
    ({ message: (error.message ?? "syntax error").split("\n")[0]!.replace(/\s*\(\d+:\d+\)$/, ""), offset: error.loc?.index ?? 0 });
  try {
    const file = babelParse(text, {
      sourceType: "module", allowReturnOutsideFunction: true, allowSuperOutsideMethod: true, allowUndeclaredExports: true, errorRecovery: true, attachComment: false,
      plugins: [["estree", { classFeatures: true }], "decorators-legacy", ...(typescript ? (["typescript"] as const) : (["flow"] as const)), ...(jsx ? (["jsx"] as const) : [])],
    });
    const program = file.program as unknown as Node;
    const first = file.errors?.[0] as unknown as { message?: string; loc?: { index?: number } } | undefined;
    return first ? { program, quality: "recovered", error: describe(first) } : { program, quality: "ok" };
  } catch (error) {
    const program = looseParse(text, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true }) as unknown as Node;
    return { program, quality: "loose", error: describe(error as { message?: string; loc?: { index?: number } }) };
  }
}

/** A name that a function (or a module) creates, and one of the values it may hold. */
export type Declaration =
  | { kind: "value"; pattern: Node; init?: Node }
  | { kind: "definition"; name: string; node: Node }
  /** Assigned later: another possible value. `init` is missing when it is not a plain assignment. */
  | { kind: "assignment"; name: string; init?: Node }
  /** Changed from inside another function: when that happens is not known. */
  | { kind: "late"; name: string };

const cache = new WeakMap<Node, Declaration[]>();

/** Declarations of a function body or program. Blocks are merged into their function: a repeated name has several values. */
export function declarationsOf(body: Node): Declaration[] {
  const known = cache.get(body);
  if (known) return known;
  const out: Declaration[] = [];
  const visit = (node: Node, inner: boolean): void => {
    if (!inner) {
      if (node.type === "VariableDeclarator") out.push({ kind: "value", pattern: node.id as Node, ...(node.init ? { init: node.init as Node } : {}) });
      if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration" || node.type === "TSEnumDeclaration") {
        if (node.id?.name) out.push({ kind: "definition", name: node.id.name as string, node });
      }
      if (node.type === "CatchClause" && node.param) out.push({ kind: "value", pattern: node.param as Node });
    }
    if (node.type === "AssignmentExpression" && node.left?.type === "Identifier") {
      const name = node.left.name as string;
      out.push(inner ? { kind: "late", name } : { kind: "assignment", name, ...(node.operator === "=" ? { init: node.right as Node } : {}) });
    }
    if (node.type === "UpdateExpression" && node.argument?.type === "Identifier") out.push({ kind: inner ? "late" : "assignment", name: node.argument.name as string });
    const nested = inner || ((isFunction(node) || node.type === "ClassDeclaration" || node.type === "ClassExpression") && node !== body);
    for (const child of children(node)) visit(child, nested);
  };
  // A nested class or function declares its own name here, so the check goes before going into it.
  visit(body, false);
  cache.set(body, out);
  return out;
}

/** What the function gives back, without entering the functions inside it. */
export function returnsOf(fn: Node): Node[] {
  if (fn.body?.type !== "BlockStatement") return fn.body ? [fn.body as Node] : [];
  const out: Node[] = [];
  const visit = (node: Node): void => {
    if (isFunction(node) || node.type === "ClassDeclaration" || node.type === "ClassExpression") return;
    if (node.type === "ReturnStatement") {
      if (node.argument) out.push(node.argument as Node);
      return;
    }
    children(node).forEach(visit);
  };
  visit(fn.body as Node);
  return out;
}
