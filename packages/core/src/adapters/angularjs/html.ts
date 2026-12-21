import { parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { contentHash } from "../../contracts/index.js";
import type { ExprCall, HtmlEvent, HtmlFacts, HtmlScope, HtmlUse, Loc, LocatorFact, Sym } from "./facts.js";
import { children, keyName, literalString, parseExpression, unwrap, type Node } from "./parse.js";
import { literal, redacted } from "./symbols.js";

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

const EVENTS: Record<string, HtmlEvent["event"]> = {
  "ng-click": "click", "ng-mousedown": "click", "ng-mouseup": "click", "ng-dblclick": "custom",
  "ng-submit": "submit", "ng-change": "change",
  "ng-keyup": "input", "ng-keydown": "input", "ng-keypress": "input", "ng-paste": "input", "ng-cut": "custom", "ng-copy": "custom",
  "ng-blur": "custom", "ng-focus": "custom", "ng-mouseenter": "custom", "ng-mouseleave": "custom", "ng-mouseover": "custom", "ng-mousemove": "custom",
};
const CONDITIONS = ["ng-if", "ng-show", "ng-hide", "ng-switch-when"];
const OUTLETS = new Set(["ng-view", "ui-view", "data-ui-view"]);

/** AngularJS attribute normalization: `data-ng-click`, `x-ng-click`, `ng:click`, `ng_click` → `ng-click`. */
export function normalizeAttribute(name: string): string {
  return name.toLowerCase().replace(/[:_]/g, "-").replace(/^(x|data)-/, "");
}

export function camelCase(name: string): string {
  return normalizeAttribute(name).replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * @param fixedLoc for templates written inside a JS string: positions inside the string do not map
 *   to the file, so every finding points to the string itself.
 */
export function extractHtml(text: string, fixedLoc?: Loc): HtmlFacts {
  const document = /<!doctype\s|<html[\s>]/i.test(text);
  const root = document ? parse(text, { sourceCodeLocationInfo: true }) : parseFragment(text, { sourceCodeLocationInfo: true });
  const start: Loc = fixedLoc ?? { line: 1, column: 1, endLine: 1, endColumn: 1, hash: contentHash("") };
  const facts: HtmlFacts = {
    type: "html", document, ngApp: false, outlet: false, scripts: [],
    scopes: [{ parent: -1, kind: "root", loc: start }], models: [], events: [], uses: [], includes: [], templates: [],
  };

  const locOf = (el: Element, attr?: string): Loc => {
    if (fixedLoc) return fixedLoc;
    const info = el.sourceCodeLocation;
    const at = (attr ? info?.attrs?.[attr] : undefined) ?? info?.startTag ?? info;
    if (!at) return start;
    return { line: at.startLine, column: at.startCol, endLine: at.endLine, endColumn: at.endCol, hash: contentHash(text.slice(at.startOffset, at.endOffset)) };
  };

  const visit = (node: ChildNode, scope: number, conditions: string[]): void => {
    if (!("tagName" in node)) return;
    const raw = new Map(node.attrs.map((a) => [normalizeAttribute(a.name), a]));
    const get = (name: string): string | undefined => raw.get(name)?.value;
    const loc = (name: string): Loc => locOf(node, raw.get(name)?.name);
    const tag = node.tagName;

    if (tag === "script") {
      const id = get("id");
      if (/ng-template/i.test(get("type") ?? "") && id) {
        const body = node.childNodes.map((c) => ("value" in c ? c.value : "")).join("");
        facts.templates.push({ id, html: extractHtml(body, locOf(node)), loc: locOf(node) });
      } else if (get("src")) facts.scripts.push(get("src")!);
      return;
    }
    if (tag === "style") return;
    if (raw.has("ng-app")) facts.ngApp = true;
    if (OUTLETS.has(tag) || raw.has("ng-view") || raw.has("ui-view")) facts.outlet = true;

    const controller = get("ng-controller");
    if (controller) {
      const parsed = parseControllerName(controller);
      facts.scopes.push({ parent: scope, kind: "controller", controller: parsed.name, ...(parsed.as ? { as: parsed.as } : {}), loc: loc("ng-controller") });
      scope = facts.scopes.length - 1;
    }
    const own = CONDITIONS.filter((c) => get(c)).map((c) => (c === "ng-hide" ? `!(${get(c)})` : c === "ng-switch-when" ? `case ${get(c)}` : get(c)!));
    if (own.length) conditions = [...conditions, ...own];
    const modal = inlineModal(node, get, own);
    if (modal) {
      const conditionAttr = CONDITIONS.find((c) => get(c))!;
      facts.scopes.push({ parent: scope, kind: "modal", modalName: modal.name, modalTriggers: modal.triggers, loc: loc(conditionAttr) } satisfies HtmlScope);
      scope = facts.scopes.length - 1;
    }

    const model = raw.has("ng-model") ? memberPath(((parseExpression(get("ng-model")!)?.body as Node[] | undefined)?.[0]?.expression as Node | undefined) ?? ({} as Node)) : undefined;
    if (model) facts.models.push(model[model.length - 1]!);
    const locator = locatorOf(node, get);
    for (const [name, attr] of raw) {
      const event = EVENTS[name];
      if (!event) continue;
      const handler = readHandler(attr.value);
      facts.models.push(...handler.sets);
      facts.events.push({ ...handler, event, attr: name, locator: withSelector(locator, tag, attr.name, attr.value), conditions, scope, loc: loc(name) });
    }
    if (raw.has("ui-sref") || raw.has("ui-state")) {
      const name = raw.has("ui-sref") ? "ui-sref" : "ui-state";
      const value = get(name)!;
      const state = name === "ui-sref" ? stateReference(value) : ({ k: "var", name: "state" } satisfies Sym);
      facts.events.push({ event: "navigate", attr: name, handler: redacted(value), calls: [], sets: [], nav: { router: "state", target: state }, locator: withSelector(locator, tag, raw.get(name)!.name, value), conditions, scope, loc: loc(name) });
    } else if (tag === "a" || tag === "area") {
      const name = raw.has("ng-href") ? "ng-href" : "href";
      const href = get(name)?.trim();
      if (href && !/^(#|javascript:|mailto:|tel:|[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(href.replace(/^#(?=!?\/)/, "")) ) {
        facts.events.push({ event: "navigate", attr: name, handler: redacted(href), calls: [], sets: [], nav: { router: "url", target: interpolated(href) }, locator: withSelector(locator, tag, raw.get(name)!.name, href), conditions, scope, loc: loc(name) });
      }
    }

    if (tag === "ng-include" || raw.has("ng-include")) {
      const name = get("ng-include") ? "ng-include" : "src";
      const value = get(name);
      if (value) {
        const target = includeTarget(value);
        facts.includes.push({ ...(target ? { target } : {}), scope, loc: loc(name) });
      }
    } else addUse(facts.uses, node, raw, scope, locOf(node));

    const kids = tag === "template" && "content" in node ? (node as DefaultTreeAdapterTypes.Template).content.childNodes : node.childNodes;
    for (const child of kids) visit(child, scope, conditions);
  };
  for (const child of root.childNodes) visit(child, 0, []);
  return facts;
}

/** `Name as alias` → both parts. */
export function parseControllerName(value: string): { name: string; as?: string } {
  const [name, keyword, as] = value.trim().split(/\s+/);
  return keyword === "as" && as ? { name: name!, as } : { name: name ?? value };
}

/** A block shown by a condition that is a dialog by its role, tag or class. */
function inlineModal(el: Element, get: (n: string) => string | undefined, conditions: string[]): { name: string; triggers: string[] } | undefined {
  if (!conditions.length) return undefined;
  const isDialog = (e: Element): boolean => {
    const attr = (n: string): string => e.attrs.find((a) => a.name === n)?.value ?? "";
    return e.tagName === "dialog" || /^(alert)?dialog$/.test(attr("role")) || attr("aria-modal") === "true" || attr("class").split(/\s+/).some((c) => /^(modal|dialog|popup)$/i.test(c));
  };
  const inner = el.childNodes.find((c): c is Element => "tagName" in c && isDialog(c));
  if (!isDialog(el) && !inner) return undefined;
  const id = get("id") ?? inner?.attrs.find((a) => a.name === "id")?.value;
  const triggers = new Set<string>();
  for (const c of conditions) {
    const program = parseExpression(c.replace(/^case /, ""));
    if (program) collectNames(program, triggers);
  }
  return { name: id && !id.includes("{{") ? id : conditions.join(" && "), triggers: [...triggers].sort() };
}

function collectNames(node: Node, out: Set<string>): void {
  if (node.type === "MemberExpression") {
    const name = keyName(node);
    if (name) out.add(name);
    if (node.object.type === "MemberExpression") collectNames(node.object as Node, out);
    return;
  }
  if (node.type === "Identifier") out.add(node.name as string);
  for (const child of children(node)) collectNames(child, out);
}

// ---------- expressions ----------

function readHandler(source: string): Pick<HtmlEvent, "handler" | "calls" | "sets" | "invalid"> {
  const handler = redacted(source.trim());
  const program = parseExpression(source.trim());
  if (!program) return { handler, calls: [], sets: [], invalid: true };
  const calls: ExprCall[] = [];
  const sets = new Set<string>();
  const visit = (node: Node): void => {
    if (node.type === "CallExpression") {
      const path = memberPath(node.callee as Node);
      if (path) calls.push({ path, args: (node.arguments as Node[]).map(expressionValue) });
    }
    if (node.type === "AssignmentExpression") {
      const path = memberPath(node.left as Node);
      if (path && !isEmptyValue(node.right as Node)) sets.add(path[path.length - 1]!);
    }
    children(node).forEach(visit);
  };
  visit(program);
  return { handler, calls, sets: [...sets].sort() };
}

/** null, undefined, false and "" close or clear; anything else may open. */
export function isEmptyValue(node: Node | undefined): boolean {
  const n = unwrap(node);
  if (!n) return true;
  if (n.type === "Literal") return n.value === null || n.value === false || n.value === "" || n.value === 0;
  return (n.type === "Identifier" && n.name === "undefined") || (n.type === "UnaryExpression" && n.operator === "void");
}

function memberPath(node: Node | undefined): string[] | undefined {
  const n = unwrap(node);
  if (n?.type === "Identifier") return [n.name as string];
  if (n?.type === "ThisExpression") return ["this"];
  if (n?.type !== "MemberExpression") return undefined;
  const base = memberPath(n.object as Node);
  const name = keyName(n);
  return base && name ? [...base, name] : undefined;
}

export function expressionValue(node: Node): Sym {
  const n = unwrap(node)!;
  const value = literalString(n);
  if (value !== undefined) return literal(value);
  if (n.type === "BinaryExpression" && n.operator === "+") return { k: "cat", parts: [expressionValue(n.left as Node), expressionValue(n.right as Node)] };
  // The left side of `a | filter`.
  if (n.type === "BinaryExpression" && n.operator === "|") return expressionValue(n.left as Node);
  if (n.type === "ConditionalExpression") return { k: "alt", options: [expressionValue(n.consequent as Node), expressionValue(n.alternate as Node)] };
  if (n.type === "MemberExpression") return { k: "var", name: keyName(n) ?? "value" };
  if (n.type === "Identifier") return { k: "var", name: n.name as string };
  return { k: "var", name: "value" };
}

function firstExpression(source: string): Sym | undefined {
  const statement = (parseExpression(source)?.body as Node[] | undefined)?.[0];
  return statement?.type === "ExpressionStatement" ? expressionValue(statement.expression as Node) : undefined;
}

/** `'views/a.html'` is a directive prologue for the parser, so the literal is read apart. */
function includeTarget(source: string): Sym | undefined {
  const statement = parseExpression(`(${source})`);
  const node = (statement?.body as Node[] | undefined)?.[0]?.expression as Node | undefined;
  return node ? expressionValue(node) : undefined;
}

/** `#!/contacts/{{ c.id }}` → concatenation of text and runtime values. */
export function interpolated(source: string): Sym {
  const parts: Sym[] = [];
  let rest = source;
  for (;;) {
    const open = rest.indexOf("{{");
    const close = open === -1 ? -1 : rest.indexOf("}}", open);
    if (close === -1) break;
    if (open > 0) parts.push(literal(rest.slice(0, open)));
    parts.push(firstExpression(rest.slice(open + 2, close).trim()) ?? { k: "var", name: "value" });
    rest = rest.slice(close + 2);
  }
  if (rest || !parts.length) parts.push(literal(rest));
  return parts.length === 1 ? parts[0]! : { k: "cat", parts };
}

/** `app.contact({ id: c.id })` → the state name. Names may contain `-`, so it is not an expression. */
function stateReference(value: string): Sym {
  const open = value.indexOf("(");
  return interpolated((open === -1 ? value : value.slice(0, open)).trim());
}

// ---------- locators ----------

const INPUT_ROLES: Record<string, string> = { button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio", text: "textbox", email: "textbox", tel: "textbox", url: "textbox", search: "searchbox", number: "spinbutton", range: "slider" };

function roleOf(el: Element, get: (n: string) => string | undefined): string | undefined {
  const explicit = get("role");
  if (explicit) return explicit.split(/\s+/)[0];
  if (el.tagName === "button") return "button";
  if (el.tagName === "a") return get("href") !== undefined || get("ng-href") !== undefined || get("ui-sref") !== undefined ? "link" : undefined;
  if (el.tagName === "input") return INPUT_ROLES[(get("type") ?? "text").toLowerCase()];
  if (el.tagName === "textarea") return "textbox";
  if (el.tagName === "select") return get("multiple") !== undefined ? "listbox" : "combobox";
  return undefined;
}

/** Accessible name only when it is fixed text: an interpolated or translated one is not known here. */
function nameOf(el: Element, get: (n: string) => string | undefined): string | undefined {
  const label = get("aria-label")?.trim();
  if (label) return label.includes("{{") ? undefined : label;
  if (get("aria-labelledby") !== undefined || get("ng-bind") !== undefined || get("translate") !== undefined || get("ng-attr-aria-label") !== undefined) return undefined;
  if (el.tagName === "input") {
    const value = /^(button|submit|reset)$/i.test(get("type") ?? "") ? get("value")?.trim() : undefined;
    return value && !value.includes("{{") ? value : undefined;
  }
  if (el.tagName === "select" || el.tagName === "textarea") return undefined;
  let dynamic = false;
  const text = (node: ChildNode): string => {
    if ("tagName" in node) {
      if (node.attrs.some((a) => /^(aria-|ng-(if|show|hide|bind|repeat|switch)|translate$|alt$)/.test(normalizeAttribute(a.name)))) dynamic = true;
      return node.childNodes.map(text).join("");
    }
    return node.nodeName === "#text" && "value" in node ? node.value : "";
  };
  const content = el.childNodes.map(text).join("").replace(/\s+/g, " ").trim();
  if (dynamic || content.includes("{{") || content.length > 80) return undefined;
  return content || get("title")?.trim() || undefined;
}

function locatorOf(el: Element, get: (n: string) => string | undefined): LocatorFact {
  // `data-` is dropped by the normalization.
  const testId = get("testid");
  const role = roleOf(el, get);
  const name = role ? nameOf(el, get) : undefined;
  return { ...(testId && !testId.includes("{{") ? { testId } : {}), ...(role && name ? { role, name } : {}) };
}

/** AngularJS keeps its attributes in the DOM, so the handler itself is always a valid selector. */
function withSelector(locator: LocatorFact, tag: string, attr: string, value: string): LocatorFact {
  if (value.includes("{{") || redacted(value) !== value) return Object.keys(locator).length ? locator : { selector: `${tag}[${attr.replace(/:/g, "\\:")}]` };
  const escaped = value.replace(/["\\]/g, "\\$&").replace(/\r?\n/g, "\\a ");
  return { ...locator, selector: `${tag}[${attr.replace(/:/g, "\\:")}="${escaped}"]` };
}

function addUse(uses: HtmlUse[], el: Element, raw: Map<string, { name: string; value: string }>, scope: number, loc: Loc): void {
  const names = new Set<string>();
  const attrs: HtmlUse["attrs"] = {};
  for (const [name, attr] of raw) {
    if (name.startsWith("ng-") || name.startsWith("aria-")) continue;
    names.add(camelCase(name));
    if (!attr.value || attr.value.includes("{{") || name === "style" || name === "class" || /^on[a-z]/.test(name)) continue;
    const { calls, sets } = readHandler(attr.value);
    if (calls.length || sets.length) attrs[camelCase(name)] = { source: redacted(attr.value.trim()), calls, sets };
  }
  uses.push({ tag: camelCase(el.tagName), names: [...names].sort(), attrs, scope, loc });
}
