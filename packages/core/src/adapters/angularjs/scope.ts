import { children, isClass, isFunction, keyName, literalString, unwrap, type Node } from "./parse.js";

export interface ScopedNode {
  node: Node;
  scope: Scope;
}

/** What is known about a variable: every value assigned to it anywhere in the file. */
export interface Binding {
  values: ScopedNode[];
  /** Changed in a way that is not a plain assignment (`+=`, `for...in`, destructuring). */
  opaque: boolean;
  param?: { fn: string; index: number };
  /** Injected dependency. */
  token?: string;
  /** Properties written separately from the value itself. Undefined key means a computed write. */
  memberWrites?: Set<string | undefined>;
  imported?: { from: string; name: string };
  /** Value while a `forEach` over a literal list is being unrolled. */
  element?: ScopedNode;
}

/** Function-level scopes: block scopes are merged into their function, repeated names add values. */
export class Scope {
  readonly bindings = new Map<string, Binding>();
  constructor(readonly parent: Scope | undefined, readonly fn: Node | undefined) {}

  lookup(name: string): Binding | undefined {
    return this.bindings.get(name) ?? this.parent?.lookup(name);
  }

  declare(name: string): Binding {
    let binding = this.bindings.get(name);
    if (!binding) this.bindings.set(name, (binding = { values: [], opaque: false }));
    return binding;
  }
}

export const functionKey = (fn: Node): string => `f${fn.start}`;

export interface ScopeTree {
  root: Scope;
  /** Scope of the parameters and body of each function. */
  of: Map<Node, Scope>;
  /** `Name.$inject = [...]`. */
  injections: Map<string, Node>;
  /** `Name.prototype.method = function`. */
  prototypes: Map<string, { name: string; node: Node }[]>;
}

export function buildScopes(program: Node): ScopeTree {
  const tree: ScopeTree = { root: new Scope(undefined, undefined), of: new Map(), injections: new Map(), prototypes: new Map() };
  const memberWrites: { owner: string; key?: string; scope: Scope }[] = [];
  const assignments: { name: string; node: Node | undefined; scope: Scope }[] = [];

  const visit = (node: Node, scope: Scope): void => {
    switch (node.type) {
      case "ImportDeclaration":
        for (const s of node.specifiers as Node[]) {
          const name = s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : ((s.imported.name ?? s.imported.value) as string);
          scope.declare(s.local.name as string).imported = { from: String(node.source.value), name };
        }
        return;
      case "VariableDeclarator": {
        const id = node.id as Node;
        if (id.type === "Identifier") {
          const binding = scope.declare(id.name as string);
          if (node.init) binding.values.push({ node: node.init as Node, scope });
        } else declarePattern(id, scope);
        break;
      }
      case "FunctionDeclaration":
      case "ClassDeclaration":
        if (node.id) scope.declare(node.id.name as string).values.push({ node, scope });
        break;
      case "AssignmentExpression": {
        const left = unwrap(node.left as Node)!;
        if (left.type === "Identifier") assignments.push({ name: left.name as string, node: node.operator === "=" ? (node.right as Node) : undefined, scope });
        else if (left.type === "MemberExpression") {
          recordMember(tree, left, node.right as Node);
          const owner = unwrap(left.object as Node);
          if (owner?.type === "Identifier") {
            const key = keyName(left);
            memberWrites.push({ owner: owner.name as string, scope, ...(key === undefined ? {} : { key }) });
          }
        }
        break;
      }
      case "UpdateExpression":
        if (node.argument.type === "Identifier") assignments.push({ name: node.argument.name as string, node: undefined, scope });
        break;
      case "ForInStatement":
      case "ForOfStatement": {
        const left = node.left as Node;
        const id = left.type === "VariableDeclaration" ? (left.declarations[0].id as Node) : left;
        if (id.type === "Identifier") scope.declare(id.name as string).opaque = true;
        break;
      }
    }
    if (isFunction(node)) {
      const inner = new Scope(scope, node);
      tree.of.set(node, inner);
      (node.params as Node[]).forEach((raw, index) => {
        const param = parameterName(raw);
        if (param) inner.declare(param).param = { fn: functionKey(node), index };
        else declarePattern(raw, inner);
      });
      scope = inner;
    }
    for (const child of children(node)) visit(child, scope);
  };
  visit(program, tree.root);
  for (const a of assignments) {
    const binding = a.scope.lookup(a.name);
    if (!binding) continue;
    if (a.node) binding.values.push({ node: a.node, scope: a.scope });
    else binding.opaque = true;
  }
  for (const { owner, scope, key } of memberWrites) {
    const binding = scope.lookup(owner);
    if (binding) (binding.memberWrites ??= new Set()).add(key);
  }
  return tree;
}

/** Name of a parameter, through defaults and TypeScript `constructor(private api: Api)`. */
export function parameterName(param: Node): string | undefined {
  const node = param.type === "TSParameterProperty" ? (param.parameter as Node) : param;
  const target = node.type === "AssignmentPattern" ? (node.left as Node) : node;
  return target.type === "Identifier" ? (target.name as string) : undefined;
}

function declarePattern(pattern: Node, scope: Scope): void {
  if (pattern.type === "Identifier") scope.declare(pattern.name as string).opaque = true;
  else if (pattern.type === "Property") declarePattern(pattern.value as Node, scope);
  else if (pattern.type === "AssignmentPattern") declarePattern(pattern.left as Node, scope);
  else children(pattern).forEach((child) => declarePattern(child, scope));
}

function recordMember(tree: ScopeTree, left: Node, right: Node): void {
  const object = unwrap(left.object as Node)!;
  const name = keyName(left);
  if (!name) return;
  if (object.type === "Identifier" && name === "$inject") tree.injections.set(object.name as string, right);
  const add = (owner: string, method: string, node: Node): void => void tree.prototypes.set(owner, [...(tree.prototypes.get(owner) ?? []), { name: method, node }]);
  if (object.type === "MemberExpression" && keyName(object) === "prototype" && object.object.type === "Identifier") add(object.object.name as string, name, right);
  if (object.type === "Identifier" && name === "prototype" && right.type === "ObjectExpression") {
    for (const p of right.properties as Node[]) {
      const key = p.type === "Property" ? keyName(p) : undefined;
      if (key) add(object.name as string, key, p.value as Node);
    }
  }
}

export interface ResolvedFunction {
  /** Function or class. */
  node: Node;
  /** Scope where it is written. */
  scope: Scope;
  /** Dependency names, by parameter position. */
  tokens: string[];
  tokenNodes: Node[];
}

/** Follows identifiers and `['dep', fn]` until the function or class, with its injected names. */
export function resolveFunction(tree: ScopeTree, start: Node | undefined, scope: Scope, depth = 0): ResolvedFunction | { imported: { from: string; name: string } } | undefined {
  const node = unwrap(start);
  if (!node || depth > 8) return undefined;
  if (node.type === "ArrayExpression") {
    const items = node.elements as (Node | null)[];
    const last = items[items.length - 1];
    if (!last) return undefined;
    const target = resolveFunction(tree, last, scope, depth + 1);
    const names = items.slice(0, -1).map((i) => literalString(i));
    if (!target || "imported" in target || names.some((n) => n === undefined)) return target;
    return { ...target, tokens: names as string[], tokenNodes: items.slice(0, -1) as Node[] };
  }
  if (node.type === "Identifier") {
    const binding = scope.lookup(node.name as string);
    if (binding?.imported) return { imported: binding.imported };
    const value = binding?.values.find((v) => ["ArrayExpression", "Identifier", "CallExpression", "MemberExpression"].includes(unwrap(v.node)?.type ?? "") || isFunction(unwrap(v.node)) || isClass(unwrap(v.node)));
    return value ? resolveFunction(tree, value.node, value.scope, depth + 1) : undefined;
  }
  // `require('./ctrl')` and `require('./ctrl').default`
  const call = node.type === "MemberExpression" && keyName(node) === "default" ? unwrap(node.object as Node) : node;
  if (call?.type === "CallExpression" && call.callee.name === "require" && !scope.lookup("require")) {
    const from = literalString((call.arguments as Node[])[0]);
    return from ? { imported: { from, name: "default" } } : undefined;
  }
  if (!isFunction(node) && !isClass(node)) return undefined;

  let params: Node[] = [];
  let inject = node.id?.name ? tree.injections.get(node.id.name as string) : undefined;
  if (isClass(node)) {
    for (const member of node.body.body as Node[]) {
      if (member.type === "MethodDefinition" && member.kind === "constructor") params = (member.value.params as Node[]) ?? [];
      if (member.static && keyName(member) === "$inject") inject = member.type === "MethodDefinition" ? returned(member.value as Node) : (member.value as Node);
    }
  } else params = node.params as Node[];
  if (!inject) {
    // `var Ctrl = function () {}; Ctrl.$inject = [...]`: the function has no name of its own.
    for (const [name, value] of tree.injections) {
      if (scope.lookup(name)?.values.some((v) => unwrap(v.node) === node)) inject = value;
    }
  }
  const array = unwrap(inject);
  if (array?.type === "ArrayExpression") {
    const tokenNodes = (array.elements as (Node | null)[]).filter((e): e is Node => !!e);
    const tokens = tokenNodes.map((e) => literalString(e));
    if (tokens.every((t) => t !== undefined)) return { node, scope, tokens: tokens as string[], tokenNodes };
  }
  return { node, scope, tokens: params.map((p) => parameterName(p) ?? ""), tokenNodes: params };
}

function returned(fn: Node): Node | undefined {
  const statement = (fn.body?.body as Node[] | undefined)?.find((s) => s.type === "ReturnStatement");
  return statement?.argument as Node | undefined;
}
