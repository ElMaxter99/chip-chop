import { parse as babelParse } from "@babel/parser";
import { Tokenizer, type Token } from "parse5";
import { contentHash } from "../../contracts/index.js";
import type { Loc } from "../angularjs/facts.js";
import type { Node } from "../angularjs/parse.js";

export interface Attribute { name: string; value: string; loc: Loc }
export type TemplateNode =
  | { t: "element"; tag: string; attrs: Attribute[]; children: TemplateNode[]; loc: Loc }
  /** `@for (item of items; track item) { ... }` */
  | { t: "block"; name: string; params: string; children: TemplateNode[]; loc: Loc }
  | { t: "text"; text: string; loc: Loc };
type Parent = TemplateNode & { t: "element" | "block" };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const BLOCK = /^@(if|else if|else|for|empty|switch|case|default|defer|placeholder|loading|error)\b\s*/;

/**
 * Tree of an Angular template. It is read token by token and not as a page: the HTML rules would move
 * a `<tr>` that is inside a block out of its table, and here only who contains whom matters.
 * @param fixedLoc for inline templates: every finding points to the string that holds them.
 */
export function parseTemplate(text: string, fixedLoc?: Loc): TemplateNode[] {
  const root: Parent = { t: "block", name: "", params: "", children: [], loc: fixedLoc ?? place(undefined) };
  const stack: Parent[] = [root];
  const top = (): Parent => stack.at(-1)!;

  function place(at: Token.Location | null | undefined): Loc {
    if (fixedLoc) return fixedLoc;
    if (!at) return { line: 1, column: 1, endLine: 1, endColumn: 1, hash: contentHash("") };
    return { line: at.startLine, column: at.startCol, endLine: at.endLine, endColumn: at.endCol, hash: contentHash(text.slice(at.startOffset, at.endOffset)) };
  }

  const characters = (chars: string, loc: Loc): void => {
    let plain = "";
    const flush = (): void => {
      if (plain.trim()) top().children.push({ t: "text", text: plain, loc });
      plain = "";
    };
    for (let i = 0; i < chars.length; ) {
      if (chars.startsWith("{{", i)) {
        const end = chars.indexOf("}}", i);
        const stop = end === -1 ? chars.length : end + 2;
        plain += chars.slice(i, stop);
        i = stop;
        continue;
      }
      const block = chars[i] === "@" ? BLOCK.exec(chars.slice(i)) : null;
      if (block) {
        let at = i + block[0].length;
        let params = "";
        if (chars[at] === "(") {
          const end = closing(chars, at);
          params = chars.slice(at + 1, end);
          at = end + 1;
        }
        while (/\s/.test(chars[at] ?? "")) at++;
        if (chars[at] === "{") {
          flush();
          const node: Parent = { t: "block", name: block[1]!, params, children: [], loc };
          top().children.push(node);
          stack.push(node);
          i = at + 1;
          continue;
        }
      }
      // A message with plurals also opens braces: they close nothing of ours.
      if (chars[i] === "{") {
        flush();
        const node: Parent = { t: "block", name: "icu", params: "", children: [], loc };
        top().children.push(node);
        stack.push(node);
      } else if (chars[i] === "}") {
        flush();
        const open = stack.map((n) => n.t === "block").lastIndexOf(true);
        if (open > 0) stack.length = open;
      } else plain += chars[i];
      i++;
    }
    flush();
  };

  // The tokenizer gives runs of spaces and of text apart.
  let pending = "";
  let since: Token.Location | null = null;
  const settle = (): void => {
    if (pending) characters(pending, place(since));
    pending = "";
    since = null;
  };
  const onText = (token: Token.CharacterToken): void => {
    pending += token.chars;
    since ??= token.location;
  };
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onCharacter: onText, onWhitespaceCharacter: onText, onNullCharacter: () => undefined, onComment: () => undefined, onDoctype: () => undefined, onEof: settle,
    onStartTag(token) {
      settle();
      const { location } = token;
      const attrs = token.attrs.map((a): Attribute => {
        const at = location?.attrs?.[a.name];
        // Bindings care about capitals, and the tokenizer does not keep them.
        const written = at ? text.slice(at.startOffset, at.startOffset + a.name.length) : a.name;
        return { name: written.toLowerCase() === a.name ? written : a.name, value: a.value, loc: place(at ?? location) };
      });
      const node: Parent = { t: "element", tag: token.tagName, attrs, children: [], loc: place(location) };
      top().children.push(node);
      if (!token.selfClosing && !VOID.has(token.tagName)) stack.push(node);
    },
    onEndTag(token) {
      settle();
      for (let i = stack.length - 1; i > 0; i--) {
        const node = stack[i]!;
        if (node.t === "block") return;
        if (node.tag === token.tagName) {
          stack.length = i;
          return;
        }
      }
    },
  });
  tokenizer.write(text, true);
  return root.children;
}

/** Position of the parenthesis that closes the one at `open`. */
function closing(text: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** Splits at a separator that is not inside quotes or brackets. */
export function splitTop(text: string, separator: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (!depth) {
      const m = new RegExp(separator.source, "y");
      m.lastIndex = i;
      const found = m.exec(text)?.[0];
      if (found) {
        out.push(text.slice(from, i));
        from = i + found.length;
        i = from - 1;
      }
    }
  }
  out.push(text.slice(from));
  return out;
}

const parsed = new Map<string, Node | undefined>();
/** Expression or statements of a template, without their pipes. */
export function parseBinding(source: string): Node | undefined {
  if (parsed.has(source)) return parsed.get(source);
  const read = (text: string): Node | undefined => {
    try {
      return babelParse(text, { sourceType: "script", plugins: ["estree", "typescript"], attachComment: false }).program as unknown as Node;
    } catch {
      return undefined;
    }
  };
  const text = splitTop(source, /(?<!\|)\|(?!\|)/)[0]!.trim();
  // `{ a: 1 }` is an object here and a block for JavaScript.
  const program = (text.startsWith("{") ? undefined : read(text)) ?? read(`(${text})`);
  parsed.set(source, program);
  if (parsed.size > 20_000) parsed.clear();
  return program;
}

export function expressionOf(program: Node | undefined): Node | undefined {
  const [only, ...rest] = (program?.body ?? []) as Node[];
  if (only) return only.type === "ExpressionStatement" && !rest.length ? (only.expression as Node) : undefined;
  // A lone text is taken as a directive, like "use strict".
  return program?.directives?.[0] ? { ...(program.directives[0].value as Node), type: "Literal", value: program.directives[0].value.value ?? program.directives[0].value.extra?.rawValue } : undefined;
}
